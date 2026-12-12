import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { CONFIG_DIR } from "../config.js";
import { tryFileLock } from "../auth/lock.js";
import { accountScopeHash, offlineAccountScopeHash } from "../auth/scope.js";
import { queryPage, recordId, referenceId } from "../sales/query.js";

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/);
const selection = z
  .object({
    object: key,
    fields: z.array(key).min(1).max(48),
    timeField: key.default("updatedAt"),
    timeUnit: z.enum(["ms", "s"]).default("ms"),
    full: z.boolean().default(false),
    overlapMs: z.number().int().min(0).max(86400000).default(300000),
  })
  .strict();
export type SyncOptions = z.input<typeof selection>;

export async function warehousePath(offline = false) {
  const scope = offline ? await offlineAccountScopeHash() : await accountScopeHash();
  const directory = path.resolve(process.env.XSY_DATA_DIR || path.join(CONFIG_DIR, "data"), scope);
  const file = path.join(directory, "warehouse.sqlite");
  if (offline) {
    for (const target of [directory, file]) {
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (
        !stat ||
        (target === file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
        (process.geteuid && (stat.uid !== process.geteuid() || stat.mode & 0o077))
      )
        throw new Error("没有当前账号的私有离线快照，请先在线执行 data sync");
    }
    const db = await open(file, true);
    try {
      const binding = db.prepare("SELECT scope FROM warehouse_identity").get();
      if (
        binding?.scope !== scope ||
        !db.prepare("SELECT 1 FROM snapshots WHERE generation IS NOT NULL LIMIT 1").get()
      )
        throw new Error();
    } catch {
      throw new Error("快照未绑定到当前账号，请在线核对身份并执行 data sync --full");
    } finally {
      db.close();
    }
  }
  return file;
}

function provenance(offline: boolean) {
  return {
    source: "local",
    offline,
    authorization: offline ? "local_only_not_revalidated" : "session_checked",
  };
}

async function open(file: string, readOnly = false) {
  // Bundlers may strip `node:` from imports, but SQLite is a prefix-only builtin.
  const sqlite = process.getBuiltinModule?.("node:sqlite");
  if (!sqlite?.DatabaseSync) throw new Error("本地数据功能需要 Node.js 22.13 或更新版本的 node:sqlite");
  const db = new sqlite.DatabaseSync(file, { readOnly });
  db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;");
  if (!readOnly) {
    chmodSync(file, 0o600);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS records (object TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(object,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS pending (object TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(object,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS snapshots (object TEXT PRIMARY KEY, projection TEXT NOT NULL, watermark INTEGER, mode TEXT, published INTEGER);
      CREATE TABLE IF NOT EXISTS jobs (object TEXT PRIMARY KEY, projection TEXT NOT NULL, lower_ms INTEGER, upper_ms INTEGER, last_id TEXT, remaining INTEGER);
      CREATE TABLE IF NOT EXISTS warehouse_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL);`);
    try {
      commit(db, () => {
        const binding = db.prepare("SELECT scope FROM warehouse_identity").get();
        if (binding && binding.scope !== path.basename(path.dirname(file)))
          throw new Error("快照属于其他账号");
        for (const [table, column] of [
          ["records", "lookup"],
          ["pending", "lookup"],
          ["snapshots", "generation"],
        ]) {
          if (
            !db
              .prepare(`PRAGMA table_info(${table})`)
              .all()
              .some((row) => row.name === column)
          )
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
        db.exec(
          "CREATE INDEX IF NOT EXISTS records_lookup ON records(object,lookup,id) WHERE lookup IS NOT NULL",
        );
      });
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return db;
}

const code = z.string().trim().min(1).max(100);
const ruleSchema = z.strictObject({
  entityType: code,
  status: code,
  stage: code,
  business: z.enum(["open", "resolved", "closed", "void", "unknown"]),
  workflow: z.enum(["active", "ended", "unknown"]).default("unknown"),
});

function codeOf(value: unknown, property: string) {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>)[property] : value;
  if (Number.isSafeInteger(raw)) return String(raw);
  if (typeof raw === "string" && raw.trim().length <= 100) return raw.trim() || null;
  return null;
}

/** Tenant decisions are explicit. An unknown status never implies an active workflow. */
export async function ticketSummary(rawRules: unknown = [], offline = false) {
  const mapping = new Map<string, z.output<typeof ruleSchema>>();
  for (const rule of z.array(ruleSchema).max(5000).parse(rawRules)) {
    const tuple = JSON.stringify([rule.entityType, rule.status, rule.stage]);
    if (mapping.has(tuple)) throw new Error("存在重复的工单业务类型、状态与阶段规则");
    mapping.set(tuple, rule);
  }
  const db = await open(await warehousePath(offline), true);
  try {
    db.exec("BEGIN");
    const snapshot = db.prepare("SELECT * FROM snapshots WHERE object='fieldJob'").get();
    if (offline && !snapshot?.generation) throw new Error("请先在线执行 data sync fieldJob --full");
    if (!snapshot) throw new Error("请先同步 fieldJob 工单快照");
    const business = { open: 0, resolved: 0, closed: 0, void: 0, unknown: 0 };
    const workflow = { active: 0, ended: 0, unknown: 0 };
    const groups = new Map<
      string,
      { entityType: string | null; status: string | null; stage: string | null; count: number }
    >();
    let total = 0;
    for (const row of db.prepare("SELECT body FROM records WHERE object='fieldJob'").iterate()) {
      const record = JSON.parse(String(row.body));
      const entityType = codeOf(record.entityType, "id"),
        status = codeOf(record.status, "value"),
        stage = codeOf(record.customItem62__c, "value");
      const tuple = JSON.stringify([entityType, status, stage]);
      const rule = mapping.get(tuple);
      const group = groups.get(tuple) ?? { entityType, status, stage, count: 0 };
      group.count++;
      groups.set(tuple, group);
      business[rule?.business ?? "unknown"]++;
      workflow[rule?.workflow ?? "unknown"]++;
      total++;
    }
    return {
      ...provenance(offline),
      published: snapshot.published,
      total,
      watermark: snapshot.watermark,
      groups: [...groups.values()],
      business,
      workflow,
      scope: "按本地快照和指定映射统计。流程分类采用规则推断，未逐单查询任务。SLA 和通知不在此统计范围。",
    };
  } finally {
    db.close();
  }
}

function commit(db: DatabaseSync, write: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    write();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function warehouseStatus(offline = false) {
  const file = await warehousePath(offline);
  if (!existsSync(file)) return { file, snapshots: [], jobs: [] };
  const db = await open(file, true);
  try {
    db.exec("BEGIN");
    return {
      ...provenance(offline),
      file,
      snapshots: db
        .prepare(
          `SELECT *, (SELECT count(*) FROM records WHERE object=snapshots.object) AS rows FROM snapshots`,
        )
        .all(),
      jobs: db.prepare("SELECT object, lower_ms, upper_ms, remaining FROM jobs").all(),
    };
  } finally {
    db.close();
  }
}

function lookupKey(object: string, row: Record<string, unknown>) {
  if (object === "order") return typeof row.po === "string" ? row.po.trim() : null;
  if (object === "quoteLine") {
    try {
      return referenceId(row.quotationDetailEntityRelQuotationEntity);
    } catch {
      return null;
    }
  }
  return null;
}

// Watermarks and persisted checkpoints always use milliseconds. SQL uses the declared source unit.
const earliest = Date.UTC(1980, 0, 1),
  latest = Date.UTC(2100, 0, 1);

export async function syncObject(raw: SyncOptions) {
  const { object, fields, timeField, timeUnit, full, overlapMs } = selection.parse(raw);
  if (timeField === "id") throw new Error("更新时间字段不能为 id");
  const columns = [...new Set(["id", timeField, ...fields])];
  const projection = JSON.stringify({ timeField, timeUnit, columns });
  const scale = timeUnit === "s" ? 1000 : 1;
  const file = await warehousePath(),
    directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dirInfo = lstatSync(directory);
  const fileInfo = lstatSync(file, { throwIfNoEntry: false });
  if (
    !dirInfo.isDirectory() ||
    (process.geteuid && dirInfo.uid !== process.geteuid()) ||
    (fileInfo &&
      (!fileInfo.isFile() || fileInfo.nlink !== 1 || (process.geteuid && fileInfo.uid !== process.geteuid())))
  )
    throw new Error("本地数据目录或快照路径不安全");
  chmodSync(directory, 0o700);
  const unlock = tryFileLock(path.join(directory, "writer"));
  if (!unlock) throw new Error("本账号已有同步任务");
  let connection: DatabaseSync | undefined;
  try {
    const db = (connection = await open(file));
    const previous = db.prepare("SELECT * FROM snapshots WHERE object=?").get(object);
    const saved = full ? undefined : db.prepare("SELECT * FROM jobs WHERE object=?").get(object);
    if (
      (saved && saved.projection !== projection) ||
      (!saved && !full && previous && previous.projection !== projection)
    )
      throw new Error("字段配置与上次不同，请明确使用 --full 重建此对象");
    const upper = saved ? Number(saved.upper_ms) : Math.floor(Date.now() / scale) * scale;
    if (!full && previous && upper < Number(previous.watermark))
      throw new Error("本地时钟早于已发布水位，停止同步");
    const lower = saved
      ? Number(saved.lower_ms)
      : !previous || full
        ? 0
        : Math.max(0, Math.floor((Number(previous.watermark) - overlapMs) / scale) * scale);
    const valid = (value: unknown) =>
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= earliest &&
      value < latest &&
      value % scale === 0;
    if (
      !valid(upper) ||
      (lower !== 0 && !valid(lower)) ||
      lower > upper ||
      (!full && previous?.projection === projection && !valid(previous.watermark))
    )
      throw new Error("本地水位或检查点与更新时间单位不符，请核对后使用 --full");
    // An empty incremental window cannot establish the unit. Probe outside the
    // business range too, including records filtered out by the window itself.
    const invalid = await queryPage(
      `select id,${timeField} from ${object} where (${timeField} < ${earliest / scale} or ${timeField} >= ${latest / scale} or ${timeField} is null)`,
      { size: 1 },
    );
    if (file !== (await warehousePath())) throw new Error("同步期间账号发生变化");
    if (invalid.count)
      throw new Error(`更新时间为空、超出业务范围或单位不符，请核对 ${timeField} 和 --time-unit ${timeUnit}`);
    let lastId = saved?.last_id ? recordId(saved.last_id) : undefined;
    let remaining = saved?.remaining == null ? undefined : Number(saved.remaining);
    if (!saved)
      commit(db, () => {
        db.prepare("DELETE FROM pending WHERE object=?").run(object);
        db.prepare("INSERT OR REPLACE INTO jobs VALUES(?,?,?,?,NULL,NULL)").run(
          object,
          projection,
          lower,
          upper,
        );
      });
    const insert = db.prepare("INSERT INTO pending VALUES(?,?,?,?)");
    const checkpoint = db.prepare("UPDATE jobs SET last_id=?,remaining=? WHERE object=?");
    let pages = 0;
    while (remaining !== 0) {
      const sql = `select ${columns.join(",")} from ${object} where ${timeField} >= ${lower / scale} and ${timeField} < ${upper / scale}${lastId ? ` and id > ${lastId}` : ""}`;
      const page = await queryPage(sql, { previousId: lastId, expectedTotal: remaining });
      if (file !== (await warehousePath())) throw new Error("同步期间账号发生变化");
      pages++;
      lastId = page.lastId;
      remaining = page.totalSize - page.count;
      commit(db, () => {
        for (const row of page.records) {
          const stamp = row[timeField];
          if (
            typeof stamp !== "number" ||
            !Number.isSafeInteger(stamp) ||
            stamp * scale < Math.max(earliest, lower) ||
            stamp * scale >= upper ||
            columns.some((field) => !Object.hasOwn(row, field))
          )
            throw new Error("同步返回字段缺失或不满足更新时间单位与窗口，已保留上次发布版本");
          const body = Object.fromEntries(columns.map((field) => [field, row[field]]));
          insert.run(object, recordId(row.id), JSON.stringify(body), lookupKey(object, body));
        }
        checkpoint.run(lastId ?? null, remaining!, object);
      });
    }
    if (file !== (await warehousePath())) throw new Error("同步期间账号发生变化");
    const mode = lower === 0 ? "full" : "incremental";
    const changed = db.prepare("SELECT count(*) AS rows FROM pending WHERE object=?").get(object)!.rows;
    let generation = previous?.generation;
    commit(db, () => {
      if (!lower) db.prepare("DELETE FROM records WHERE object=?").run(object);
      // Overlap regularly returns rows we have already published. Avoid rewriting the index
      // and invalidating every analytical column when only the watermark advances.
      const merge = db
        .prepare(
          `INSERT INTO records(object,id,body,lookup)
        SELECT object,id,body,lookup FROM pending WHERE object=?
        ON CONFLICT(object,id) DO UPDATE SET body=excluded.body, lookup=excluded.lookup
        WHERE records.body IS NOT excluded.body OR records.lookup IS NOT excluded.lookup`,
        )
        .run(object);
      if (!lower || merge.changes || !generation) generation = randomUUID();
      db.prepare("INSERT OR IGNORE INTO warehouse_identity VALUES(1,?)").run(path.basename(directory));
      db.prepare("INSERT OR REPLACE INTO snapshots VALUES(?,?,?,?,?,?)").run(
        object,
        projection,
        upper,
        mode,
        Date.now(),
        generation!,
      );
      db.prepare("DELETE FROM jobs WHERE object=?").run(object);
      db.prepare("DELETE FROM pending WHERE object=?").run(object);
    });
    let cacheCleanupPending = false;
    if (
      previous?.generation !== generation &&
      typeof previous?.generation === "string" &&
      /^[a-f0-9-]{36}$/.test(previous.generation)
    ) {
      try {
        rmSync(path.join(directory, `parquet-${previous.generation}`), { recursive: true, force: true });
      } catch {
        cacheCleanupPending = true;
      }
    }
    return {
      object,
      mode,
      timeField,
      timeUnit,
      cacheCleanupPending,
      from: lower,
      until: upper,
      pages,
      rowsInWindow: changed,
      resumed: !!saved,
      consistency: "best_effort",
      deletesReconciled: !lower,
    };
  } finally {
    try {
      connection?.close();
    } finally {
      unlock();
    }
  }
}
