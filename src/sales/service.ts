import { isAxiosError } from "axios";
import { readSignal } from "../api/budget.js";
import { ApiError, PermissionError } from "../api/errors.js";
import { escapeSql } from "../utils/index.js";
import { hciConditions, LineAmounts, reconcile } from "./finance.js";
import { pageMeta, queryPage, queryPages, recordId, referenceId, SalesDataError, type SalesRecord } from "./query.js";

const quoteLink = "quotationDetailEntityRelQuotationEntity";
const quoteLineFields = `id,${quoteLink},quotationDetailEntityRelProduct,quantity,priceDomestic,amountDomestic,aggregatedPriceDomestic,aggregatedAmountDomestic,customItem1__c,customItem5__c,customItem21__c,customItem25__c,customItem26__c,customItem55__c,customItem56__c,customItem57__c`;
const productFields = "id,orderId,productId,quantity,priceTotal,customItem186__c,customItem190__c,customItem193__c,customItem215__c,customItem250__c,customItem257__c";
const orderFields = "id,po,signDate__c,amount,initAmount,productsAmount,lineItemCount,isCube__c,customItem224__c,accountId,opportunityId,orderRelQuotationEntity,customItem428__c,customItem429__c,customItem430__c,customItem445__c";
const lineBytes = 1024 * 1024;

interface LineOptions { lineOffset: number; lineLimit: number }

// A failed member must also stop the other readers from issuing their next page.
async function readTogether<T>(run: (signal: AbortSignal) => Promise<T>) {
  const local = new AbortController();
  const parent = readSignal();
  try {
    return await run(parent ? AbortSignal.any([local.signal, parent]) : local.signal);
  } finally {
    local.abort();
  }
}

class LineWindow {
  readonly records: SalesRecord[] = [];
  readonly amounts = new LineAmounts();
  totalSize = 0;
  private bytes = 0;
  private full = false;
  private inspected = 0;

  constructor(readonly options: LineOptions, private readonly maxBytes: number) {}

  append(row: SalesRecord, position: number, mismatched = false) {
    if (position < this.options.lineOffset || this.atCapacity) return;
    // Count a foreign row's position for pagination, but don't display it under this order.
    if (mismatched) {
      this.inspected++;
      return;
    }
    this.bytes += Buffer.byteLength(JSON.stringify(row));
    if (this.bytes > this.maxBytes) {
      if (!this.records.length) throw new SalesDataError("单条明细超过响应预算，请减少订单数量或按订单号单独查询");
      this.full = true;
      return;
    }
    this.records.push(row);
    this.inspected++;
  }

  get meta() {
    const scanned = pageMeta(this.totalSize, this.inspected, this.options.lineOffset);
    const meta = { ...scanned, returned: this.records.length, truncated: this.records.length < this.totalSize };
    return this.amounts.readError ? {
      ...meta, totalSize: this.totalSize || null, nextOffset: null, truncated: true, complete: false,
    } : meta;
  }
  get atCapacity() { return this.full || this.inspected >= this.options.lineLimit; }
}

function quotation(order: SalesRecord): string | undefined {
  const value = order.orderRelQuotationEntity;
  return value === undefined || value === null || value === "" ? undefined : referenceId(value);
}

function readIssue(error: unknown) {
  if (error instanceof SalesDataError) return error.message;
  if (error instanceof PermissionError) return "当前账号无权读取";
  const code = error instanceof ApiError ? error.code : isAxiosError(error) ? error.response?.status : undefined;
  if (code === 403) return "当前账号无权读取";
  if (code === 404) return "记录不存在或不可见";
  // Authentication, transport and cancellation failures still belong to the gateway.
  throw error;
}

function lineLink(value: unknown, expectedId: string) {
  if (value == null || value === "") return "missing";
  try {
    return referenceId(value) === expectedId ? "matched" : "mismatched";
  } catch (error) {
    if (error instanceof SalesDataError) return "invalid";
    throw error;
  }
}

