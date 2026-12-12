import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getApiClient } from "../../src/api/client.js";
import { withBudget } from "../../src/api/budget.js";
import { callMcpTool, mcpToolDefinitions } from "../../src/mcp-tools.js";

vi.mock("../../src/api/client.js", async () => {
  const { default: axios } = await import("axios");
  const client = axios.create();
  return { getApiClient: () => client };
});

const queries: string[] = [];
const summary = "sales_monthly_summary";
const comparison = "sales_order_reconciliation";
const hci = "sales_hci_quote_details";
const book = "sales_standard_pricebook";
const orderNo = "PO-TEST";
const link = "quotationDetailEntityRelQuotationEntity";
const month = { start: "2026-01-01", end: "2026-01-31" };
const signed = Date.parse("2026-01-01T00:00:00+08:00");

function page(records: unknown[], totalSize = records.length) {
  return { code: "200", result: { records, totalSize, count: records.length } };
}

function mockCRM(reply: (sql: string, offset: number, size: number) => unknown) {
  getApiClient().defaults.adapter = async config => {
    expect(config.method).toBe("get");
    const sql = config.params.q;
    const [, offset, size] = sql.match(/ order by id asc limit (\d+),(\d+)$/);
    queries.push(sql);
    const data = await reply(sql, Number(offset), Number(size));
    return { config, data, status: 200, statusText: "OK", headers: {} };
  };
}

