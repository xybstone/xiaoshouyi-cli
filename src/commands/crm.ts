import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { z } from "zod";
import { withAuth } from "../middleware/auth-check.js";
import { describeObject } from "../services/object.service.js";
import { API_KEY_MAP } from "../config.js";
import { accountScopeHash } from "../auth/scope.js";
import { withFileLock } from "../auth/lock.js";
import {
  crmKnowledgeDir, CRM_KNOWLEDGE_FILES as names, crmApiKey, describeSchema,
  knowledgeLocation, parseMetadata, readIfExists, type MetadataEntry,
} from "../crm-knowledge.js";
import { handleError } from "./shared.js";

const defaultObjects = ["order", "orderProduct", "quote", "quoteLine", "product", "priceBook", "priceBookEntry", "account", "opportunity"];
const ticketObjects = ["fieldJob", "account", "user", "fieldJobSea", "fieldJobSeaItem", "department"];
type SyncOpts = { tickets?: boolean; dir?: string; force?: boolean; only?: string; migrateLegacy?: boolean };
type Location = Awaited<ReturnType<typeof knowledgeLocation>>;

function extractEnums({ apiKey, response }: MetadataEntry) {
  const fields = response.fields.flatMap(field => {
    const choices = field.selectitem ?? field.options;
    const options = Array.isArray(choices) ? choices.map(option => ({
      label: option.label, value: option.value, apiKey: option.apiKey,
      dependentValue: option.dependentValue ?? [], isActive: option.isActive ?? option.active ?? true,
    })) : [];
    const referTo = field.referTo ?? field.referToObjectApiKey;
    if (!options.length && !referTo) return [];
    return [{ apiKey: field.apiKey ?? field.propertyname, label: field.label, type: field.type, referTo, options }];
  });
  return { apiKey, label: API_KEY_MAP[apiKey]?.label ?? apiKey, fields };
}

async function writeNew(file: string, text: string) {
  const handle = await fs.open(file, "wx", 0o600);
  try { await handle.writeFile(text); await handle.sync(); }
  finally { await handle.close(); }
}

async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const handle = await fs.open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function publish(location: Location, entries: MetadataEntry[]) {
  const version = randomUUID();
  const versions = path.join(location.directory, "versions");
  const destination = path.join(versions, version);
  const pointer = path.join(location.directory, `.${version}.tmp`);
  const manifest = { scope: location.account, version, publishedAt: new Date().toISOString(), objects: entries.map(entry => entry.apiKey) };
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  try {
    await writeNew(path.join(destination, names.metadata), JSON.stringify(entries));
    await writeNew(path.join(destination, names.relations), JSON.stringify(entries.map(extractEnums)));
    await syncDirectory(destination);
    await syncDirectory(versions);
    if (await accountScopeHash() !== location.account) throw new Error("同步期间账号发生变化，未发布缓存");
    await writeNew(pointer, JSON.stringify(manifest));
    await fs.rename(pointer, location.pointer);
  } catch (error) {
    await fs.rm(pointer, { force: true });
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }
  await syncDirectory(location.directory);
  for (const entry of await fs.readdir(versions)) {
    if (entry !== version && entry !== location.snapshot?.version && z.uuid().safeParse(entry).success)
      await fs.rm(path.join(versions, entry), { recursive: true, force: true }).catch(() => undefined);
  }
  return version;
}

async function migrate(location: Location): Promise<MetadataEntry[]> {
  if (location.snapshot) throw new Error("当前账号已有缓存，不能用旧版资料覆盖");
  return withFileLock(path.join(location.root, ".migration-lock"), async () => {
    const binding = path.join(location.root, ".legacy-scope");
    const owner = await readIfExists(binding);
    if (owner !== undefined && owner !== location.account) throw new Error("旧版资料已绑定其他账号");
    const raw = await readIfExists(path.join(location.root, names.metadata));
    if (!raw) throw new Error("未找到可迁移的旧版元数据");
    const metadata = parseMetadata(raw);
    if (!metadata.length) throw new Error("旧版元数据为空");
    const manualFiles = new Map<string, string>();
    for (const name of [names.dictionary, names.guide]) {
      const source = await readIfExists(path.join(location.root, name));
      const target = path.join(location.directory, name);
      if (source !== undefined && await readIfExists(target) === undefined) {
        if (name === names.dictionary) JSON.parse(source);
        manualFiles.set(target, source);
      }
    }
    if (await accountScopeHash() !== location.account) throw new Error("迁移期间账号发生变化，未导入旧资料");
    if (!owner) await writeNew(binding, location.account);
    for (const [target, source] of manualFiles) await writeNew(target, source);
    return metadata;
  });
}

