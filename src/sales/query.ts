import { getApiClient } from "../api/client.js";
import { readSignal } from "../api/budget.js";
import { ApiError } from "../api/errors.js";
import { QUERY_PATH } from "../config.js";
import type { QueryResult } from "../types/index.js";

export type SalesRecord = Record<string, unknown>;
export type QueryPage = QueryResult<SalesRecord> & { lastId?: string };
export interface PageOptions {
  offset?: number;
  size?: number;
  previousId?: string;
  expectedTotal?: number;
  signal?: AbortSignal;
}

export class SalesDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SalesDataError";
  }
}

function record(value: unknown): value is SalesRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function recordId(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9]\d{0,39}$/.test(value)) return value;
  throw new SalesDataError("CRM 未返回有效的正整数 ID，无法核验查询范围");
}

export function referenceId(value: unknown): string {
  return recordId(record(value) ? value.id : value);
}

function bounds({ offset = 0, size = 100 }: PageOptions) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(size) || size < 1 || size > 100)
    throw new SalesDataError("查询偏移量无效或页长不在 1 至 100 范围内");
  return { offset, size };
}

function parseResponse(raw: unknown, _headers: unknown, status?: number): unknown {
  // Preserve HTTP errors (including HTML login responses) for the shared auth interceptor.
  if (typeof raw !== "string" || (status !== undefined && status >= 300)) return raw;
  try {
    return JSON.parse(raw, (_key, value, context?: { source?: string }) => {
      if (typeof value !== "number" || !context?.source) return value;
      // Node 22+ exposes the original JSON token, even when conversion to Number lost cents or ID digits.
      const literal = context.source.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
      return String(value) !== literal || Math.abs(value) > Number.MAX_SAFE_INTEGER ? context.source : value;
    });
  } catch {
    throw new SalesDataError("CRM 查询响应不是合法 JSON");
  }
}

export function decodeQueryPage(raw: unknown, options: PageOptions = {}): QueryPage {
  const { offset, size } = bounds(options);
  if (!record(raw)) throw new SalesDataError("CRM 查询响应结构异常");
  if (raw.code !== 200 && raw.code !== "200") {
    if (typeof raw.code !== "number" && typeof raw.code !== "string")
      throw new SalesDataError("CRM 查询未返回业务状态码");
    throw new ApiError(Number(raw.code) || 502, `CRM 查询失败（业务码 ${Number(raw.code) || "未知"}）`);
  }
  if (!record(raw.result)) throw new SalesDataError("CRM 查询缺少 result，无法确认数据完整性");
  const { records, totalSize, count } = raw.result;
  if (typeof totalSize !== "number" || !Number.isSafeInteger(totalSize) || totalSize < 0)
    throw new SalesDataError("CRM 查询缺少可靠总数 totalSize");
  if (options.expectedTotal !== undefined && totalSize !== options.expectedTotal)
    throw new SalesDataError("分页期间 CRM 总数改变，统计已中断，请重新查询");
  if (!Array.isArray(records) || count !== records.length || count !== Math.min(size, Math.max(totalSize - offset, 0)))
    throw new SalesDataError("CRM 分页返回条数、count 与预期页长不一致");
  let lastId = options.previousId === undefined ? undefined : recordId(options.previousId);
  const rows = records.map((row: unknown) => {
    if (!record(row)) throw new SalesDataError("CRM 查询存在无效记录");
    const id = recordId(row.id);
    if (lastId && (id.length < lastId.length || (id.length === lastId.length && id <= lastId)))
      throw new SalesDataError("CRM 分页 ID 重复或顺序异常，无法确认数据完整性");
    lastId = id;
    return row;
  });
  return { records: rows, totalSize, count, lastId };
}

export async function queryPage(sql: string, options: PageOptions = {}): Promise<QueryPage> {
  const { offset, size } = bounds(options);
  const signal = options.signal ?? readSignal();
  signal?.throwIfAborted();
  const response = await getApiClient().get<unknown>(QUERY_PATH, {
    params: { q: `${sql} order by id asc limit ${offset},${size}` },
    signal,
    maxContentLength: 16 * 1024 * 1024,
    transformResponse: parseResponse,
  });
  signal?.throwIfAborted();
  return decodeQueryPage(response.data, options);
}

export async function* queryPages(sql: string, offset = 0, limit = Infinity, signal?: AbortSignal): AsyncGenerator<QueryPage> {
  let previousId: string | undefined;
  let expectedTotal: number | undefined;
  let remaining = limit;
  while (remaining > 0) {
    const page = await queryPage(sql, { offset, size: Math.min(100, remaining), previousId, expectedTotal, signal });
    yield page;
    expectedTotal = page.totalSize;
    previousId = page.lastId;
    offset += page.count;
    remaining -= page.count;
    if (offset >= expectedTotal) break;
  }
}

export function pageMeta(totalSize: number, returned: number, offset = 0) {
  return {
    totalSize,
    returned,
    offset,
    nextOffset: offset + returned < totalSize ? offset + returned : null,
    truncated: returned < totalSize,
    consistency: "best_effort",
  };
}
