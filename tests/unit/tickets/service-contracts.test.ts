import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TicketService, operationSummary } from "../../../src/services/ticket.service.js";
import { ContractRegistry } from "../../../src/tickets/contracts.js";
import { FIELDJOB_CREATE } from "../../../src/tickets/fieldjob-create.js";
import { OperationStore } from "../../../src/tickets/operation-store.js";
import { ACTIONS, type TicketBackend, type RecordData, type Inspection } from "../../../src/tickets/types.js";

const scope = { apiBaseUrl: "https://api.test", crmBaseUrl: "https://crm.test", tenantId: "synthetic" };
const evidence = { source: "synthetic", verifiedAt: "2026-12-12T00:00:00Z", reference: "offline only" };
const request = { host: "api", path: "/test", method: "POST", successPath: "code", successValues: [200] };
function contract(action: string, entityTypes?: string[]) {
  return { action, verification: "verified", version: entityTypes?.join("-") ?? "default", entityTypes, evidence,
    fields: action === "assign" ? { responsibleId: { type: "string", required: true } } : {},
    request: { ...request, payload: { $ref: "input" } },
    probe: { request: { ...request, method: "GET" }, permissionPath: "permission", allowedPath: "allowed" },
    verify: { checks: [{ field: "id", expected: { $ref: "target.id" } }] } };
}
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(actions: unknown[] = [contract("assign", ["2"]), contract("assign", ["3"]), FIELDJOB_CREATE]) {
  const registry = new ContractRegistry({ version: 1, scope, actions, references: [
    { kind: "responsible", verification: "verified", evidence, query: { apiKey: "person", nameField: "displayName" },
      membership: { apiKey: "team", candidateField: "member", poolField: "pool", departmentField: "department" } },
    { kind: "department", verification: "verified", evidence, options: [{ id: "2", name: "部门" }] },
  ] }, { allowSynthetic: true });
  const record: RecordData = { id: "1", name: "ticket", fieldJobPoolGroup: { id: 4 }, dimDepart: 5, entityType: "3", privateData: "secret" };
  const decision: Inspection = { record, allowed: "allowed", permission: "allowed", identityVerified: true,
    fields: {}, required: [], defaults: {}, formVersion: "1" };
  const backend = {
    context: vi.fn(async () => ({ ...scope, key: "test", identityVerified: true })),
    get: vi.fn(async () => record),
    metadata: vi.fn(async () => ({ apiKey: "fieldJob" as const, fields: [
      { apiKey: "name", label: "标题", type: "string", required: true, options: [] },
    ], flags: {} })),
    inspect: vi.fn<TicketBackend["inspect"]>(async () => decision),
    query: vi.fn<TicketBackend["query"]>(async (sql) => ({ totalSize: 1, count: 1,
      records: sql.includes("from team") ? [{ id: "9", member: "2", pool: 4, department: 5 }] : [{ id: "2", displayName: "工程师" }] })),
    submit: vi.fn(async () => ({ output: {} })),
    verify: vi.fn(async () => ({ checks: [], status: "verified" as const })),
  } satisfies TicketBackend;
  const directory = mkdtempSync(path.join(os.tmpdir(), "ticket-contracts-"));
  dirs.push(directory);
  return { registry, record, decision, backend, service: new TicketService(backend, registry, new OperationStore(directory)) };
}
const assign = { action: "assign", id: "1", references: [
  { field: "responsibleId", reference: { kind: "responsible", name: "工程师", poolId: "4", departmentId: "5" } },
] };

