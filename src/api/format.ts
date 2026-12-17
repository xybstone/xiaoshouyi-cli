// 响应格式化输出 — json / table / raw

import { formatTable } from "../utils/index.js";
import type { ApiResponse } from "../types/index.js";

type OutputFormat = "json" | "table" | "raw";

interface FormatOptions {
  format: OutputFormat;
  fields?: string[];
  jq?: string; // 留作扩展
}

// 主格式化入口
export function formatOutput(
  response: Omit<ApiResponse, "code" | "result"> & {
    code: number | string; result?: unknown; data?: unknown;
  },
  options: FormatOptions
): string {
  if (response.code !== 200 && response.code !== "200") {
    return JSON.stringify({ code: response.code, msg: response.msg }, null, 2);
  }

  const value = Object.hasOwn(response, "result") ? response.result : response.data;
  const result = options.fields?.length ? project(value, options.fields) : value;

  switch (options.format) {
    case "json":
      return JSON.stringify({ code: 200, result }, null, 2);
    case "table":
      return formatAsTable(result);
    case "raw":
      if (typeof result === "string") return result;
      if (Array.isArray(result)) return result.map(item => typeof item === "string" ? item : JSON.stringify(item)).join("\n");
      return JSON.stringify(result ?? null);
    default:
      return JSON.stringify({ code: 200, result }, null, 2);
  }
}

function project(value: unknown, fields: string[]): unknown {
  const pick = (row: unknown) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return {};
    return Object.fromEntries(fields.map(field => [field,
      Object.hasOwn(row, field) ? (row as Record<string, unknown>)[field] : undefined,
    ]));
  };
  if (Array.isArray(value)) return value.map(pick);
  if (value && typeof value === "object" && "records" in value && Array.isArray(value.records)) {
    const meta = ["totalSize", "count", "pageCount", "page", "size", "hasMore", "nextPage"];
    const entries = Object.entries(value).filter(([key, item]) => meta.includes(key) &&
      (item === null || typeof item === "number" || typeof item === "boolean"));
    return { ...Object.fromEntries(entries), records: value.records.map(pick) };
  }
  return pick(value);
}

// 将 result 转为表格字符串
function formatAsTable(result: unknown): string {
  if (!result || typeof result !== "object") return String(result);

  if (Array.isArray(result)) {
    return formatTable(result as Record<string, unknown>[]);
  }

  const obj = result as Record<string, unknown>;

  // 列表查询结果: { totalSize, count, records: [...] }
  if (Array.isArray(obj.records)) {
    return formatTable(obj.records as Record<string, unknown>[])
      + `\n(${obj.count ?? obj.records.length} of ${obj.totalSize ?? "?"} records)`
      + ("hasMore" in obj ? ` hasMore=${obj.hasMore ?? "?"}` : "");
  }

  // 单条记录
  if (Object.keys(obj).length > 0) {
    return formatTable([obj]);
  }

  return String(result);
}
