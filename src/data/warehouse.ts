import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { CONFIG_DIR } from "../config.js";
import { tryFileLock } from "../auth/lock.js";
import { accountScopeHash } from "../auth/scope.js";
import { queryPage, recordId } from "../sales/query.js";

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/);
const selection = z
  .object({
    object: key,
    fields: z.array(key).min(1).max(48),
    timeField: key.default("updatedAt"),
    full: z.boolean().default(false),
    overlapMs: z.number().int().min(0).max(86400000).default(300000),
  })
  .strict();
export type SyncOptions = z.input<typeof selection>;

export async function warehousePath() {
  return path.resolve(
    process.env.XSY_DATA_DIR || path.join(CONFIG_DIR, "data"),
    await accountScopeHash(),
    "warehouse.sqlite",
  );
}

async function open(file: string, readOnly = false) {
  // Bundlers may strip `node:` from imports, but SQLite is a prefix-only builtin.
  const sqlite = process.getBuiltinModule?.("node:sqlite");
  if (!sqlite?.DatabaseSync)
    throw new Error("本地数据功能需要 Node.js 22.13 或更新版本的 node:sqlite");
  const db = new sqlite.DatabaseSync(file, { readOnly });
  db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;");
  if (!readOnly) {
    chmodSync(file, 0o600);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS records (object TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(object,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS pending (object TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(object,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS snapshots (object TEXT PRIMARY KEY, projection TEXT NOT NULL, watermark INTEGER, mode TEXT, published INTEGER);
      CREATE TABLE IF NOT EXISTS jobs (object TEXT PRIMARY KEY, projection TEXT NOT NULL, lower_ms INTEGER, upper_ms INTEGER, last_id TEXT, remaining INTEGER);`);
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
export async function ticketSummary(rawRules: unknown = []) {
  const mapping = new Map<string, z.output<typeof ruleSchema>>();
  for (const rule of z.array(ruleSchema).max(5000).parse(rawRules)) {
    const tuple = JSON.stringify([rule.entityType, rule.status, rule.stage]);
    if (mapping.has(tuple)) throw new Error("存在重复的工单业务类型、状态与阶段规则");
    mapping.set(tuple, rule);
  }
  const db = await open(await warehousePath(), true);
  try {
    db.exec("BEGIN");
    const snapshot = db.prepare("SELECT watermark FROM snapshots WHERE object='fieldJob'").get();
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

export async function warehouseStatus() {
  const file = await warehousePath();
  if (!existsSync(file)) return { file, snapshots: [], jobs: [] };
  const db = await open(file, true);
  try {
    return {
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

export async function syncObject(raw: SyncOptions) {
  const { object, fields, timeField, full, overlapMs } = selection.parse(raw);
  if (timeField === "id") throw new Error("更新时间字段不能为 id");
  const columns = [...new Set(["id", timeField, ...fields])];
  const projection = JSON.stringify({ timeField, columns });
  const file = await warehousePath(),
    directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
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
    const upper = saved ? Number(saved.upper_ms) : Date.now();
    if (previous && upper < Number(previous.watermark)) throw new Error("本地时钟早于已发布水位，停止同步");
    const lower = saved
      ? Number(saved.lower_ms)
      : !previous || full
        ? 0
        : Math.max(0, Number(previous.watermark) - overlapMs);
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
    const insert = db.prepare("INSERT INTO pending VALUES(?,?,?)");
    const checkpoint = db.prepare("UPDATE jobs SET last_id=?,remaining=? WHERE object=?");
    let pages = 0;
    while (remaining !== 0) {
      const sql = `select ${columns.join(",")} from ${object} where ${timeField} >= ${lower} and ${timeField} < ${upper}${lastId ? ` and id > ${lastId}` : ""}`;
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
            stamp < lower ||
            stamp >= upper ||
            columns.some((field) => !Object.hasOwn(row, field))
          )
            throw new Error("同步返回字段缺失或不满足毫秒时间窗口，已保留上次发布版本");
          const body = Object.fromEntries(columns.map((field) => [field, row[field]]));
          insert.run(object, recordId(row.id), JSON.stringify(body));
        }
        checkpoint.run(lastId ?? null, remaining!, object);
      });
    }
    if (file !== (await warehousePath())) throw new Error("同步期间账号发生变化");
    const mode = lower === 0 ? "full" : "incremental";
    const changed = db.prepare("SELECT count(*) AS rows FROM pending WHERE object=?").get(object)!.rows;
    commit(db, () => {
      if (!lower) db.prepare("DELETE FROM records WHERE object=?").run(object);
      db.prepare("INSERT OR REPLACE INTO records SELECT * FROM pending WHERE object=?").run(object);
      db.prepare("INSERT OR REPLACE INTO snapshots VALUES(?,?,?,?,?)").run(
        object,
        projection,
        upper,
        mode,
        Date.now(),
      );
      db.prepare("DELETE FROM jobs WHERE object=?").run(object);
      db.prepare("DELETE FROM pending WHERE object=?").run(object);
    });
    return {
      object,
      mode,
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