beforeEach(() => {
  queries.length = 0;
  vi.stubEnv("XSY_STANDARD_PRICEBOOK_ID", undefined);
  vi.stubEnv("XSY_QUOTE_BATCH_SIZE", undefined);
  mockCRM(() => { throw new Error("Unexpected CRM request"); });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("sales MCP validation", () => {
  it("publishes strict inputs with optional defaults and read-only annotations", () => {
    const tools = mcpToolDefinitions().filter(t => t.name.startsWith("sales_"));
    expect(tools).toHaveLength(8);
    for (const tool of tools) expect(tool).toMatchObject({
      inputSchema: { type: "object", additionalProperties: false }, annotations: { readOnlyHint: true },
    });
    expect(tools.find(t => t.name === comparison)?.inputSchema.required).toEqual(["orderNo"]);
  });

  it.each<[string, Record<string, unknown>]>([
    [summary, { start: "2026-02-31" }], [summary, { start: "2026-03-01", end: "2026-01-01" }],
    [book, { productId: "1.2" }], [book, { productId: 123 }], [book, { priceBookId: "0" }],
    [book, { limit: "10" }], [hci, { limit: 101 }], [hci, { limit: 1.1 }], [hci, { offset: -1 }],
    [comparison, {}], [comparison, { orderNo: "  " }], [comparison, { orderNo, lineLimit: 0 }],
    ["sales_crm_field_dictionary", { extra: 1 }], ["sales_crm_object_metadata", { apiKey: "bad.key" }],
  ])("rejects invalid %s arguments %j before reading", async (name, args) => {
    await expect(callMcpTool(name, args)).rejects.toThrow(/参数|日期/);
    expect(queries).toHaveLength(0);
  });
});

describe("sales reconciliation", () => {
  const compare = () => callMcpTool(comparison, { orderNo });
  function setup(amount: unknown, products: unknown[], quotes: unknown[], orderOverrides = {}) {
    mockCRM((sql, offset, size) => {
      if (sql.includes(" from order ")) return page([{ id: 1, po: orderNo, amount, lineItemCount: products.length, orderRelQuotationEntity: 2, ...orderOverrides }]);
      if (sql.includes(" from quote ")) return page([{ id: 2 }]);
      const isQuote = sql.includes(" from quoteLine ");
      const amounts = isQuote ? quotes : products;
      return page(amounts.slice(offset, offset + size).map((value, i) => ({
        id: offset + i + 1,
        ...(isQuote ? { [link]: { id: "2" }, amountDomestic: value } : { orderId: 1, priceTotal: value }),
      })), amounts.length);
    });
  }

  it.each([10, 100])("applies the same cent threshold at %i", async base => {
    setup(base + 0.01, [base], [base]);
    await expect(compare()).resolves.toMatchObject({ reconciliation: {
      status: "一致", diffs: { orderVsOrderProducts: 0.01, orderVsQuoteLines: 0.01 }, policy: { tolerance: 0.01 },
    } });
    setup(base - 0.02, [base], [base]);
    await expect(compare()).resolves.toMatchObject({ reconciliation: {
      status: "需要核对", diffs: { orderVsOrderProducts: -0.02 },
    } });
  });

  it.each(["N/A", null, undefined, NaN, Infinity, false, "1.001", "", "-", "1e2"])("records invalid amount %j as unavailable", async bad => {
    setup(1, [1, bad], [1]);
    await expect(compare()).resolves.toMatchObject({ reconciliation: {
      status: "无法核对", orderProductAmount: null, diffs: { orderVsOrderProducts: null },
      coverage: { orderProducts: { included: 1, excluded: 1 } },
    } });
  });

  it("distinguishes zero from missing data, negative credits, and partial visibility", async () => {
    setup(0, [], [1, -1]);
    await expect(compare()).resolves.toMatchObject({ reconciliation: { status: "无法核对", quoteAmount: 0, positiveQuoteAmount: 1 } });
    setup(0, [0], [0]);
    await expect(compare()).resolves.toMatchObject({ reconciliation: { status: "需要核对", flags: ["包含零价报价行"] } });
    setup(1, [1], [1], { lineItemCount: 2 });
    await expect(compare()).resolves.toMatchObject({ reconciliation: { status: "无法核对" } });
  });

  it.each([undefined, null, "", "N/A", -1, 1.5, false, 0, 2])("rejects missing, invalid or inconsistent lineItemCount %j", async lineItemCount => {
    setup(100, [100], [100], { lineItemCount });
    await expect(compare()).resolves.toMatchObject({
      meta: { complete: false },
      reconciliation: {
        status: "无法核对", orderAmount: 100, orderProductAmount: 100, quoteAmount: 100,
        flags: [expect.stringMatching(/订单主表.*明细数/)], diffs: { orderVsOrderProducts: null, orderVsQuoteLines: null },
      },
    });
  });

  const singleOrder = { id: 1, po: orderNo, amount: 100, lineItemCount: 1, orderRelQuotationEntity: { id: "2" } };
  const product = { id: 4, priceTotal: 100, orderId: "1" };
  const quoteLine = { id: 5, amountDomestic: 100, [link]: { id: 2 } };

  function respondToOrder(overrides: Record<string, unknown>) {
    const responses: Record<string, unknown> = {
      order: page([singleOrder]), quote: page([{ id: 2 }]), orderProduct: page([product]), quoteLine: page([quoteLine]),
      ...overrides,
    };
    mockCRM(sql => responses[sql.match(/ from (\w+) /)![1]]);
  }

  it.each([
    [undefined, "missing"], [null, "missing"], ["", "missing"],
    [0, "invalid"], [{ id: "" }, "invalid"], [{}, "invalid"], [99, "mismatched"], [{ id: "99" }, "mismatched"],
  ] as const)("rejects incomplete parent links %j even when both visible sums match", async (reference, issue) => {
    respondToOrder({
      orderProduct: page([{ id: 4, priceTotal: 100, ...(reference === undefined ? {} : { orderId: reference }) }]),
      quoteLine: page([{ id: 5, amountDomestic: 100, ...(reference === undefined ? {} : { [link]: reference }) }]),
    });
    await expect(compare()).resolves.toMatchObject({
      order: singleOrder, meta: { complete: false },
      reconciliation: {
        status: "无法核对", orderAmount: 100,
        flags: [expect.stringContaining("orderId"), expect.stringContaining(link)],
        coverage: {
          orderProducts: { declaredCount: 1, links: { [issue]: 1 }, visibleAmount: 100 },
          quoteLines: { declaredCount: null, links: { [issue]: 1 }, visibleAmount: 100 },
        },
        diffs: { orderVsOrderProducts: null, orderVsQuoteLines: null },
      },
    });
  });

  it("checks every page and hides unrelated lines without repeating their offsets", async () => {
    respondToOrder({ quoteLine: page([{ ...quoteLine, [link]: 99 }, { id: 6, amountDomestic: 0, [link]: 2 }]) });
    await expect(callMcpTool(comparison, { orderNo, lineLimit: 1 })).resolves.toMatchObject({
      quoteLines: [], meta: { quoteLines: { returned: 0, nextOffset: 1 } },
      reconciliation: { status: "无法核对", orderProductAmount: 100, quoteAmount: null },
    });
    mockCRM((sql, offset, size) => {
      if (sql.includes(" from order ")) return page([{ ...singleOrder, lineItemCount: 101 }]);
      if (sql.includes(" from quote ")) return page([{ id: 2 }]);
      if (sql.includes(" from quoteLine ")) return page([quoteLine]);
      return offset ? page([{ id: 101, priceTotal: 0 }], 101)
        : page(Array.from({ length: size }, (_, i) => ({ id: i + 1, priceTotal: 1, orderId: 1 })), 101);
    });
    await expect(callMcpTool(comparison, { orderNo, lineLimit: 1 })).resolves.toMatchObject({
      orderProducts: [{ id: 1 }], reconciliation: {
        status: "无法核对", flags: [expect.stringContaining("orderId")],
        coverage: { orderProducts: { links: { matched: 100, missing: 1 }, visibleAmount: 100 } },
      },
    });
  });

  it.each([page([]), page([{ id: 3 }]), page([{ id: 2 }], 2), { code: 403 }, { code: "404" }])(
    "retains visible amounts if the quote is missing, ambiguous or denied %#", async quote => {
      respondToOrder({ quote });
      await expect(compare()).resolves.toMatchObject({
        order: singleOrder, quote: null, quoteLines: [quoteLine], orderProducts: [product], meta: { complete: false },
        reconciliation: {
          status: "无法核对", orderAmount: 100, orderProductAmount: 100, quoteAmount: 100,
          flags: [expect.stringContaining("报价单")],
        },
      });
    },
  );

  it.each([undefined, "", null, { id: 0 }, "bad"])("retains order totals without requesting invalid quotation ID %j", async orderRelQuotationEntity => {
    respondToOrder({ order: page([{ ...singleOrder, orderRelQuotationEntity }]) });
    await expect(compare()).resolves.toMatchObject({
      reconciliation: { status: "无法核对", orderAmount: 100, orderProductAmount: 100, quoteAmount: null },
    });
    expect(queries).toHaveLength(2);
  });

  it("treats quote quantity as distinct from the number of visible lines", async () => {
    respondToOrder({ quote: page([{ id: 2, quotationQuantity: 70 }]) });
    await expect(compare()).resolves.toMatchObject({
      meta: { complete: true }, reconciliation: {
        status: "一致", coverage: { quoteLines: { declaredCount: null, links: { matched: 1 } } },
      },
    });
  });

  it.each([{ code: "403" }, page([quoteLine], 2), { code: 200, result: { records: [quoteLine], totalSize: 1 } }])(
    "keeps the readable side on an incomplete or denied detail response %#", async quoteLineResponse => {
      respondToOrder({ quoteLine: quoteLineResponse });
      await expect(compare()).resolves.toMatchObject({
        order: singleOrder, orderProducts: [product],
        meta: { complete: false, quoteLines: { totalSize: null, complete: false } },
        reconciliation: {
          status: "无法核对", orderProductAmount: 100, quoteAmount: null, flags: [expect.stringContaining("报价行读取不完整")],
        },
      });
    },
  );

  it("does not select the first duplicate or issue follow-up queries", async () => {
    mockCRM(() => page([{ id: 1, po: orderNo }, { id: 2, po: orderNo }]));
    await expect(compare()).resolves.toMatchObject({ order: null, reconciliation: { status: "无法核对", flags: [expect.stringMatching(/匹配 2 笔/)] } });
    expect(queries).toHaveLength(1);
    await expect(callMcpTool("sales_order_detail", { orderNo })).rejects.toThrow(/唯一/);
  });

  it("reports missing permission or truncation without a financial verdict", async () => {
    for (const response of [{ code: "403" }, page([{ id: 1 }], 2)]) {
      mockCRM(() => response);
      await expect(compare()).resolves.toMatchObject({ meta: { complete: false }, reconciliation: { status: "无法核对" } });
    }
  });

  it("totals all pages and only returns the requested section of both sets of lines", async () => {
    const values = Array(201).fill("0.1000");
    setup("20.10", values, values, { lineItemCount: "201" });
    await expect(callMcpTool(comparison, { orderNo, lineOffset: 99, lineLimit: 2 })).resolves.toMatchObject({
      quoteLines: [{ id: 100 }, { id: 101 }], orderProducts: [{ id: 100 }, { id: 101 }],
      reconciliation: { status: "一致", quoteAmount: 20.1, orderProductAmount: 20.1 },
      meta: { quoteLines: { totalSize: 201, returned: 2, nextOffset: 101, truncated: true } },
    });
    expect(queries).toHaveLength(8);
  });

  it("limits large BOM responses and supplies the next usable offset", async () => {
    mockCRM(sql => {
      if (sql.includes(" from order ")) return page([{ id: 1, po: orderNo, orderRelQuotationEntity: 2 }]);
      if (sql.includes(" from quote ")) return page([{ id: 2 }]);
      const large = "中".repeat(200_000);
      return page(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, customItem26__c: large })), 200);
    });
    await expect(callMcpTool("sales_order_bom", { orderNo })).resolves.toMatchObject({
      meta: { quoteLines: { totalSize: 200, returned: 1, nextOffset: 1 } },
    });
    expect(queries).toHaveLength(3);
  });
});

