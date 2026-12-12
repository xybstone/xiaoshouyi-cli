import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { syncObject, ticketSummary, warehousePath, warehouseStatus } from "../../src/data/warehouse.js";
import { getApiClient, resetApiClient } from "../../src/api/client.js";

vi.mock("../../src/auth/scope.js", () => ({ accountScopeHash: async () => process.env.TEST_ACCOUNT }));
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
  cursors.length = 0;
  interrupt = false;
  rows = [row(1)];
  getApiClient().defaults.adapter = async (config) => {
    const query = config.params.q;
    const cursor = Number(query.match(/and id > (\d+)/)?.[1] ?? 0);
    cursors.push(cursor);
    if (cursor && interrupt) throw new Error("network interruption");
    const filtered = rows.filter((row) => row.id > cursor);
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
