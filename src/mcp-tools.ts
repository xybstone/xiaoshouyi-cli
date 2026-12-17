import { z } from "zod";
import { crmApiKey, getCrmFieldDictionary, getCrmObjectMetadata } from "./crm-knowledge.js";
import { monthlySummary } from "./sales/finance.js";
import { hciDetails, orderDetail, standardPricebook } from "./sales/service.js";
import { callTicketTool, ticketToolDefinitions } from "./tickets/mcp.js";

const orderNo = z.string().trim().min(1).max(200).regex(/^[^\\\x00-\x1f\x7f]+$/).describe("订单号");
const id = z.string().regex(/^[1-9]\d{0,39}$/);
const offset = z.int().nonnegative().default(0);
const limit = z.int().min(1).max(100);
const lines = {
  lineOffset: offset.describe("每组明细的起始偏移量，后续页使用该组的 nextOffset"),
  lineLimit: z.int().min(1).max(1000).default(1000).describe("每组最多返回的明细数，达到响应字节上限会提前分页"),
};
const order = z.strictObject({ orderNo, ...lines });

function salesTool<S extends z.ZodObject>(name: string, description: string, schema: S, run: (args: z.output<S>) => Promise<unknown>) {
  return {
    definition: {
      name, description,
      inputSchema: z.toJSONSchema(schema, { io: "input" }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    },
    call(args: unknown) {
      const result = schema.safeParse(args);
      if (!result.success) {
        const field = result.error.issues[0].path[0];
        throw new Error(field ? `销售工具参数 ${String(field)} 缺失或格式无效，请检查输入约束` : "销售工具参数不符合输入约束");
      }
      return run(result.data);
    },
  };
}

const sales = [
  salesTool("sales_order_detail", "按唯一订单号查询订单、关联报价单及分页明细。", order, orderDetail),
  salesTool("sales_hci_quote_details", "分页查询国内业务事业部金额非负的一体机订单及关联报价行。", z.strictObject({
    orderNo: orderNo.optional(), offset, limit: limit.default(20), ...lines,
  }), hciDetails),
  salesTool("sales_monthly_summary", "按北京时间签约月份汇总国内业务事业部金额非负的一体机订单金额、笔数和订单产品总数。默认最近 24 个自然月，含当前月。", z.strictObject({
    start: z.iso.date().optional().describe("起始日期，含当天"),
    end: z.iso.date().optional().describe("结束日期，含当天，默认本月末"),
  }), monthlySummary),
  salesTool("sales_standard_pricebook", "分页查询价格表的产品、规格型号、标准价、单位和生效状态。默认使用当前租户标准价格表。", z.strictObject({
    priceBookId: id.optional().describe("指定价格表 ID"), productId: id.optional().describe("按产品 ID 筛选"),
    offset, limit: limit.default(100),
  }), standardPricebook),
  salesTool("sales_order_bom", "按唯一订单号分页查询报价行、BOM、配置参数及价格。", order, orderDetail),
  salesTool("sales_order_reconciliation", "按唯一订单号核对主表金额、全部可见订单明细和报价行金额。明细分页只影响展示，金额按全量计算。", order,
    args => orderDetail(args, true)),
  salesTool("sales_crm_field_dictionary", "查询当前账号的 CRM 关键字段字典、对象关系和枚举。查技服工单创建映射时优先用 dictionaryOnly=true，具体配置以该账号的字典为准。", z.strictObject({
    dictionaryOnly: z.boolean().optional().describe("仅取关键字段字典，跳过完整关系、枚举和指南"),
  }), args => getCrmFieldDictionary(args.dictionaryOnly)),
  salesTool("sales_crm_object_metadata", "查询 CRM 对象字段元数据、类型、标签、关联对象和枚举值。", z.strictObject({
    apiKey: crmApiKey.describe("对象 API Key，例如 order、orderProduct、quoteLine 或 product"),
    fields: z.array(crmApiKey).min(1).max(50).optional().describe("只返回这些字段的定义，如 entityType、fieldJobPoolGroup、dimDepart"),
  }), args => getCrmObjectMetadata(args.apiKey, args.fields)),
];

export async function callMcpTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name.startsWith("tickets_")) return callTicketTool(name, args);
  const tool = sales.find(item => item.definition.name === name);
  if (!tool) throw new Error("未知工具");
  return tool.call(args);
}

export function mcpToolDefinitions() {
  return [...sales.map(tool => tool.definition), ...ticketToolDefinitions()];
}