describe("sales monthly reports", () => {
  function orders(offset: number, length: number) {
    return Array.from({ length }, (_, i) => ({
      id: offset + i + 1, signDate__c: signed, amount: "0.10", productsAmount: "1.000001",
    }));
  }

  it("aggregates 10,001 orders in exact units across 101 pages", async () => {
    mockCRM((_sql, offset, size) => page(orders(offset, Math.min(size, 10001 - offset)), 10001));
    await expect(callMcpTool(summary, month)).resolves.toMatchObject({
      rows: [{ month: "2026-01", orderCount: 10001, amount: 1000.1, productsAmount: 10001.010001 }],
      meta: { returned: 10001, totalSize: 10001, truncated: false, consistency: "best_effort" },
    });
    expect(queries).toHaveLength(101);
  });

  it("uses Beijing time for month boundaries and a rolling default window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-12-31T16:00:00Z"));
    mockCRM(() => page([
      { id: 1, signDate__c: signed - 1, amount: "10", productsAmount: 1 },
      { id: 2, signDate__c: String(signed), amount: 11, productsAmount: 2 },
    ]));
    await expect(callMcpTool(summary, {})).resolves.toMatchObject({
      start: "2024-02-01", end: "2026-01-31",
      rows: [{ month: "2025-12", amount: 10 }, { month: "2026-01", amount: 11 }],
    });
    expect(queries[0]).toContain(`signDate__c < ${Date.parse("2026-02-01T00:00:00+08:00")}`);
  });

  it("preserves decimal digits and IDs beyond Number precision from JSON on the wire", async () => {
    mockCRM(() => `{"code":200,"result":{"count":2,"totalSize":2,"records":[
      {"id":9007199254740992,"signDate__c":${signed},"amount":9007199254740992.17,"productsAmount":1},
      {"id":9007199254740993,"signDate__c":${signed},"amount":0.98,"productsAmount":1}]}}`);
    await expect(callMcpTool(summary, month)).resolves.toMatchObject({
      rows: [{ amount: "9007199254740993.15", productsAmount: 2 }],
    });
  });

  it.each([
    { code: 200 },
    { code: 200, result: { records: [], count: 0 } },
    { code: 200, result: { records: orders(0, 100), totalSize: 200, count: 5 } },
    page(orders(0, 50), 200),
    page([{ id: 1, signDate__c: signed - 1, amount: 1, productsAmount: 1 }]),
    page([{ id: 1, signDate__c: signed, amount: null, productsAmount: 1 }]),
    page([{ id: 1, signDate__c: signed, amount: 1 }]),
  ])("blocks incomplete or invalid reports %#", async response => {
    mockCRM(() => response);
    await expect(callMcpTool(summary, month)).rejects.toThrow();
    expect(queries).toHaveLength(1);
  });

  it.each([[0, 200], [99, 200], [100, 201]])("stops on duplicate pages, overlap, or changing totals %#", async (offset, total) => {
    mockCRM((_sql, requested) => requested ? page(orders(offset, 100), total) : page(orders(0, 100), 200));
    await expect(callMcpTool(summary, month)).rejects.toThrow(/ID 重复|总数改变/);
    expect(queries).toHaveLength(2);
  });

  it("cancels work without starting the next page", async () => {
    const controller = new AbortController();
    mockCRM(() => {
      controller.abort();
      return page(orders(0, 100), 200);
    });
    await expect(withBudget(summary, controller.signal, true, () => callMcpTool(summary, month))).rejects.toMatchObject({ code: "CANCELLED" });
    expect(queries).toHaveLength(1);
  });
});

