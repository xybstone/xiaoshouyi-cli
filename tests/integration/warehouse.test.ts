import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { syncObject, ticketSummary, warehousePath, warehouseStatus } from "../../src/data/warehouse.js";
import { getApiClient, resetApiClient } from "../../src/api/client.js";

vi.mock("../../src/auth/scope.js", () => ({
  accountScopeHash: async () => process.env.TEST_ACCOUNT,
  offlineAccountScopeHash: async () => process.env.TEST_LOCAL_ACCOUNT,
}));
vi.mock("../../src/auth/manager.js", () => ({
  getAuthManager: () => ({
    getToken: async () => "synthetic",
    getApiBaseUrl: () => "https://synthetic.invalid",
  }),
}));
const selection = { object: "order", fields: ["amount", "signDate__c"] };
let directory: string;
const now = Date.now();
const row = (id: number) => ({ id, updatedAt: now - 1000, amount: "10.00", signDate__c: now - 100000000 });
let rows: ReturnType<typeof row>[];
let interrupt = false;
const cursors: number[] = [];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "xsy-sync-"));
  vi.stubEnv("XSY_DATA_DIR", directory);
  vi.stubEnv("TEST_ACCOUNT", "a");
  vi.stubEnv("TEST_LOCAL_ACCOUNT", "a");
  cursors.length = 0;
  interrupt = false;
  rows = [row(1)];
  getApiClient().defaults.adapter = async (config) => {
    const query = config.params.q;
    const probe = query.match(/updatedAt < (\d+) or updatedAt >= (\d+) or updatedAt is null/);
    if (probe) {
      const invalid = rows.filter(
        (row) => row.updatedAt < Number(probe[1]) || row.updatedAt >= Number(probe[2]),
      );
      return {
        config,
        status: 200,
        statusText: "",
        headers: {},
        data: {
          code: 200,
          result: {
            totalSize: invalid.length,
            count: Math.min(1, invalid.length),
            records: invalid.slice(0, 1),
          },
        },
      };
    }
    const [, from, until] = query.match(/updatedAt >= (\d+) and updatedAt < (\d+)/);
    const cursor = Number(query.match(/and id > (\d+)/)?.[1] ?? 0);
    cursors.push(cursor);
    if (cursor && interrupt) throw new Error("network interruption");
    const filtered = rows.filter(
      (row) => row.id > cursor && row.updatedAt >= Number(from) && row.updatedAt < Number(until),
    );
    const records = filtered.slice(0, 100);
    return {
      config,
      status: 200,
      statusText: "",
      headers: {},
      data: { code: 200, result: { records, count: records.length, totalSize: filtered.length } },
    };
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  resetApiClient();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});
it("uses explicit per-type business and workflow rules and never counts unknown records as open", async () => {
  rows = [1, 2].map((id) => ({ ...row(id), entityType: { id }, status: 9, customItem62__c: { value: 4 } }));
  await syncObject({ object: "fieldJob", fields: ["entityType", "status", "customItem62__c"] });
  expect(await ticketSummary()).toMatchObject({ total: 2, business: { unknown: 2, open: 0 } });
  const rule = { entityType: "1", status: "9", stage: "4", business: "resolved", workflow: "ended" };
  expect(await ticketSummary([rule])).toMatchObject({
    business: { unknown: 1, resolved: 1, closed: 0 },
    workflow: { ended: 1, active: 0, unknown: 1 },
  });
  await expect(ticketSummary([rule, rule])).rejects.toThrow(/重复/);
});
it("groups indexed ticket tuples with fresh rules and falls back for partially indexed snapshots", async () => {
  const options = { object: "fieldJob", fields: ["entityType", "status", "customItem62__c"] };
  rows = [1, 2, 3].map((id) => ({ ...row(id), entityType: "42", status: id === 3 ? null : { value: 9 }, customItem62__c: 4 }));
  await syncObject(options);
  const rule = { entityType: "42", status: "9", stage: "4", business: "resolved" };
  expect(await ticketSummary([rule], true)).toMatchObject({ total: 3, business: { resolved: 2, unknown: 1 } });
  const db = new DatabaseSync(await warehousePath());
  try {
    expect(db.prepare("SELECT count(*) AS n FROM records WHERE lookup IS NOT NULL").get()?.n).toBe(3);
    db.exec("UPDATE records SET lookup=NULL WHERE id='1'");
  } finally {
    db.close();
  }
  expect(await ticketSummary([{ ...rule, business: "closed" }])).toMatchObject({ total: 3, business: { closed: 2, unknown: 1 } });
});
it("checkpoints unchanged overlap pages without staging rows or losing window counts on restart", async () => {
  rows = Array.from({ length: 105 }, (_, i) => row(i + 1));
  await syncObject(selection);
  const generation = (await warehouseStatus()).snapshots[0].generation;
  interrupt = true;
  await expect(syncObject(selection)).rejects.toThrow("interruption");
  const db = new DatabaseSync(await warehousePath(), { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) AS n FROM pending").get()?.n).toBe(0);
    expect(db.prepare("SELECT fetched, remaining FROM jobs JOIN job_counts USING(object)").get()).toMatchObject({ fetched: 100, remaining: 5 });
  } finally {
    db.close();
  }
  interrupt = false;
  expect(await syncObject(selection)).toMatchObject({ resumed: true, rowsInWindow: 105, rowsChanged: 0 });
  expect((await warehouseStatus()).snapshots[0]).toMatchObject({ rows: 105, generation });
  rows[1].amount = "-1.25";
  rows.push(row(106));
  expect(await syncObject(selection)).toMatchObject({ rowsInWindow: 106, rowsChanged: 2 });
  expect((await warehouseStatus()).snapshots[0].rows).toBe(106);
});
it("accepts legacy positional writes and ignores counts for a superseded publication", async () => {
  await syncObject(selection);
  const db = new DatabaseSync(await warehousePath());
  try {
    db.exec(`INSERT INTO jobs VALUES('legacy','[]',0,1,NULL,NULL);
      DELETE FROM records;
      INSERT OR REPLACE INTO snapshots SELECT object,projection,watermark,mode,published,'legacy-generation' FROM snapshots;`);
  } finally { db.close(); }
  expect((await warehouseStatus()).snapshots[0].rows).toBe(0);
});
it("checkpoint restart preserves old rows, merges backdated refunds, and reconciles deletions on a full refresh", async () => {
  expect(await syncObject(selection)).toMatchObject({ mode: "full", rowsInWindow: 1 });
  const file = await warehousePath();
  expect(statSync(file).mode & 0o777).toBe(0o600);
  rows = Array.from({ length: 105 }, (_, i) => row(i + 1));
  rows[0] = { ...row(1), amount: "-10.56", signDate__c: 1 };
  interrupt = true;
  await expect(syncObject(selection)).rejects.toThrow("interruption");
  expect(await warehouseStatus()).toMatchObject({ snapshots: [{ rows: 1 }], jobs: [{ remaining: 5 }] });
  interrupt = false;
  expect(await syncObject(selection)).toMatchObject({
    mode: "incremental",
    rowsInWindow: 105,
    resumed: true,
  });
  expect(cursors).toEqual([0, 0, 100, 100]);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const body = db.prepare("SELECT body FROM records WHERE id=?").get("1")!.body;
    expect(JSON.parse(String(body))).toMatchObject({ amount: "-10.56", signDate__c: 1 });
  } finally {
    db.close();
  }
  rows = [row(2)];
  await syncObject(selection);
  expect((await warehouseStatus()).snapshots[0].rows).toBe(105);
  await syncObject({ ...selection, full: true });
  expect((await warehouseStatus()).snapshots[0].rows).toBe(1);
  vi.stubEnv("TEST_ACCOUNT", "b");
  expect((await warehouseStatus()).snapshots).toEqual([]);
});
it("rejects omitted columns and drift while keeping the prior version intact", async () => {
  await syncObject(selection);
  await expect(syncObject({ ...selection, fields: ["po"] })).rejects.toThrow(/--full/);
  await expect(syncObject({ ...selection, fields: ["po"], full: true })).rejects.toThrow(/缺失/);
  expect((await warehouseStatus()).snapshots[0].rows).toBe(1);
  rows = Array.from({ length: 101 }, (_, i) => row(i + 1));
  interrupt = true;
  await expect(syncObject({ ...selection, full: true })).rejects.toThrow("interruption");
  interrupt = false;
  rows.pop();
  await expect(syncObject(selection)).rejects.toThrow(/总数改变/);
  expect((await warehouseStatus()).snapshots[0].rows).toBe(1);
});

