import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { z } from "zod";
import { accountScopeHash } from "./auth/scope.js";

export function crmKnowledgeDir(): string {
  const override = process.env.XSY_CRM_KNOWLEDGE_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".xiaoshouyi", "crm-metadata");
}

export const CRM_KNOWLEDGE_FILES = {
  dictionary: "crm-key-field-dictionary.json",
  relations: "crm-enums-and-relations.json",
  metadata: "crm-field-metadata-full.json",
  guide: "CRM字段字典与分析映射.md",
} as const;

export const crmApiKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,255}$/);
const choices = z.array(z.looseObject({})).nullish();
export const describeSchema = z.looseObject({
  apiKey: crmApiKey,
  fields: z.array(z.looseObject({
    apiKey: z.string().optional(), propertyname: z.string().optional(),
    selectitem: choices, options: choices,
  }).refine(field => crmApiKey.safeParse(field.apiKey ?? field.propertyname).success)).min(1),
});
const metadataSchema = z.array(z.object({ apiKey: crmApiKey, response: describeSchema })
  .refine(entry => entry.apiKey === entry.response.apiKey));
export type MetadataEntry = z.infer<typeof metadataSchema>[number];

export async function readIfExists(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function knowledgeLocation(root = crmKnowledgeDir(), scope?: string) {
  const account = scope ?? await accountScopeHash();
  const directory = path.join(root, "scopes", account);
  const pointer = path.join(directory, "current.json");
  const raw = await readIfExists(pointer);
  const snapshot = raw === undefined ? undefined : z.object({
    scope: z.literal(account), version: z.uuid(), publishedAt: z.iso.datetime(),
    objects: z.array(crmApiKey).min(1).refine(keys => new Set(keys).size === keys.length),
  }).parse(JSON.parse(raw));
  const versionDir = snapshot && path.join(directory, "versions", snapshot.version);
  return { root, account, directory, pointer, snapshot, versionDir };
}

export function parseMetadata(raw: string, expected?: string[]): MetadataEntry[] {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("元数据 JSON 损坏，请重新同步"); }
  const entries = metadataSchema.safeParse(value);
  if (!entries.success || new Set(entries.data.map(entry => entry.apiKey)).size !== entries.data.length ||
      (expected && (expected.length !== entries.data.length || expected.some((key, i) => entries.data[i].apiKey !== key))))
    throw new Error("字段资料损坏或对象重复，请重新同步");
  return entries.data;
}

function missingHint(): Error {
  return new Error("当前账号的 CRM 字段资料缺失，请运行 xsy crm sync，技服工单另运行 xsy crm sync --tickets。旧版资料须核对来源后运行 xsy crm sync --migrate-legacy。");
}

export async function getCrmFieldDictionary(dictionaryOnly = false): Promise<unknown> {
  const { directory, versionDir } = await knowledgeLocation();
  if (dictionaryOnly) {
    const raw = await readIfExists(path.join(directory, CRM_KNOWLEDGE_FILES.dictionary));
    if (raw === undefined) throw new Error("当前账号尚未配置关键字段字典。可去掉 dictionaryOnly 读取已同步的关联和枚举。");
    return { dictionary: JSON.parse(raw) };
  }
  const [dictionary, relations, guide] = await Promise.all([
    readIfExists(path.join(directory, CRM_KNOWLEDGE_FILES.dictionary)),
    versionDir && readIfExists(path.join(versionDir, CRM_KNOWLEDGE_FILES.relations)),
    readIfExists(path.join(directory, CRM_KNOWLEDGE_FILES.guide)),
  ]);
  if (dictionary === undefined && relations === undefined) throw missingHint();
  return {
    dictionary: dictionary === undefined ? null : JSON.parse(dictionary),
    relations: relations === undefined ? null : JSON.parse(relations),
    guide: guide ?? null,
    sourceDir: directory,
  };
}

let cached: { file: string; entries: Promise<Map<string, MetadataEntry["response"]>> } | undefined;

export async function getCrmObjectMetadata(apiKey: string, fields?: string[]): Promise<unknown> {
  if (!crmApiKey.safeParse(apiKey).success) throw new Error("无效 CRM 对象名");
  const { versionDir, snapshot } = await knowledgeLocation();
  if (!versionDir) throw missingHint();
  const file = path.join(versionDir, CRM_KNOWLEDGE_FILES.metadata);
  if (cached?.file !== file) {
    const entries = readIfExists(file).then(raw => {
      if (!raw) throw missingHint();
      return new Map(parseMetadata(raw, snapshot?.objects).map(item => [item.apiKey, item.response]));
    });
    cached = { file, entries };
    entries.catch(() => { if (cached?.entries === entries) cached = undefined; });
  }
  const found = (await cached.entries).get(apiKey);
  if (!found) throw new Error(`未知 CRM 对象: ${apiKey}`);
  if (!fields) return structuredClone(found);
  const wanted = new Set(fields);
  const selected = found.fields.filter(f => wanted.has((f.apiKey ?? f.propertyname)!));
  const present = new Set(selected.map(f => f.apiKey ?? f.propertyname));
  const missing = [...wanted].filter(key => !present.has(key));
  if (missing.length) throw new Error("当前对象的字段资料中未找到 " + missing.join(", "));
  return { apiKey, fields: structuredClone(selected) };
}
