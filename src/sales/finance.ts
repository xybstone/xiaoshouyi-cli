import { SalesDataError, pageMeta, queryPages, type SalesRecord } from "./query.js";

const cst = 8 * 3600_000;
const day = 24 * 3600_000;
export const hciConditions = "customItem428__c = '国内业务事业部' and amount >= 0 and isCube__c = true";

function units(value: unknown, places = 2): bigint | null {
  if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^(-?)(\d{1,40})(?:\.(\d{1,40}))?$/.exec(String(value).trim());
  if (!match) return null;
  const fractional = (match[3] ?? "").replace(/0+$/, "");
  if (fractional.length > places) return null;
  return BigInt(`${match[1]}${match[2]}${fractional.padEnd(places, "0")}`);
}

function decimal(value: bigint | null, places = 2) {
  if (value === null) return null;
  const digits = (value < 0n ? -value : value).toString().padStart(places + 1, "0");
  const text = `${value < 0n ? "-" : ""}${digits.slice(0, -places)}.${digits.slice(-places)}`;
  const numeric = Number(text);
  return units(numeric, places) === value ? numeric : text;
}

export class LineAmounts {
  total = 0n;
  positive = 0n;
  included = 0;
  excluded = 0;
  zero = 0;
  readonly links = { matched: 0, missing: 0, invalid: 0, mismatched: 0 };
  readError?: string;

  add(value: unknown, link: keyof LineAmounts["links"]) {
    this.links[link]++;
    const amount = units(value);
    if (amount === null) {
      this.excluded++;
      return;
    }
    this.total += amount;
    this.included++;
    if (amount === 0n) this.zero++;
    if (amount > 0n) this.positive += amount;
  }

  get count() { return this.included + this.excluded; }
  get complete() { return !this.readError && this.included > 0 && this.excluded === 0 && this.links.mismatched === 0; }
  get coverage() {
    return {
      included: this.included, excluded: this.excluded, zero: this.zero,
      visibleAmount: this.included ? decimal(this.total) : null,
      links: this.links, readError: this.readError,
    };
  }

  problems(label: string, field: string) {
    const issues: string[] = [];
    if (this.readError) issues.push(`${label}读取不完整，${this.readError}`);
    else if (!this.count) issues.push(`没有${label}`);
    if (this.excluded) issues.push(`${label}金额无效或缺失`);
    if (this.links.missing) issues.push(`${label}关联字段 ${field} 缺失或为空`);
    if (this.links.invalid) issues.push(`${label}关联字段 ${field} 无效`);
    if (this.links.mismatched) issues.push(`${label}关联字段 ${field} 与目标不匹配`);
    return issues;
  }
}

const moneyPolicy = {
  version: "domestic-v1",
  precision: 2,
  basis: "按原字段值计算，未核实币种与含税口径，未换汇、未调整税额，不代表确收。超过两位有效小数不自动舍入。",
};

