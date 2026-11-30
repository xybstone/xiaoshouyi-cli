// crm-knowledge — CRM 字段知识的运行时加载
//
// 字段元数据（describe 导出）不在仓库里，由使用方用本人账号自行生成：
//   xsy crm sync          → 写入 ~/.xiaoshouyi/crm-metadata/
// 这里只负责按需读取，读不到时给出明确指引，而不是静默失败。

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

/** 字段资料目录；可用 XSY_CRM_KNOWLEDGE_DIR 覆盖 */
export function crmKnowledgeDir(): string {
  const override = process.env.XSY_CRM_KNOWLEDGE_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), ".xiaoshouyi", "crm-metadata");
}

export const CRM_KNOWLEDGE_FILES = {
  dictionary: "crm-key-field-dictionary.json",
  relations: "crm-enums-and-relations.json",
  metadata: "crm-field-metadata-full.json",
  guide: "CRM字段字典与分析映射.md",
} as const;

/** 缺失提示：报清目录、缺哪些文件、怎么生成 */
function missingHint(dir: string, missing: string[]): Error {
  return new Error(
    [
      `CRM 字段资料缺失：${missing.join("、")}`,
      `查找目录：${dir}`,
      "生成方式（需要本人 CRM 账号，导出的内容包含本人所在组织的字段定义）：",
      "  xsy crm sync",
      "或指定已有目录：",
      "  export XSY_CRM_KNOWLEDGE_DIR=/path/to/crm-metadata",
    ].join("\n"),
  );
}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/** 字段字典 + 枚举 + 分析映射；字典和枚举都缺才报错，部分缺失按可用内容返回 */
export async function getCrmFieldDictionary(): Promise<unknown> {
  const dir = crmKnowledgeDir();
  const [dictionary, relations, guide] = await Promise.all([
    readIfExists(path.join(dir, CRM_KNOWLEDGE_FILES.dictionary)),
    readIfExists(path.join(dir, CRM_KNOWLEDGE_FILES.relations)),
    readIfExists(path.join(dir, CRM_KNOWLEDGE_FILES.guide)),
  ]);

  const missing = (
    [
      dictionary === undefined ? CRM_KNOWLEDGE_FILES.dictionary : null,
      relations === undefined ? CRM_KNOWLEDGE_FILES.relations : null,
    ] as Array<string | null>
  ).filter((x): x is string => x !== null);

  if (missing.length === 2) throw missingHint(dir, missing);

  return {
    dictionary: dictionary === undefined ? null : JSON.parse(dictionary),
    relations: relations === undefined ? null : JSON.parse(relations),
    guide: guide ?? null,
    sourceDir: dir,
  };
}

/** 单个对象的字段元数据 */
export async function getCrmObjectMetadata(apiKey: string): Promise<unknown> {
  const dir = crmKnowledgeDir();
  const file = path.join(dir, CRM_KNOWLEDGE_FILES.metadata);
  const raw = await readIfExists(file);
  if (raw === undefined) throw missingHint(dir, [CRM_KNOWLEDGE_FILES.metadata]);

  const metadata = JSON.parse(raw) as Array<{ apiKey: string; response: unknown }>;
  const found = metadata.find(item => item.apiKey === apiKey);
  if (!found) throw new Error(`未知 CRM 对象: ${apiKey}`);
  return found.response;
}