describe("引用资格和多业务类型的执行绑定", () => {
  it("部门 ID 不能充当客户 ID，错误类型在任何引用查询前被拒绝", async () => {
    const { service, backend } = fixture();
    await expect(service.prepare({ action: "create", references: [
      { field: "fieldJobAccountId", reference: { kind: "department", id: "2" } },
    ] })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(backend.context).not.toHaveBeenCalled();
  });
  it.each([{ fieldJobPoolGroup: "3" }, { dimDepart: undefined }, { dimDepart: { id: "4" } }])("拒绝与父工单范围不符或不可证实的约束 %j", async (change) => {
    const { service, record } = fixture();
    Object.assign(record, change);
    await expect(service.prepare(assign)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
  it.each(["membership", "ambiguous", "contract", "unchanged"])("执行前复查资格、候选和契约 %s", async (change) => {
    vi.stubEnv("XSY_TICKET_WRITES", "1");
    const { service, registry, backend } = fixture();
    const prepared = await service.prepare(assign);
    if (prepared.status !== "ready") throw Error(prepared.code);
    const plan = prepared.plan;
    expect(plan).toMatchObject({ contractVersion: "3", input: { responsibleId: "2" },
      referenceBindings: [{ id: "2", field: "responsibleId", reference: { poolId: "4", departmentId: "5" } }] });
    if (change === "membership") {
      backend.query.mockResolvedValueOnce({ records: [{ id: "2", displayName: "工程师" }], totalSize: 1, count: 1 });
      backend.query.mockResolvedValueOnce({ records: [], totalSize: 0, count: 0 });
    }
    if (change === "ambiguous") backend.query.mockResolvedValueOnce({ records: [{ id: "2", displayName: "工程师" }], totalSize: 2, count: 1 });
    if (change === "contract") registry.config.references[0].query!.apiKey = "changed";
    const result = service.execute(plan.operationId, { fingerprint: plan.fingerprint, source: "cli", reference: "offline test" });
    if (change === "unchanged") {
      expect(operationSummary(await result)).toMatchObject({ state: "verified", businessOutcome: "verified", nextAction: "none" });
      expect(backend.submit).toHaveBeenCalledOnce();
      expect(backend.query).toHaveBeenCalledTimes(4);
    } else {
      await expect(result).rejects.toMatchObject({ code: "PLAN_STALE" });
      expect(backend.submit).not.toHaveBeenCalled();
    }
  });
  it("创建按输入类型路由，已有工单按父类型路由，未登记的类型不能默选", async () => {
    const { registry, backend } = fixture([contract("worklog", ["2"]), contract("worklog", ["3"]),
      ...["2", "3"].map((type) => ({ ...FIELDJOB_CREATE, version: type, entityTypes: [type] }))]);
    expect(registry.get("create").verification).toBe("unverified");
    expect((await registry.resolve("create", undefined, { entityType: "2" }, backend)).version).toBe("2");
    expect((await registry.resolve("create", undefined, { entityType: "8" }, backend)).verification).toBe("unverified");
    expect((await registry.resolve("worklog", "1", { entityType: "2" }, backend)).version).toBe("3");
    expect(backend.get).toHaveBeenCalledOnce();
  });
  it.each([[["2"], ["2", "3"]], [["2"], undefined], [undefined, ["2"]], [["2", "2"], ["3"]]])("禁止同动作重叠业务类型 %#", (a, b) => {
    expect(() => fixture([contract("close", a), contract("close", b)])).toThrow();
  });
});

describe("工单能力和列表结果的可信度", () => {
  it("独立探测有并发上限，失败不覆盖其他动作，返回顺序不变", async () => {
    const { service, backend, decision } = fixture([FIELDJOB_CREATE, ...["assign", "accept", "pause", "reply", "resume", "close"].map((a) => contract(a))]);
    vi.stubEnv("XSY_TICKET_WRITES", "1");
    let active = 0, peak = 0;
    backend.inspect.mockImplementation(async (c) => {
      peak = Math.max(++active, peak);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      if (c.action === "accept") throw Error("no access");
      return decision;
    });
    const { actions } = await service.capabilities({ id: "1" });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(actions.map((a) => a.action)).toEqual(ACTIONS);
    expect(actions.find((a) => a.action === "create")).toMatchObject({ canPrepare: true, executable: false, requiresServerAuthorization: true, readiness: "input_required" });
    expect(actions.find((a) => a.action === "assign")).toMatchObject({ requiredInput: ["responsibleId"], executable: false, canPrepare: true });
    expect(actions.find((a) => a.action === "accept")).toMatchObject({ canPrepare: false, reason: "CAPABILITY_UNAVAILABLE" });
    expect(actions.find((a) => a.action === "resume")).toMatchObject({ executable: true, readiness: "confirmation_required" });
  });
  it("仅在内部保留校验用 ID，短页不能报告完整", async () => {
    const { service, backend, record } = fixture();
    backend.query.mockResolvedValue({ records: [record], totalSize: 3, count: 1 });
    expect(await service.search({ fields: ["name"] })).toMatchObject({ pageComplete: false, incompleteReason: "SHORT_PAGE", totalSize: 3 });
    expect(backend.query.mock.calls[0][0]).toContain("select id,name from fieldJob");
    expect(await service.get("1", ["name"])).toEqual({ name: "ticket" });
  });
  it.each([["2", "2"], ["2", "10"], [undefined], [Number.MAX_SAFE_INTEGER + 1]])("拒绝重复、逆序或不可用 ID %#", async (...ids) => {
    const { service, backend } = fixture();
    backend.query.mockResolvedValue({ records: ids.map((id) => ({ id })), totalSize: ids.length, count: ids.length });
    await expect(service.search({ fields: ["name"] })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});