it("fails closed on seconds, mixed units and silent drift, but syncs a declared second source", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const seconds = Math.floor(now / 1000);
  rows = [{ ...row(1), updatedAt: seconds - 1 }];
  await expect(syncObject(selection)).rejects.toThrow(/time-unit/);
  expect((await warehouseStatus()).snapshots).toEqual([]);
  const opts = { ...selection, timeUnit: "s" as const, overlapMs: 0 };
  expect(await syncObject(opts)).toMatchObject({ rowsInWindow: 1, until: seconds * 1000 });
  clock.mockReturnValue(now + 60000);
  rows = [{ ...row(1), updatedAt: seconds, amount: "130" }];
  expect(await syncObject(opts)).toMatchObject({ rowsInWindow: 1, from: seconds * 1000 });
  const before = (await warehouseStatus()).snapshots;
  rows.push(row(2));
  await expect(syncObject(opts)).rejects.toThrow(/time-unit/);
  await expect(syncObject(selection)).rejects.toThrow(/--full/);
  expect((await warehouseStatus()).snapshots).toEqual(before);
  const db = new DatabaseSync(await warehousePath(), { readOnly: true });
  try {
    expect(JSON.parse(String(db.prepare("SELECT body FROM records").get()!.body)).amount).toBe("130");
  } finally {
    db.close();
  }
});
it("checks timestamps even after an empty publication and accepts early millisecond dates", async () => {
  rows = [];
  await syncObject(selection);
  rows = [{ ...row(1), updatedAt: 1767225600 }];
  await expect(syncObject(selection)).rejects.toThrow(/time-unit/);
  rows = [{ ...row(1), updatedAt: Date.UTC(1999, 11, 31) }];
  expect(await syncObject({ ...selection, full: true })).toMatchObject({ rowsInWindow: 1 });
});
it("binds offline reads to a private published account and rejects swapped or public snapshots", async () => {
  rows = [{ ...row(1), ...{ entityType: 1, status: 1, customItem62__c: 1 } }];
  await syncObject({ object: "fieldJob", fields: ["entityType", "status", "customItem62__c"] });
  const file = await warehousePath();
  vi.stubEnv("TEST_ACCOUNT", "unavailable");
  expect(await ticketSummary([], true)).toMatchObject({
    total: 1,
    authorization: "local_only_not_revalidated",
  });
  vi.stubEnv("TEST_LOCAL_ACCOUNT", "b");
  await expect(warehouseStatus(true)).rejects.toThrow(/私有/);
  vi.stubEnv("TEST_LOCAL_ACCOUNT", "a");
  chmodSync(file, 0o644);
  await expect(warehouseStatus(true)).rejects.toThrow(/私有/);
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec("UPDATE warehouse_identity SET scope='b'");
  db.close();
  await expect(warehouseStatus(true)).rejects.toThrow(/绑定/);
});
it("requires legacy snapshots to be rebuilt and replaces indexed lookups and caches on publish", async () => {
  const file = await warehousePath();
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE snapshots(object TEXT PRIMARY KEY, projection TEXT, watermark INTEGER, mode TEXT, published INTEGER);
    INSERT INTO snapshots VALUES ('order','{}',1,'full',1);
    CREATE TABLE records(object TEXT,id TEXT,body TEXT,PRIMARY KEY(object,id)) WITHOUT ROWID`);
  db.close();
  await expect(syncObject(selection)).rejects.toThrow(/--full/);
  const options = { object: "order", fields: ["po"] };
  rows = [{ ...row(1), ...{ po: " A " } }];
  await syncObject({ ...options, full: true });
  const cache = join(dirname(file), `parquet-${(await warehouseStatus()).snapshots[0].generation}`);
  mkdirSync(cache);
  await syncObject(options);
  expect(existsSync(cache)).toBe(true);
  rows = [{ ...row(1), ...{ po: "B" } }];
  await syncObject(options);
  expect(existsSync(cache)).toBe(false);
  const lookup = new DatabaseSync(file, { readOnly: true });
  try {
    const sql =
      "SELECT body FROM records INDEXED BY records_lookup WHERE object=? AND lookup=? ORDER BY id LIMIT 2";
    expect(lookup.prepare(sql).get("order", "A")).toBeUndefined();
    expect(lookup.prepare(sql).get("order", "B")).toBeDefined();
    expect(lookup.prepare("EXPLAIN QUERY PLAN " + sql).get("order", "B")?.detail).toContain("records_lookup");
  } finally {
    lookup.close();
  }
});
