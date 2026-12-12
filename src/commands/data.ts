import { Option, type Command } from "commander";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { withAuth } from "../middleware/auth-check.js";
import { handleError } from "./shared.js";
import { syncObject, ticketSummary, warehousePath, warehouseStatus } from "../data/warehouse.js";

const presets: Record<string, string[]> = {
  order: [
    "po",
    "lineItemCount",
    "amount",
    "signDate__c",
    "productsAmount",
    "orderRelQuotationEntity",
    "accountId",
    "isCube__c",
    "customItem428__c",
  ],
  orderProduct: ["orderId", "productId", "quantity", "priceTotal", "customItem250__c"],
  quote: ["id"],
  quoteLine: [
    "quotationDetailEntityRelQuotationEntity",
    "quantity",
    "amountDomestic",
    "customItem26__c",
    "customItem56__c",
  ],
  fieldJob: ["fieldJobAccountId", "status", "entityType", "customItem62__c"],
};

// Online reads resolve their scope through getRequestSession. Offline reads use
// the local binding only. Authentication failures never cause an automatic fallback.
function local(command: Command) {
  return command.option("--offline", "仅使用当前本地身份的已发布快照，不续期、不联网核验权限");
}

export function registerDataCommands(parent: Command) {
  const data = parent.command("data").description("按身份隔离的 CRM 本地增量数据与分析");
  data
    .command("sync")
    .description("只读 CRM，事务更新本地快照。未指定对象时同步订单、明细、报价与报价行")
    .argument("[object]", "对象 API Key")
    .option("--columns <fields>", "自定义单个对象字段，逗号分隔")
    .option("--time-field <key>", "已核验的更新时间字段", "updatedAt")
    .addOption(new Option("--time-unit <unit>", "源更新时间单位").choices(["ms", "s"]).default("ms"))
    .option("--overlap-ms <ms>", "增量回看窗口毫秒数", "300000")
    .option("--full", "从头重新读取并替换指定对象，核对已删除或不再可见的行")
    .action(
      withAuth(
        async (
          name: string | undefined,
          options: {
            columns?: string;
            timeField: string;
            timeUnit: "ms" | "s";
            overlapMs: string;
            full?: boolean;
          },
          command: Command,
        ) => {
          try {
            if (command.optsWithGlobals().dryRun) throw new Error("data sync 不支持预览");
            if (!name && options.columns) throw new Error("自定义字段需明确对象");
            const snapshots = [];
            for (const object of name ? [name] : ["order", "orderProduct", "quote", "quoteLine"]) {
              const fields =
                options.columns?.split(",").map((field) => field.trim()) ??
                (Object.hasOwn(presets, object) ? presets[object] : undefined);
              if (!fields) throw new Error("未登记对象需通过 --columns 明确指定可读取字段");
              snapshots.push(
                await syncObject({
                  object,
                  fields,
                  timeField: options.timeField,
                  timeUnit: options.timeUnit,
                  overlapMs: Number(options.overlapMs),
                  full: options.full,
                }),
              );
            }
            console.log(JSON.stringify({ snapshots }));
          } catch (error) {
            handleError(error);
          }
        },
      ),
    );
  local(data.command("status"))
    .description("查询本地已发布快照与未完成任务")
    .action(async (options: { offline?: boolean }) => {
      try {
        console.log(JSON.stringify(await warehouseStatus(options.offline)));
      } catch (error) {
        handleError(error);
      }
    });
  local(data.command("ticket-summary"))
    .description("按业务类型、状态和阶段统计本地工单快照")
    .option("--rules <path>", "经确认的本租户工单分类规则 JSON 数组，缺少规则的组合记为未知")
    .action(async (options: { rules?: string; offline?: boolean }) => {
      try {
        const rules = options.rules ? JSON.parse(await readFile(options.rules, "utf8")) : [];
        console.log(JSON.stringify(await ticketSummary(rules, options.offline)));
      } catch (error) {
        handleError(error);
      }
    });
  local(data.command("analyze"))
    .description("基于已发布快照进行订单、报价和 BOM 分析（需安装 Python 分析依赖）")
    .option("--bom <orderNo>", "按订单号返回 BOM 分类与原文")
    .action(async (options: { bom?: string; offline?: boolean }) => {
      try {
        const file = await warehousePath(options.offline);
        const script = fileURLToPath(new URL("../scripts/analyze.py", import.meta.url));
        if (options.bom !== undefined && !options.bom.trim()) throw new Error("订单号不能为空");
        const child = spawn(
          process.env.XSY_PYTHON || "python3",
          [
            script,
            file,
            ...(options.offline ? ["--offline"] : []),
            ...(options.bom ? [`--bom=${options.bom}`] : []),
          ],
          {
            stdio: ["ignore", "inherit", "inherit"],
            env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("XSY_"))),
          },
        );
        await new Promise<void>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code) => {
            if (code !== 0) process.exitCode = 1;
            resolve();
          });
        });
      } catch (error) {
        handleError(error);
      }
    });
}
