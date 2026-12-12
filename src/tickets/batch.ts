import { classifyAuthError } from "../api/errors.js";
import { buildListQuery, escapeSql } from "../utils/index.js";
import type { TicketReferences } from "./references.js";
import {
  DEFAULT_FIELDS, at, batchGetSchema, batchIdSchema, fail, object, parseInput,
  type BatchGetInput, type RecordData, type TicketBackend, type TicketContext,
} from "./types.js";

function responseId(value: unknown) {
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  const parsed = batchIdSchema.safeParse(raw);
  if (!parsed.success) fail("INVALID_RESPONSE", "批量读取返回无效或不安全的 ID");
  return parsed.data;
}

function field(row: RecordData, key: string) {
  return Object.hasOwn(row, key) ? row[key] : at(row, key);
}

// The entire requested set fits in one page. A short page cannot establish
// which IDs are unavailable. Never join an unexpected or duplicate row.
async function queryIds(
  backend: TicketBackend, apiKey: string, idField: string, fields: string[], ids: Set<string>, filters: string[] = [],
) {
  const inClause = `${idField} in (${Array.from(ids, (id) => `'${escapeSql(id)}'`).join(",")})`;
  const page = await backend.query(buildListQuery(apiKey, [...new Set([idField, ...fields])], {
    where: [...filters, inClause].join(" and "), order: `${idField} asc`, offset: 0, size: ids.size,
  }));
  if (!Array.isArray(page.records) || page.records.length !== page.count || page.count !== page.totalSize || page.count > ids.size)
    fail("INVALID_RESPONSE", "批量读取返回数量不一致或结果不完整");
  const byId = new Map<string, RecordData>();
  for (const row of page.records) {
    const id = responseId(field(object(row), idField));
    if (byId.has(id) || !ids.has(id)) fail("INVALID_RESPONSE", "批量读取返回重复或未请求的 ID");
    byId.set(id, row);
  }
  return byId;
}

async function customerNames(refs: TicketReferences, context: TicketContext, ids: Set<string>) {
  const names = new Map<string, string>();
  if (!ids.size) return names;
  if ((await refs.backend.context()).key !== context.key) fail("CONTEXT_MISMATCH", "读取客户前身份发生变化");
  const contract = refs.contracts.find((c) => c.kind === "customer");
  if (contract) {
    if (contract.verification !== "verified") return undefined;
    refs.assertScope(context);
    if (contract.options) {
      for (const option of contract.options) if (ids.has(option.id)) names.set(option.id, option.name);
      return names;
    }
    // Never bypass a custom endpoint or drop required pool/department filters.
    if (!contract.query || contract.query.filters.some((f) => f.input)) return undefined;
  }
  const q = contract?.query ?? { apiKey: "account", idField: "id", nameField: "accountName", filters: [] };
  const filters = q.filters.map((f) => `${f.field} = '${escapeSql(String(f.value))}'`);
  let rows;
  try {
    rows = await queryIds(refs.backend, q.apiKey, q.idField, [q.nameField], ids, filters);
  } catch (error) {
    if (classifyAuthError(error).code === "FORBIDDEN") return names;
    throw error;
  }
  for (const [id, row] of rows) {
    const name = field(row, q.nameField);
    if (typeof name === "string" && name && name.length <= 1000) names.set(id, name);
  }
  return names;
}

async function contexts(refs: TicketReferences, context: TicketContext, rows: Map<string, RecordData>, canReadLink: boolean) {
  const links = new Map<string, string | undefined | null>();
  const accounts = new Set<string>();
  for (const [id, row] of rows) {
    const ref = canReadLink ? row.fieldJobAccountId : undefined;
    const account = ref == null ? ref : responseId(object(ref).id ?? ref);
    links.set(id, account);
    if (account) accounts.add(account);
  }
  const names = await customerNames(refs, context, accounts);
  return Object.fromEntries(Array.from(links, ([id, link]) => {
    const name = link && names?.get(link);
    const account = name ? { coverage: "verified", records: [{ id: link, name }] }
      : { coverage: link === null ? "not_linked" : link && names ? "unavailable" : "unverified" };
    return [id, { account }];
  }));
}

export async function batchGetTickets(refs: TicketReferences, raw: BatchGetInput) {
  const args = parseInput(batchGetSchema, raw);
  const ids = new Set(args.ids);
  const context = await refs.backend.context();
  const metadata = await refs.backend.metadata();
  const available = new Set(metadata.fields.filter((f) => f.enabled !== false).map((f) => f.apiKey));
  available.add("id");
  const fields = args.fields ?? DEFAULT_FIELDS.filter((key) => available.has(key));
  if (fields.some((key) => !available.has(key))) fail("UNVERIFIED", "请求字段尚未核验");
  const fetchLink = args.includeContext && available.has("fieldJobAccountId");
  const rows = await queryIds(refs.backend, "fieldJob", "id", fetchLink ? [...fields, "fieldJobAccountId"] : fields, ids);
  const returnedIds = [...ids].filter((id) => rows.has(id));
  const records = returnedIds.map((id) => {
    const row = rows.get(id)!;
    return Object.fromEntries(fields.map((key) => [key, key === "id" ? id : field(row, key) ?? null]));
  });
  const contextById = args.includeContext ? await contexts(refs, context, rows, fetchLink) : undefined;
  if ((await refs.backend.context()).key !== context.key) fail("CONTEXT_MISMATCH", "批量读取期间身份发生变化");
  return {
    records, returnedIds, unavailableIds: [...ids].filter((id) => !rows.has(id)),
    count: records.length, totalSize: ids.size, ...(contextById ? { contextById } : {}),
  };
}
