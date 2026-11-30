// crm 命令 — CRM 字段资料的本地生成
//
// 字段元数据（对象 describe 结果、枚举与关联）属于各租户自己的组织配置，
// 不随仓库分发。使用方用自己的账号导出到本机缓存目录：
//   xsy crm sync
// 之后 sales_crm_field_dictionary / sales_crm_object_metadata 等能力从这里读取。

import { Command } from "commander";
import fs from "node:fs/promises";
import path from "node:path";
import { withAuth } from "../middleware/auth-check.js";
import { describeObject } from "../services/object.service.js";
import { API_KEY_MAP } from "../config.js";
import { crmKnowledgeDir, CRM_KNOWLEDGE_FILES } from "../crm-knowledge.js";
import { handleError } from "./shared.js";

/** 需要完整字段元数据的对象（订单/报价/产品/客户/商机链路） */
const METADATA_OBJECTS = [
  "order",
  "orderProduct",
  "quote",
  "quoteLine",
  "product",
  "priceBook",
  "priceBookEntry",
  "account",
  "opportunity",
] as const;

interface SyncOpts {
  dir?: string;
  force?: boolean;
  only?: string;
}

function labelOf(apiKey: string): string {
  return API_KEY_MAP[apiKey]?.label ?? apiKey;
}

/** 从 describe 响应里抽出枚举与关联字段
 *  → {apiKey, label, fields:[{apiKey, label, type, options, referTo?}]}
 *  枚举值在 selectitem，关联对象在 referTo；两者都保留，缺一个也照样收录 */
function extractEnums(apiKey: string, response: unknown): unknown {
  const fields = (response as { fields?: Array<Record<string, unknown>> })?.fields;
  if (!Array.isArray(fields)) return { apiKey, label: labelOf(apiKey), fields: [] };

  const picked = fields
    .map(f => {
      const selectItems = Array.isArray(f.selectitem) ? (f.selectitem as Array<Record<string, unknown>>) : [];
      const options = selectItems.map(o => ({
        label: o.label,
        value: o.value,
        apiKey: o.apiKey,
        dependentValue: o.dependentValue ?? [],
        isActive: o.isActive ?? true,
      }));
      return {
        apiKey: f.apiKey,
        label: f.label,
        type: f.type,
        ...(f.referTo ? { referTo: f.referTo } : {}),
        options,
      };
    })
    .filter(f => f.options.length > 0 || "referTo" in f);

  return { apiKey, label: labelOf(apiKey), fields: picked };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function registerCrmCommands(parent: Command): void {
  const crm = parent.command("crm").description("CRM 字段资料（本地生成，不入仓库）");

  // ---- xsy crm sync ----
  crm
    .command("sync")
    .description("从当前登录账号导出 CRM 字段元数据到本地缓存目录")
    .option("--dir <path>", "输出目录（默认 ~/.xiaoshouyi/crm-metadata）")
    .option("--only <apiKeys>", "只导出指定对象，逗号分隔")
    .option("--force", "覆盖已存在的文件（默认跳过已生成的对象）")
    .action(
      withAuth(async (opts: SyncOpts) => {
        try {
          const dir = opts.dir ? path.resolve(opts.dir) : crmKnowledgeDir();
          await fs.mkdir(dir, { recursive: true });

          const targets = opts.only
            ? opts.only.split(",").map(s => s.trim()).filter(Boolean)
            : [...METADATA_OBJECTS];

          const metadataFile = path.join(dir, CRM_KNOWLEDGE_FILES.metadata);
          const relationsFile = path.join(dir, CRM_KNOWLEDGE_FILES.relations);

          // 先完整导出到内存，全部成功才落盘，避免半套文件覆盖掉完整的一套
          const nextMetadata: Array<{ apiKey: string; response: unknown }> =
            !opts.force && (await pathExists(metadataFile))
              ? (JSON.parse(await fs.readFile(metadataFile, "utf8")) as Array<{ apiKey: string; response: unknown }>)
              : [];
          const nextRelations: Array<{ apiKey: string }> =
            !opts.force && (await pathExists(relationsFile))
              ? (JSON.parse(await fs.readFile(relationsFile, "utf8")) as Array<{ apiKey: string }>)
              : [];

          const done: string[] = [];
          const skipped: string[] = [];
          const failed: Array<{ apiKey: string; error: string }> = [];

          // 串行导出：CRM describe 有频率限制，不并发打
          for (const apiKey of targets) {
            if (!opts.force && (nextMetadata.some(m => m.apiKey === apiKey) || nextRelations.some(r => r.apiKey === apiKey))) {
              skipped.push(apiKey);
              continue;
            }
            try {
              const resp = await describeObject(apiKey);
              const payload = (resp as { data?: unknown }).data ?? resp;
              nextMetadata.splice(0, nextMetadata.length, ...nextMetadata.filter(m => m.apiKey !== apiKey), { apiKey, response: payload });
              nextRelations.splice(0, nextRelations.length, ...nextRelations.filter(r => r.apiKey !== apiKey), extractEnums(apiKey, payload) as { apiKey: string });
              done.push(apiKey);
            } catch (err) {
              failed.push({ apiKey, error: err instanceof Error ? err.message : String(err) });
            }
          }

          if (done.length > 0) {
            await fs.writeFile(metadataFile, JSON.stringify(nextMetadata, null, 2), "utf8");
            await fs.writeFile(relationsFile, JSON.stringify(nextRelations, null, 2), "utf8");
          }

          console.log(JSON.stringify({
            status: failed.length ? "partial" : "ok",
            dir,
            exported: done,
            skipped,
            failed,
            note: "字段字典（crm-key-field-dictionary.json）与分析映射为人工整理内容，不在 sync 范围内；缺失时相关 MCP 工具会以可用部分返回。",
            next: "MCP 侧可用 sales_crm_object_metadata / sales_crm_field_dictionary 读取；换目录请设 XSY_CRM_KNOWLEDGE_DIR。",
          }, null, 2));

          if (failed.length) process.exitCode = 1;
        } catch (err) {
          handleError(err);
        }
      })
    );

  // ---- xsy crm status ----
  crm
    .command("status")
    .description("查看本地字段资料状态")
    .option("--dir <path>", "检查的目录")
    .action(async (opts: { dir?: string }) => {
      const dir = opts.dir ? path.resolve(opts.dir) : crmKnowledgeDir();
      const files = await Promise.all(
        Object.entries(CRM_KNOWLEDGE_FILES).map(async ([key, name]) => {
          const full = path.join(dir, name);
          try {
            const st = await fs.stat(full);
            return { key, file: name, exists: true, size: st.size, updatedAt: st.mtime.toISOString() };
          } catch {
            return { key, file: name, exists: false };
          }
        })
      );
      console.log(JSON.stringify({ dir, files }, null, 2));
    });
}
