import type { Command } from "commander";
import { ApiError, AuthError, classifyError } from "../api/errors.js";
import { formatOutput } from "../api/format.js";
import { requireAuth } from "../middleware/auth-check.js";
import { withCliPolicy } from "../middleware/cli-policy.js";
import type { ApiResponse, GlobalOptions } from "../types/index.js";

export interface BusinessOptions extends Partial<GlobalOptions> {
  comment?: string;
  data?: string;
  page?: string;
  size?: string;
  sort?: string;
  order?: string;
  object?: string;
  status?: string;
}

export function parseData(opts: BusinessOptions): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(opts.data ?? ""); }
  catch { throw new Error("--data 必须是合法 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length)
    throw new Error("--data 必须是非空 JSON 对象");
  return value as Record<string, unknown>;
}

export function handleError(error: unknown): void {
  const e = classifyError(error);
  console.log(JSON.stringify({ status: "error", code: e instanceof ApiError || e instanceof AuthError ? e.code : e.name, message: e.message }));
  process.exitCode = 1;
}

export function paged(command: Command): Command {
  return command.option("--page <n>", "页码", "1").option("--size <n>", "每页条数，最大 100", "20");
}

export function pageOptions(opts: BusinessOptions) {
  function positive(value: string, name: string, max: number) {
    if (!/^[1-9]\d*$/.test(value) || Number(value) > max) throw new Error(`${name} 必须为 1 至 ${max} 的整数`);
    return Number(value);
  }
  const page = positive(opts.page ?? "1", "--page", 100000);
  const size = positive(opts.size ?? "20", "--size", 100);
  return { page, size, offset: (page - 1) * size };
}

type BusinessMode = "read" | "query" | "describe" | "write" | "cookie";

function validateRead(response: ApiResponse & { data?: unknown }, mode: BusinessMode): void {
  const result = Object.hasOwn(response, "result") ? response.result : response.data;
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("CRM 查询缺少有效结果");
  const row = result as Record<string, unknown>;
  if (mode === "describe" && !Array.isArray(row.fields)) throw new Error("CRM 对象缺少字段定义");
  if (mode !== "query") return;
  const { count, totalSize, records } = row;
  if (!Array.isArray(records) || records.some(record => !record || typeof record !== "object" || Array.isArray(record)))
    throw new Error("CRM 列表缺少有效记录数组");
  if ((count !== undefined && count !== records.length) ||
      (totalSize != null && (!Number.isSafeInteger(totalSize) || Number(totalSize) < records.length)))
    throw new Error("CRM 返回的分页数量和记录不一致");
}

// Commander 将业务参数、本地选项、命令实例依次传入，统一从命令实例读取全局选项。
export function businessAction(
  fn: (options: BusinessOptions, ...args: string[]) => Promise<ApiResponse>,
  mode: BusinessMode = "read",
) {
  return async (...args: unknown[]) => {
    try {
      const command = args.at(-1) as Command;
      const options = command.optsWithGlobals<BusinessOptions>();
      const preview = mode === "write" && options.dryRun;
      await withCliPolicy(command, async () => {
        if (!preview && mode !== "cookie") await requireAuth();
        const response = await fn(options, ...args.slice(0, -2) as string[]);
        if (!response || !["number", "string"].includes(typeof response.code)) throw new Error("无效的 CRM 响应");
        if (![200, "200"].includes(response.code)) process.exitCode = 1;
        else if (mode !== "write") validateRead(response, mode);
        console.log(formatOutput(response, {
          format: preview ? "json" : options.format ?? "json",
          fields: preview ? undefined : options.fields?.split(",").map(field => field.trim()),
        }));
      });
    } catch (error) { handleError(error); }
  };
}
