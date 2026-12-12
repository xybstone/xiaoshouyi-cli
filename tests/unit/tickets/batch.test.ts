import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionError } from "../../../src/api/errors.js";
import { registerTicketCommands } from "../../../src/commands/ticket.js";
import { TicketService } from "../../../src/services/ticket.service.js";
import { ContractRegistry } from "../../../src/tickets/contracts.js";
import { CrmTicketBackend } from "../../../src/tickets/backend.js";
import { callTicketTool, ticketToolDefinitions } from "../../../src/tickets/mcp.js";
import type { RecordData, TicketBackend, TicketMetadata } from "../../../src/tickets/types.js";

const scope = { apiBaseUrl: "https://api.example.test", crmBaseUrl: "https://crm.example.test", tenantId: "test" };
const identity = { ...scope, key: "first", identityVerified: true };
const meta: TicketMetadata = { apiKey: "fieldJob", flags: {}, fields: ["status", "fieldJobAccountId", "disabled"].map((apiKey) => ({
  apiKey, enabled: apiKey !== "disabled", label: apiKey, type: "text", required: false, options: [],
})) };
function page(...records: RecordData[]) { return { records, totalSize: records.length, count: records.length }; }
function setup(references: unknown[] = []) {
  const registry = new ContractRegistry({ version: 1, scope, references }, { allowSynthetic: true });
  const query = vi.fn<TicketBackend["query"]>();
  const context = vi.fn<TicketBackend["context"]>().mockResolvedValue(identity);
  const metadata = vi.fn<TicketBackend["metadata"]>().mockResolvedValue(meta);
  const backend = { context, metadata, query, get: vi.fn(), inspect: vi.fn(), submit: vi.fn(), verify: vi.fn() };
  return { service: new TicketService(backend, registry), query, context, metadata };
}
const customer = {
  kind: "customer", verification: "verified",
  evidence: { source: "synthetic", reference: "test", verifiedAt: "2026-12-13T00:00:00Z" },
  query: { apiKey: "customer", nameField: "label", filters: [{ field: "active", value: true }] },
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("批量工单读取", () => {
  it("100 张工单只读 1 次元数据、1 次主表、1 次客户，去重并精确投影", async () => {
    const { service, query, metadata } = setup();
    const ids = Array.from({ length: 100 }, (_, i) => String(i + 1));
    query.mockResolvedValueOnce(page(...ids.map((id, i) => ({ id, status: i, fieldJobAccountId: i % 2 ? 21 : { id: "22" }, private: "hidden" }))));
    query.mockResolvedValueOnce(page({ id: "21", accountName: "甲", email: "hidden" }, { id: "22", accountName: "乙" }));
    const result = await service.batchGet({ ids, fields: ["status"], includeContext: true });
    expect(metadata).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toMatch(/^select id,status,fieldJobAccountId from fieldJob where id in .* limit 0,100$/);
    expect(query.mock.calls[1][0]).toBe("select id,accountName from account where id in ('22','21') order by id asc limit 0,2");
    expect(result.records[0]).toEqual({ status: 0 });
    expect(result.contextById?.["100"].account).toEqual({ coverage: "verified", records: [{ id: "21", name: "甲" }] });
    expect(result.count).toBe(100);
    expect(JSON.stringify(result)).not.toContain("hidden");
  });
  it("保留大 ID、首次出现顺序和缺失 ID，未请求关联时不加载客户", async () => {
    const { service, query } = setup();
    const large = "9223372036854775807";
    query.mockResolvedValueOnce(page({ id: 2, status: 1 }, { id: large, status: 9 }));
    const result = await service.batchGet({ ids: [large, "1", "2", large] });
    expect(query).toHaveBeenCalledExactlyOnceWith(`select id,status from fieldJob where id in ('${large}','1','2') order by id asc limit 0,3`);
    expect(result).toEqual({ records: [{ id: large, status: 9 }, { id: "2", status: 1 }], count: 2, totalSize: 3, returnedIds: [large, "2"], unavailableIds: ["1"] });
  });
  it.each([[], ["0"], ["1' or 1=1"], ["1".repeat(41)], Array(101).fill("1")].map((ids) => ({ ids })))("超限、非法输入不发请求 %#", async ({ ids }) => {
    const { service, context } = setup();
    await expect(service.batchGet({ ids })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(context).not.toHaveBeenCalled();
  });
  it("缺少可读字段时不查询，不因响应多带引用而读取客户", async () => {
    const { service, query, metadata } = setup();
    await expect(service.batchGet({ ids: ["1"], fields: ["disabled"] })).rejects.toMatchObject({ code: "UNVERIFIED" });
    metadata.mockResolvedValueOnce({ ...meta, fields: [] });
    query.mockResolvedValueOnce(page({ id: "1", fieldJobAccountId: "22" }));
    const result = await service.batchGet({ ids: ["1"], includeContext: true });
    expect(query).toHaveBeenCalledExactlyOnceWith("select id from fieldJob where id in ('1') order by id asc limit 0,1");
    expect(result.contextById?.["1"].account.coverage).toBe("unverified");
  });
  it.each([page({ id: "3" }), page({ id: "1" }, { id: 1 }), page({ id: Number.MAX_SAFE_INTEGER + 1 }), { ...page({ id: "1" }), totalSize: 2 }])("拒绝错单、重复、不安全和短页 %#", async (response) => {
    const { service, query } = setup();
    query.mockResolvedValueOnce(response);
    await expect(service.batchGet({ ids: ["1", "2"] })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
  it("使用契约限定的查询条件，未关联和不可见的客户分别标注", async () => {
    const { service, query } = setup([customer]);
    query.mockResolvedValueOnce(page({ id: "1", fieldJobAccountId: "5" }, { id: "2", fieldJobAccountId: null }));
    query.mockResolvedValueOnce(page());
    const result = await service.batchGet({ ids: ["1", "2"], includeContext: true });
    expect(query.mock.calls[1][0]).toBe("select id,label from customer where active = 'true' and id in ('5') order by id asc limit 0,1");
    expect(result.contextById).toEqual({ "1": { account: { coverage: "unavailable" } }, "2": { account: { coverage: "not_linked" } } });
  });
  it("客户契约需要额外约束时不退回普通客户查询", async () => {
    const { service, query } = setup([{ ...customer, query: { ...customer.query, filters: [{ field: "pool", input: "poolId" }] } }]);
    query.mockResolvedValueOnce(page({ id: "1", fieldJobAccountId: "5" }));
    const result = await service.batchGet({ ids: ["1"], includeContext: true });
    expect(query).toHaveBeenCalledOnce();
    expect(result.contextById?.["1"].account.coverage).toBe("unverified");
  });
  it("不把主表权限错误当成空结果，客户权限被拒只影响关联覆盖", async () => {
    const { service, query } = setup();
    query.mockRejectedValueOnce(new PermissionError());
    await expect(service.batchGet({ ids: ["1"] })).rejects.toBeInstanceOf(PermissionError);
    query.mockResolvedValueOnce(page({ id: "1", fieldJobAccountId: "5" })).mockRejectedValueOnce(new PermissionError());
    const result = await service.batchGet({ ids: ["1"], includeContext: true });
    expect(result.contextById?.["1"].account).toEqual({ coverage: "unavailable" });
  });
  it("不绕过引用范围，身份变化或关联查询返回无关客户时不交付任何数据", async () => {
    const { service, query, context } = setup([customer]);
    const args = { ids: ["1"], includeContext: true };
    const parent = page({ id: "1", fieldJobAccountId: "5" });
    context.mockResolvedValueOnce({ ...identity, tenantId: "other" });
    query.mockResolvedValueOnce(parent);
    await expect(service.batchGet(args)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    expect(query).toHaveBeenCalledOnce();
    query.mockResolvedValueOnce(parent).mockResolvedValueOnce(page({ id: "7", label: "unrelated" }));
    await expect(service.batchGet(args)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    context.mockResolvedValueOnce(identity).mockResolvedValueOnce({ ...identity, key: "changed" });
    query.mockResolvedValueOnce(parent);
    await expect(service.batchGet(args)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    expect(query).toHaveBeenCalledTimes(4);
    context.mockResolvedValueOnce(identity).mockResolvedValueOnce(identity).mockResolvedValueOnce({ ...identity, key: "changed" });
    query.mockResolvedValueOnce(parent).mockResolvedValueOnce(page({ id: "5", label: "valid" }));
    await expect(service.batchGet(args)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
  });
  it("CLI 和 MCP 使用相同的字段选择、排序和可见性语义", async () => {
    vi.stubEnv("XSY_TICKET_CONTRACTS", "");
    vi.spyOn(CrmTicketBackend.prototype, "context").mockResolvedValue(identity);
    vi.spyOn(CrmTicketBackend.prototype, "metadata").mockResolvedValue(meta);
    vi.spyOn(CrmTicketBackend.prototype, "query").mockResolvedValue(page({ id: "1", status: 2 }));
    const root = new Command().option("--fields <fields>");
    registerTicketCommands(root);
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    await root.parseAsync(["ticket", "batch-get", "2, 1,2", "--fields", "status"], { from: "user" });
    const cli = JSON.parse(stdout.mock.calls[0][0]);
    const mcp = await callTicketTool("tickets_batch_get", { ids: ["2", "1", "2"], fields: ["status"] });
    expect(cli.result).toEqual(mcp);
    expect(mcp).toMatchObject({ returnedIds: ["1"], unavailableIds: ["2"], records: [{ status: 2 }] });
    expect(ticketToolDefinitions().find((x) => x.name === "tickets_batch_get")?.annotations.readOnlyHint).toBe(true);
  });
});