describe("bounded sales requests", () => {
  it("queries one price entry out of 10,000 with one request using a tenant-specific price book", async () => {
    vi.stubEnv("XSY_STANDARD_PRICEBOOK_ID", "123");
    mockCRM(() => page([{ id: 15, priceBookId: 123, productId: 3 }], 10_000));
    await expect(callMcpTool(book, { limit: 1, offset: 14, productId: "3" })).resolves.toMatchObject({
      priceBook: { id: "123", source: "configuration", name: null }, meta: { totalSize: 10_000, returned: 1, truncated: true, nextOffset: 15 },
    });
    expect(queries).toEqual([expect.stringContaining("priceBookId = 123 and productId = 3 order by id asc limit 14,1")]);
  });

  it("resolves only a unique standard price book and accepts an explicit ID", async () => {
    mockCRM(sql => sql.includes(" from priceBook ") ? page([{ id: 13, name: "标准价格表" }]) : page([]));
    await expect(callMcpTool(book, {})).resolves.toMatchObject({ priceBook: { id: "13" } });
    expect(queries).toHaveLength(2);
    mockCRM(() => page([{ id: 1 }, { id: 2 }]));
    await expect(callMcpTool(book, {})).rejects.toThrow(/未唯一匹配/);
    mockCRM(() => page([]));
    await expect(callMcpTool(book, { priceBookId: "999" })).resolves.toMatchObject({ priceBook: { id: "999" } });
    expect(queries.at(-1)).toContain("priceBookId = 999");
  });

  const hciOrders = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, orderRelQuotationEntity: 100 + i }));

  it("fetches the first 20 HCI orders out of 10,000 and groups the 20 related lines in two calls", async () => {
    mockCRM(sql => sql.includes(" from order ") ? page(hciOrders, 10_000) : page(hciOrders.map((row, i) => ({
      id: i + 1, [link]: 119 - i, quantity: row.id,
    }))));
    const result = await callMcpTool(hci, {});
    expect(result).toMatchObject({
      orders: hciOrders.map((order, i) => ({ order, quoteLines: [{ id: 20 - i }] })),
      meta: { totalSize: 10_000, returned: 20, nextOffset: 20 },
    });
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain("limit 0,20");
    expect(queries[1]).toContain(`${link} in (100,101`);
  });

  it("deduplicates references and leaves unlinked orders empty", async () => {
    mockCRM(sql => sql.includes(" from order ") ? page([hciOrders[0], { id: 2, orderRelQuotationEntity: "100" }, { id: 3 }]) : page([{ id: 1, [link]: 100 }]));
    await expect(callMcpTool(hci, {})).resolves.toMatchObject({
      orders: [{ quoteLines: [{ id: 1 }] }, { quoteLines: [{ id: 1 }] }, { quoteLines: [], quotationId: null }],
    });
    expect(queries).toHaveLength(2);
  });

  it("bounds a skewed 50,000-line batch by the requested per-quote window", async () => {
    mockCRM((sql, offset, size) => {
      if (sql.includes(" from order ")) return page(hciOrders.slice(0, 2));
      if (sql.includes(`${link} = 101`)) return page([{ id: 50001, [link]: 101 }]);
      const rows = Array.from({ length: size }, (_, i) => ({ id: offset + i + 1, [link]: 100 }));
      return page(rows, sql.includes(" in (") ? 50_001 : 50_000);
    });
    await expect(callMcpTool(hci, {})).resolves.toMatchObject({ orders: [
      { meta: { quoteLines: { totalSize: 50_000, returned: 1_000, nextOffset: 1_000 } } },
      { meta: { quoteLines: { totalSize: 1, returned: 1, nextOffset: null } } },
    ] });
    expect(queries).toHaveLength(13);
  });

  it("falls back only on unsupported batches with at most three concurrent lookups", async () => {
    let current = 0;
    let peak = 0;
    mockCRM(async sql => {
      if (sql.includes(" from order ")) return page(hciOrders);
      if (sql.includes(" in (")) return { code: "400" };
      current++;
      peak = Math.max(current, peak);
      await new Promise(resolve => setImmediate(resolve));
      current--;
      return page([]);
    });
    await callMcpTool(hci, {});
    expect(queries).toHaveLength(22);
    expect(peak).toBe(3);
  });

  it("avoids retries on access denial or unrelated quote lines", async () => {
    for (const response of [{ code: 403 }, page([{ id: 1, [link]: 999 }])]) {
      mockCRM(sql => sql.includes(" from order ") ? page(hciOrders) : response);
      await expect(callMcpTool(hci, {})).rejects.toThrow();
    }
    expect(queries).toHaveLength(4);
  });
});
