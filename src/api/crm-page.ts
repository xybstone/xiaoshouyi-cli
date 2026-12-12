// CRM 网页接口有时只返回 hasMore 或 pageCount，不将本页行数当成总数。
export interface CrmPage {
  totalSize: number | null;
  page: number;
  size: number;
  count: number;
  hasMore: boolean | null;
  nextPage: number | null;
  records: Record<string, unknown>[];
}

export interface CrmPageMetadata {
  totalSize?: number;
  pageCount?: number;
  hasMore?: boolean;
}

export function crmPage(meta: CrmPageMetadata, records: CrmPage["records"], page: number, size: number): CrmPage {
  const { totalSize = null, pageCount = null, hasMore = null } = meta;
  if ((totalSize != null && (!Number.isSafeInteger(totalSize) || totalSize < 0)) ||
      (pageCount != null && (!Number.isSafeInteger(pageCount) || pageCount < 0)) ||
      (hasMore != null && typeof hasMore !== "boolean")) throw new Error("CRM 分页元数据无效");
  const end = (page - 1) * size + records.length;
  const signals = [hasMore, pageCount == null ? null : page < pageCount, totalSize == null ? null : end < totalSize];
  const more = signals.find(value => value !== null) ?? null;
  if (signals.some(value => value !== null && value !== more) || (!records.length && more) ||
      (records.length > 0 && ((totalSize != null && end > totalSize) || (pageCount != null && page > pageCount))))
    throw new Error("CRM 返回的分页数据不完整或相互矛盾");
  return { totalSize, count: records.length, records, page, size, hasMore: more, nextPage: more ? page + 1 : null };
}

export function crmId(value: unknown): string {
  if ((typeof value === "string" && value.trim()) || Number.isSafeInteger(value)) return String(value);
  throw new Error("CRM 返回的记录 ID 缺失或精度不足");
}