export function reconcile(order: SalesRecord, products: LineAmounts, quotes: LineAmounts, quoteIssue?: string) {
  const amount = units(order.amount);
  const unavailable: string[] = [];
  if (amount === null) unavailable.push("订单金额无效或缺失");
  if (quoteIssue) unavailable.push(quoteIssue);
  const count = units(order.lineItemCount, 0);
  const validCount = count !== null && count >= 0n && count <= BigInt(Number.MAX_SAFE_INTEGER);
  if (order.lineItemCount == null || order.lineItemCount === "") unavailable.push("订单主表缺少明细数 lineItemCount");
  else if (!validCount) unavailable.push("订单主表明细数 lineItemCount 无效");
  else if (count !== BigInt(products.count))
    unavailable.push("订单主表记录的明细数与已读取条数不符");
  unavailable.push(...products.problems("订单明细", "orderId"), ...quotes.problems("报价行", "quotationDetailEntityRelQuotationEntity"));
  const flags = [...unavailable];
  const difference = (total: bigint, label?: string) => {
    if (amount === null || unavailable.length) return null;
    const diff = amount - total;
    if (label && (diff > 1n || diff < -1n)) flags.push(`订单主表与${label}金额不一致`);
    return decimal(diff);
  };
  const diffs = {
    orderVsOrderProducts: difference(products.total, "订单明细"),
    orderVsQuoteLines: difference(quotes.total, "报价行"),
    orderVsPositiveQuoteLines: difference(quotes.positive),
  };
  if (quotes.zero) flags.push("包含零价报价行");
  return {
    orderAmount: decimal(amount),
    orderProductAmount: products.complete ? decimal(products.total) : null,
    quoteAmount: quotes.complete ? decimal(quotes.total) : null,
    positiveQuoteAmount: quotes.complete ? decimal(quotes.positive) : null,
    policy: {
      ...moneyPolicy, version: "domestic-v2", tolerance: 0.01, sources: ["order.amount", "orderProduct.priceTotal", "quoteLine.amountDomestic"],
      lineBasis: "订单行数与 order.lineItemCount 核对。报价行只核验当前账号可见的分页总数，未核实全局行数与父子行独立计价规则。",
      visibleAmount: "仅表示返回行中可解析的金额小计，包含关联未核实的行。无法核对时仅供排查。",
    },
    coverage: {
      orderProducts: { ...products.coverage, declaredCount: validCount ? Number(count) : null },
      quoteLines: { ...quotes.coverage, declaredCount: null },
    },
    diffs, flags,
    status: unavailable.length ? "无法核对" : flags.length ? "需要核对" : "一致",
  };
}

function dayStart(value: string): number {
  const midnight = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== value)
    throw new SalesDataError("日期必须为有效的 YYYY-MM-DD");
  return midnight - cst;
}

export async function monthlySummary(input: { start?: string; end?: string }) {
  const now = new Date(Date.now() + cst);
  const end = input.end ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  const endDate = new Date(dayStart(end) + cst);
  endDate.setUTCMonth(endDate.getUTCMonth() - 23, 1);
  const start = input.start ?? endDate.toISOString().slice(0, 10);
  const since = dayStart(start);
  const until = dayStart(end) + day;
  if (since >= until) throw new SalesDataError("开始日期不能晚于结束日期");
  const where = `${hciConditions} and signDate__c >= ${since} and signDate__c < ${until}`;
  const months = new Map<string, { orderCount: number; amount: bigint; productsAmount: bigint }>();
  const startedAt = new Date().toISOString();
  let returned = 0;
  for await (const page of queryPages(`select id,signDate__c,amount,productsAmount from order where ${where}`)) {
    for (const order of page.records) {
      const rawTime = order.signDate__c;
      const timestamp = typeof rawTime === "string" && /^-?\d+$/.test(rawTime) ? Number(rawTime) : rawTime;
      if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp < since || timestamp >= until)
        throw new SalesDataError("订单签约日期无效或超出查询范围，无法生成月报");
      const amount = units(order.amount);
      const quantity = units(order.productsAmount, 6);
      if (amount === null || amount < 0n || quantity === null)
        throw new SalesDataError("存在无效订单金额或产品总数，无法生成完整月报");
      const month = new Date(timestamp + cst).toISOString().slice(0, 7);
      const row = months.get(month) ?? { orderCount: 0, amount: 0n, productsAmount: 0n };
      row.orderCount++;
      row.amount += amount;
      row.productsAmount += quantity;
      months.set(month, row);
    }
    returned += page.count;
  }
  const rows = [...months.keys()].sort().map(month => {
    const row = months.get(month)!;
    return { month, orderCount: row.orderCount, amount: decimal(row.amount), productsAmount: decimal(row.productsAmount, 6) };
  });
  return {
    start, end, rows,
    meta: { ...pageMeta(returned, returned), startedAt, completedAt: new Date().toISOString() },
    policy: { ...moneyPolicy, timeZone: "Asia/Shanghai", quantity: "order.productsAmount 是全部订单明细数量合计，不能视为一体机台数" },
  };
}
