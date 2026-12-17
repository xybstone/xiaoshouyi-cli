import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios, { type InternalAxiosRequestConfig } from "axios";
import { Command } from "commander";
import { resetApiClient } from "../../src/api/client.js";
import { registerAccountCommands } from "../../src/commands/account.js";
import { registerApprovalCommands } from "../../src/commands/approval.js";
import { registerCrudCommands } from "../../src/commands/crud.js";
import { registerOpportunityCommands } from "../../src/commands/opportunity.js";
import { registerVisitCommands } from "../../src/commands/visit.js";
import { installCliPolicy } from "../../src/middleware/cli-policy.js";

const auth = vi.hoisted(() => ({
  getToken: vi.fn(async () => "synthetic"), getApiBaseUrl: () => "https://example.invalid", getStatus: () => ({}),
}));
vi.mock("../../src/auth/manager.js", () => ({ getAuthManager: () => auth }));

const previousAdapter = axios.defaults.adapter;
const previousCode = process.exitCode;
const requests: InternalAxiosRequestConfig[] = [];
const responses: Array<{ data: unknown; status?: number }> = [];
let output: string[];

beforeEach(() => {
  vi.stubEnv("XSY_CRM_COOKIE", "c-user=42");
  vi.stubEnv("XSY_USER_ID", "");
  vi.stubEnv("XSY_NEOCRM_PROJECT", "");
  process.exitCode = undefined;
  output = [];
  auth.getToken.mockClear();
  vi.spyOn(console, "log").mockImplementation(line => { output.push(String(line)); });
  requests.length = responses.length = 0;
  resetApiClient();
  axios.defaults.adapter = async config => {
    requests.push(config);
    const next = responses.shift();
    if (!next) throw new Error("意外的 HTTP 请求");
    return { config, headers: {}, statusText: "mock", status: 200, ...next };
  };
});