async function sync(opts: SyncOpts, preview: boolean) {
  if (opts.tickets && (opts.only !== undefined || opts.migrateLegacy)) throw new Error("--tickets 不能与 --only 或 --migrate-legacy 同时使用");
  if (opts.migrateLegacy && (opts.only !== undefined || opts.force)) throw new Error("迁移旧资料不能同时使用 --force 或 --only");
  const targets = opts.tickets ? ticketObjects : opts.only === undefined ? defaultObjects : [...new Set(opts.only.split(",").map(key => key.trim()))];
  if (targets.some(key => !crmApiKey.safeParse(key).success)) throw new Error("--only 含无效的对象名称");
  const root = opts.dir ? path.resolve(opts.dir) : crmKnowledgeDir();
  const account = await accountScopeHash();
  const dir = path.join(root, "scopes", account);
  if (preview) return { status: "preview", dir, targets: opts.migrateLegacy ? [] : targets, migrateLegacy: !!opts.migrateLegacy, failed: [] };
  return withFileLock(path.join(dir, ".sync-lock"), async () => {
    const location = await knowledgeLocation(root, account);
    const { snapshot, versionDir } = location;
    const raw = versionDir && await readIfExists(path.join(versionDir, names.metadata));
    let entries: MetadataEntry[] = [];
    if (opts.migrateLegacy) entries = await migrate(location);
    else if (raw) {
      try { entries = parseMetadata(raw, snapshot?.objects); }
      catch { /* Rebuild from the validated manifest below. A failed describe keeps the old pointer. */ }
    }
    const next = new Map(entries.map(entry => [entry.apiKey, entry]));
    const requested = opts.migrateLegacy ? [] : [...new Set([...targets, ...(snapshot?.objects ?? []).filter(key => !next.has(key))])];
    const done: string[] = opts.migrateLegacy ? [...next.keys()] : [];
    const skipped: string[] = [];
    const failed: { apiKey: string; error: string }[] = [];
    for (const apiKey of requested) {
      if (next.has(apiKey) && (!opts.force || !targets.includes(apiKey))) { skipped.push(apiKey); continue; }
      try {
        const response = await describeObject(apiKey) as {code: unknown; data?: unknown; result?: unknown};
        if (response.code !== 200 && response.code !== "200") throw new Error(`CRM 未返回成功响应 (${String(response.code)})`);
        const payload = describeSchema.safeParse(Object.hasOwn(response, "data") ? response.data : response.result);
        if (!payload.success || payload.data.apiKey !== apiKey) throw new Error("字段元数据结构或对象名不匹配");
        next.set(apiKey, { apiKey, response: payload.data });
        done.push(apiKey);
      } catch (error) {
        failed.push({ apiKey, error: error instanceof Error ? error.message : "读取元数据失败" });
      }
    }
    if (failed.length) return { status: "failed", dir, version: snapshot?.version, exported: [], skipped, failed };
    const metadata = [...next.values()];
    const relations = versionDir && await readIfExists(path.join(versionDir, names.relations));
    const repaired = !!snapshot && (!entries.length || !relations || (!done.length && relations !== JSON.stringify(metadata.map(extractEnums))));
    const version = done.length || repaired ? await publish(location, metadata) : snapshot?.version;
    return { status: "ok", dir, version, exported: done, skipped, failed, repaired };
  });
}

export function registerCrmCommands(parent: Command): void {
  const crm = parent.command("crm").description("按账号管理 CRM 字段资料");
  crm.command("sync")
    .description("同步当前登录账号的字段元数据，整批成功后更新版本")
    .option("--dir <path>", "缓存根目录（默认 ~/.xiaoshouyi/crm-metadata）")
    .option("--tickets", "同步工单、客户、用户、派工池、池成员和部门的字段定义")
    .option("--only <apiKeys>", "指定对象，逗号分隔")
    .option("--force", "刷新选定对象，保留其他对象")
    .option("--migrate-legacy", "确认旧根目录资料属于当前账号并导入，不查询对象")
    .action(withAuth(async (opts: SyncOpts, command: Command) => {
      try {
        const result = await sync(opts, command.optsWithGlobals().dryRun === true);
        console.log(JSON.stringify(result, null, 2));
        if (result.failed.length) process.exitCode = 1;
      } catch (error) { handleError(error); }
    }));
  crm.command("status")
    .description("查看当前账号的本地字段资料与版本")
    .option("--dir <path>", "检查的缓存根目录")
    .action(async (opts: SyncOpts) => {
      try {
        const root = opts.dir ? path.resolve(opts.dir) : crmKnowledgeDir();
        const { directory, snapshot, versionDir } = await knowledgeLocation(root);
        const files = await Promise.all(Object.entries(names).map(async ([key, name]) => {
          const base = key === "guide" || key === "dictionary" ? directory : versionDir;
          if (!base) return { key, file: name, exists: false };
          const file = path.join(base, name);
          const stat = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          return { key, file, exists: !!stat, size: stat?.size, updatedAt: stat?.mtime.toISOString() };
        }));
        console.log(JSON.stringify({ dir: directory, snapshot, files }, null, 2));
      } catch (error) { handleError(error); }
    });
}