async function readLines(id: string, options: LineOptions, table: "orderProduct" | "quoteLine", full: boolean, signal: AbortSignal, bytes = lineBytes) {
  const lines = new LineWindow(options, bytes);
  const isQuote = table === "quoteLine";
  const link = isQuote ? quoteLink : "orderId";
  const sql = `select ${isQuote ? quoteLineFields : productFields} from ${table} where ${link} = ${id}`;
  let index = full ? 0 : options.lineOffset;
  try {
    for await (const page of queryPages(sql, index, full ? Infinity : options.lineLimit, signal)) {
      lines.totalSize = page.totalSize;
      for (const row of page.records) {
        const relation = lineLink(row[link], id);
        if (!full && link in row && relation !== "matched") throw new SalesDataError("明细未关联至所请求的订单或报价单");
        if (full) lines.amounts.add(row[isQuote ? "amountDomestic" : "priceTotal"], relation);
        lines.append(row, index++, relation === "mismatched");
      }
      if (!full && lines.atCapacity) break;
    }
  } catch (error) {
    if (!full) throw error;
    lines.amounts.readError = readIssue(error);
  }
  return lines;
}

async function getQuote(id: string, signal: AbortSignal) {
  const fields = "id,name,quotationAmountDomestic,listTotalDomestic,totalDiscountAmountDomestic,quotationQuantity,customItem59__c,customItem67__c";
  const page = await queryPage(`select ${fields} from quote where id = ${id}`, { size: 1, signal });
  if (page.totalSize > 1 || (page.count && page.lastId !== id)) throw new SalesDataError("报价单未唯一匹配关联 ID");
  return page.records[0] ?? null;
}

async function readQuote(id: string | undefined, signal: AbortSignal, compare: boolean) {
  if (!id) return { quote: null, issue: "订单缺少有效的关联报价单 ID" };
  try {
    const quote = await getQuote(id, signal);
    return { quote, issue: quote ? undefined : "关联报价单不存在或不可见" };
  } catch (error) {
    if (!compare) throw error;
    return { quote: null, issue: `关联报价单读取失败，${readIssue(error)}` };
  }
}

export async function orderDetail(options: LineOptions & { orderNo: string }, compare = false) {
  try {
    const matches = await queryPage(`select ${orderFields} from order where po = '${escapeSql(options.orderNo)}'`, { size: 2 });
    if (!matches.totalSize) throw new SalesDataError("订单不存在或当前账号无权读取");
    if (matches.totalSize !== 1) throw new SalesDataError(`订单号匹配 ${matches.totalSize} 笔订单，无法唯一选定`);
    const order = matches.records[0];
    if (order.po !== options.orderNo) throw new SalesDataError("查询结果与请求订单号不匹配");
    let quotationId: string | undefined;
    try {
      quotationId = quotation(order);
    } catch (error) {
      if (!compare || !(error instanceof SalesDataError)) throw error;
    }
    const [{ quote, issue }, lines, products] = await readTogether(signal => Promise.all([
      readQuote(quotationId, signal, compare),
      quotationId ? readLines(quotationId, options, "quoteLine", compare, signal) : new LineWindow(options, lineBytes),
      compare ? readLines(recordId(order.id), options, "orderProduct", true, signal) : null,
    ]));
    const meta = { orders: pageMeta(1, 1), quotes: pageMeta(quote ? 1 : 0, quote ? 1 : 0), quoteLines: lines.meta };
    const detail = { order, quote, quoteLines: lines.records };
    if (!products) return { ...detail, meta };
    const reconciliation = reconcile(order, products.amounts, lines.amounts, issue);
    return {
      ...detail, orderProducts: products.records, reconciliation,
      meta: { ...meta, orderProducts: products.meta, complete: reconciliation.status !== "无法核对" },
    };
  } catch (error) {
    if (!compare) throw error;
    return {
      order: null, quote: null, orderProducts: [], quoteLines: [], meta: { complete: false },
      reconciliation: { status: "无法核对", flags: [readIssue(error)] },
    };
  }
}

class MissingQuoteLink extends SalesDataError {}

async function quoteBatch(ids: string[], options: LineOptions, bytes: number) {
  const groups = new Map(ids.map(id => [id, new LineWindow(options, bytes)]));
  const sql = `select ${quoteLineFields} from quoteLine where ${quoteLink} in (${ids.join(",")})`;
  let seen = 0;
  for await (const page of queryPages(sql)) {
    // The IN query provides only a combined count. Switch to per-quote windows when
    // one large quote would force reading many pages we cannot return.
    if (page.totalSize > ids.length * options.lineLimit) return null;
    seen += page.count;
    for (const row of page.records) {
      if (row[quoteLink] == null) throw new MissingQuoteLink("批量查询缺少关联报价单字段");
      const group = groups.get(referenceId(row[quoteLink]));
      if (!group) throw new SalesDataError("报价行关联超出订单范围");
      group.append(row, group.totalSize++);
    }
    if (seen < page.totalSize && [...groups.values()].some(group => group.atCapacity)) return null;
  }
  return groups;
}