afterEach(() => {
  axios.defaults.adapter = previousAdapter;
  resetApiClient();
  process.exitCode = previousCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function run(args: string[]) {
  const program = new Command().name("xsy").exitOverride().configureOutput({ writeErr: () => {} });
  installCliPolicy(program);
  for (const register of [registerAccountCommands, registerCrudCommands, registerOpportunityCommands,
    registerApprovalCommands, registerVisitCommands]) register(program);
  await program.parseAsync(args, { from: "user" });
  expect(output).toHaveLength(1);
  return output[0];
}

describe("普通命令从参数解析到发送边界", () => {
  const input = '{"name":"synthetic"}';
  it.each([
    { args: ["--dry-run", "create", "account", "--data", input], expected: { method: "POST", apiKey: "account", payload: { data: { name: "synthetic" } } } },
    { args: ["account", "--dry-run", "update", "1", "--data", input], expected: { method: "PATCH", apiKey: "account", id: "1" } },
    { args: ["delete", "account", "2", "--dry-run"], expected: { method: "DELETE", id: "2" } },
    { args: ["opportunity", "delete", "3", "--yes", "--dry-run"], expected: { method: "DELETE", apiKey: "opportunity", id: "3" } },
    { args: ["visit", "create", "--data", input, "--dry-run"], expected: { apiKey: "visitRecord" } },
    { args: ["approval", "approve", "4", "--dry-run"], expected: { id: "4", action: "approve" } },
    { args: ["--dry-run", "approval", "reject", "5", "--comment", "退回"], expected: { id: "5", action: "reject", comment: "退回" } },
  ])("预览不会发送业务请求或刷新身份 $args", async ({ args, expected }) => {
    expect(JSON.parse(await run(args))).toMatchObject({ code: 200, result: { dryRun: true, ...expected } });
    expect(auth.getToken).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it.each([
    ["account", "delete", "1"], ["delete", "account", "1"], ["create", "fieldJob", "--data", input],
    ["account", "list", "--page", "1oops"], ["opportunity", "list", "--size", "101"],
    ["account", "create", "--data", "null"], ["visit", "list", "1", "--object", "order"],
    ["--timeout", "0", "account", "list"], ["approval", "list", "--status", "1"], ["approval", "list", "--status", "2"],
  ])("非法参数或未确认的删除不会出站 %s %s", async (...args) => {
    await run(args);
    expect(process.exitCode).toBe(1);
    expect(requests).toHaveLength(0);
  });

  it.each([["--jq", ".", "account", "list"], ["--dry-run", "approval", "refresh-cookie"]])("拒绝无法兑现的选项 %s", async (...args) => {
    await expect(run(args)).rejects.toMatchObject({ exitCode: 1 });
    expect(requests).toHaveLength(0);
  });

  it.each([["--yes", "account", "delete", "4"], ["delete", "account", "4", "--yes"]])("删除确认在全局选项和尾部都生效 %s", async (...args) => {
    responses.push({ data: { code: 200, result: null } });
    await run(args);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "delete", url: expect.stringMatching(/account\/4$/), xsyReplay: "never", maxRedirects: 0 });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it.each([["create", "account", "--data", input], ["query", "select id from account"], ["approval", "get", "1"], ["approval", "approve", "1"]])("失败退出并保留上游业务拒绝 %s", async (...args) => {
    responses.push({ data: { code: 403, msg: "denied" } });
    expect(JSON.parse(await run(args))).toEqual({ code: 403, msg: "denied" });
    expect(process.exitCode).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it.each(["table", "json", "raw"])("普通查询在预览模式下仍可读，按字段裁剪 %s", async format => {
    responses.push({ data: { code: "200", data: { records: [{ id: 42, name: "hidden" }], extra: "hidden", count: 1, totalSize: 1 } } });
    const text = await run(["--dry-run", "--format", format, "--fields", "id", "account", "list", "--timeout", "2"]);
    expect(text).toContain("42");
    expect(text).not.toContain("hidden");
    expect(requests[0]).toMatchObject({ method: "get", timeout: 2000 });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it.each([
    { code: 200 }, { code: "200", data: {} }, { code: 200, result: { records: [null] } },
    { code: 200, result: { records: [{ id: 1 }], count: 2 } },
    { code: 200, result: { records: [{ id: 1 }], totalSize: 0 } },
  ])("查询成功码无法掩盖结果不完整 %#", async data => {
    responses.push({ data });
    expect(JSON.parse(await run(["account", "list"])).status).toBe("error");
    expect(process.exitCode).toBe(1);
    expect(requests).toHaveLength(1);
  });
});

describe("审批和跟进查询", () => {
  it("第 101 条审批记录也可找到，查到目标后只提交一次", async () => {
    const first = Array.from({ length: 100 }, (_, id) => ({ id: id + 1 }));
    responses.push({ data: { code: 200, data: { records: first, pageCount: 2 } } },
      { data: { code: 200, data: { records: [{ id: 101, objectApikey: "account", dataId: "9" }], pageCount: 2 } } },
      { data: { code: 200, data: { applied: true } } });
    expect(JSON.parse(await run(["approval", "approve", "101"]))).toMatchObject({ result: { applied: true } });
    expect(requests).toHaveLength(3);
    expect(JSON.parse(requests[1].data).data.pagenum).toBe(1);
    expect(requests[2].maxRedirects).toBe(0);
    expect(JSON.parse(requests[2].data).data).toMatchObject({ usertaskLogId: "101", action: "agree", dataId: "9" });
  });
  it("审批列表缺少总数时保留页数信号", async () => {
    responses.push({ data: { code: 200, data: { records: [{ id: 1 }], pageCount: 3 } } });
    expect(JSON.parse(await run(["approval", "list", "--size", "1"])).result).toMatchObject({
      totalSize: null, count: 1, hasMore: true, nextPage: 2,
    });
    expect(requests[0].headers["xsy-tenant-id"]).toBeUndefined();
  });
  it("审批分页重复时拒绝继续写入", async () => {
    responses.push(...Array(2).fill({ data: { code: 200, data: { records: [{ id: 1 }], hasMore: true } } }));
    expect(JSON.parse(await run(["approval", "reject", "99"])).code).toBe(409);
    expect(requests).toHaveLength(2);
    expect(process.exitCode).toBe(1);
  });
  it("跟进列表支持商机并保留未知总数和下一页信息", async () => {
    responses.push({ data: { status: 0, data: { dataMap: [[{ id: 1, name: "hidden" }]], hasMore: true } } });
    const response = JSON.parse(await run(["visit", "list", "42", "--object", "opportunity", "--fields", "id", "--page", "3"]));
    expect(requests[0].params).toMatchObject({ objectId: "3", itemId: "42", pageNo: "3" });
    expect(response.result).toMatchObject({ records: [{ id: "1" }], totalSize: null, hasMore: true, nextPage: 4 });
    expect(response.result.records[0]).not.toHaveProperty("name");
  });
  it.each([{ data: { status: 0, data: {} } }, { status: 302, data: "login" }, { data: { status: 0, data: { dataMap: [[]], hasMore: true } } }])("跟进响应异常时明确失败 $status", async response => {
    responses.push(response);
    await run(["account", "follows", "42"]);
    expect(process.exitCode).toBe(1);
    expect(requests).toHaveLength(1);
  });
});