async function loadQuoteGroups(ids: string[], options: LineOptions, bytes: number) {
  let batchSize = Number(process.env.XSY_QUOTE_BATCH_SIZE ?? 20);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 20)
    throw new SalesDataError("XSY_QUOTE_BATCH_SIZE 须为 1 到 20 的整数");
  const groups = new Map<string, LineWindow>();
  let start = 0;
  while (start < ids.length) {
    const batch = ids.slice(start, start + batchSize);
    if (batch.length > 1 && !options.lineOffset && options.lineLimit === 1000) {
      try {
        const lines = await quoteBatch(batch, options, bytes);
        if (lines) {
          for (const [id, group] of lines) groups.set(id, group);
          start += batch.length;
          continue;
        }
      } catch (error) {
        const status = error instanceof ApiError ? error.code : isAxiosError(error) ? error.response?.status : undefined;
        if (!(error instanceof MissingQuoteLink) && status !== 400 && status !== 414 && status !== 422) throw error;
      }
      batchSize = 1;
    }
    const single = ids.slice(start, start + 3);
    await readTogether(signal => Promise.all(single.map(async id => {
      groups.set(id, await readLines(id, options, "quoteLine", false, signal, bytes));
    })));
    start += single.length;
  }
  return groups;
}

interface ListOptions { limit: number; offset: number }

export async function hciDetails(options: LineOptions & ListOptions & { orderNo?: string }) {
  const where = hciConditions + (options.orderNo ? ` and po = '${escapeSql(options.orderNo)}'` : "");
  const fields = "id,po,signDate__c,amount,accountId,orderRelQuotationEntity,customItem428__c,customItem429__c,customItem430__c,customItem445__c";
  const page = await queryPage(`select ${fields} from order where ${where}`, { offset: options.offset, size: options.limit });
  if (options.orderNo && page.records.some(order => order.po !== options.orderNo))
    throw new SalesDataError("查询结果与请求订单号不匹配");
  const ids = [...new Set(page.records.map(quotation).filter(id => id !== undefined))];
  const groups = await loadQuoteGroups(ids, options, Math.floor(lineBytes / Math.max(page.count, 1)));
  const orders = page.records.map(order => {
    const id = quotation(order);
    const group = id ? groups.get(id) : undefined;
    return { order, quotationId: id ?? null, quoteLines: group?.records ?? [], meta: { quoteLines: group?.meta ?? pageMeta(0, 0) } };
  });
  return { orders, meta: pageMeta(page.totalSize, page.count, options.offset) };
}

async function resolvePriceBook(explicit?: string) {
  const configured = explicit ?? process.env.XSY_STANDARD_PRICEBOOK_ID;
  if (configured !== undefined) return { id: recordId(configured), name: null, source: explicit ? "request" : "configuration" };
  const result = await queryPage("select id,name from priceBook where name = '标准价格表'", { size: 2 });
  if (result.totalSize !== 1 || result.records[0].name !== "标准价格表")
    throw new SalesDataError("标准价格表未唯一匹配，请指定 priceBookId 或设置 XSY_STANDARD_PRICEBOOK_ID");
  return { id: recordId(result.records[0].id), name: "标准价格表", source: "name" };
}

export async function standardPricebook(options: ListOptions & { productId?: string; priceBookId?: string }) {
  const priceBook = await resolvePriceBook(options.priceBookId);
  const { id } = priceBook;
  const where = `priceBookId = ${id}` + (options.productId ? ` and productId = ${options.productId}` : "");
  const fields = "id,priceBookId,productId,productPrice,bookPrice,productPriceDomestic,enableFlg,standardFlg,maintenanceStatus,fscProductModel,fscProductSpec,customItem23__c";
  const result = await queryPage(`select ${fields} from priceBookEntry where ${where}`, { offset: options.offset, size: options.limit });
  for (const row of result.records) {
    if (("priceBookId" in row && referenceId(row.priceBookId) !== id) ||
      (options.productId && referenceId(row.productId) !== options.productId)) throw new SalesDataError("价格表明细与筛选条件不匹配");
  }
  return { priceBook, entries: result.records, meta: pageMeta(result.totalSize, result.count, options.offset) };
}
