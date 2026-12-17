import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCrmCommands } from "../../src/commands/crm.js";
import {
  CRM_KNOWLEDGE_FILES as files, getCrmFieldDictionary, getCrmObjectMetadata, knowledgeLocation,
} from "../../src/crm-knowledge.js";

const describeObject = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/object.service.js", () => ({ describeObject }));
const initialExitCode = process.exitCode;
let root: string;
const payload = (apiKey: string, label = apiKey) => ({
  apiKey, label,
  fields: [{ apiKey: "status", selectitem: [{ label: "打开", value: "open" }] }],
});

async function run(...args: string[]) {
  const program = new Command().option("--dry-run");
  registerCrmCommands(program);
  await program.parseAsync(["crm", ...args], { from: "user" });
  return JSON.parse(vi.mocked(console.log).mock.lastCall![0]);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "xsy-crm-sync-"));
  vi.stubEnv("XSY_ACCESS_TOKEN", "synthetic-token");
  vi.stubEnv("XSY_NEOCRM_PROJECT", "");
  vi.stubEnv("XSY_CRM_KNOWLEDGE_DIR", root);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  describeObject.mockReset().mockImplementation(async apiKey => ({ code: 200, data: payload(apiKey) }));
});
afterEach(async () => {
  process.exitCode = initialExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe("按账号隔离的 CRM 字段资料", () => {
  it("工单同步保留销售资料，MCP 可只取当前账号字典或指定字段", async () => {
    const { callMcpTool } = await import("../../src/mcp-tools.js");
    const { dir } = await run("sync", "--only", "order");
    describeObject.mockResolvedValueOnce({ code: 200, data: {
      apiKey: "fieldJob", fields: [{ apiKey: "priority" }, { propertyname: "entityType" }],
    } });
    const result = await run("sync", "--tickets");
    expect(result.status).toBe("ok");
    expect((await knowledgeLocation()).snapshot?.objects).toEqual(expect.arrayContaining([
      "order", "account", "fieldJob", "fieldJobSea", "fieldJobSeaItem", "department", "user",
    ]));
    const select = (fields: string[]) => callMcpTool("sales_crm_object_metadata", { apiKey: "fieldJob", fields });
    expect(await select(["entityType"])).toEqual({ apiKey: "fieldJob", fields: [{ propertyname: "entityType" }] });
    await expect(select(["priority", "unknown"])).rejects.toThrow(/unknown/);
    await expect(select([])).rejects.toThrow(/参数/);
    const compact = () => callMcpTool("sales_crm_field_dictionary", { dictionaryOnly: true });
    await expect(compact()).rejects.toThrow(/尚未配置/);
    const dictionary = { fieldJob: { technicalSupport: { autoApply: false } } };
    await fs.writeFile(path.join(dir, files.dictionary), JSON.stringify(dictionary));
    expect(await compact()).toEqual({ dictionary });
    vi.stubEnv("XSY_ACCESS_TOKEN", "second-account");
    await expect(compact()).rejects.toThrow(/尚未配置/);
  });

  it("指定强制刷新保留未选对象，在新版本发布后更新进程内缓存", async () => {
    await run("sync", "--only", "quote,fieldJob,order");
    expect(await getCrmObjectMetadata("fieldJob")).toEqual(payload("fieldJob"));
    describeObject.mockResolvedValueOnce({ code: "200", result: payload("fieldJob", "变更") });
    const result = await run("sync", "--force", "--only", "fieldJob");
    expect(result).toMatchObject({ status: "ok", exported: ["fieldJob"] });
    expect(await getCrmObjectMetadata("fieldJob")).toEqual(payload("fieldJob", "变更"));
    expect(await getCrmObjectMetadata("order")).toEqual(payload("order"));
    expect(await getCrmObjectMetadata("quote")).toEqual(payload("quote"));
    const status = await run("status");
    expect(status.snapshot.objects).toEqual(["quote", "fieldJob", "order"]);
    expect(status.files.filter((f: { exists: boolean }) => f.exists)).toHaveLength(2);
  });

  it.each([{ code: 403, msg: "forbidden" }, { code: 200, data: payload("wrong") },
    { code: "200", data: { apiKey: "order", fields: [] } }, { code: 200, data: { apiKey: "order", fields: [{}] } },
    new Error("timeout")])("任意对象失败都不发布部分结果 %o", async failure => {
    const initial = await run("sync", "--only", "quote,order");
    describeObject.mockResolvedValueOnce({ code: 200, data: payload("quote", "partial") });
    if (failure instanceof Error) describeObject.mockRejectedValueOnce(failure);
    else describeObject.mockResolvedValueOnce(failure);
    const result = await run("sync", "--force", "--only", "quote,order");
    expect(result).toMatchObject({ status: "failed", failed: [{ apiKey: "order" }], exported: [] });
    expect(process.exitCode).toBe(1);
    expect((await knowledgeLocation()).snapshot?.version).toBe(initial.version);
    expect(await getCrmObjectMetadata("quote")).toEqual(payload("quote"));
    expect(await getCrmObjectMetadata("order")).toEqual(payload("order"));
  });

  it("缺枚举从字段重建，缺字段从清单重新获取全部已发布对象", async () => {
    await run("sync", "--only", "order,quote");
    describeObject.mockClear();
    await fs.unlink(path.join((await knowledgeLocation()).versionDir!, files.relations));
    expect(await run("sync", "--only", "quote")).toMatchObject({ repaired: true, skipped: ["quote"] });
    expect(describeObject).not.toHaveBeenCalled();
    expect(await getCrmFieldDictionary()).toMatchObject({ relations: [{ apiKey: "order" }, { apiKey: "quote" }] });
    await fs.unlink(path.join((await knowledgeLocation()).versionDir!, files.metadata));
    expect(await run("sync", "--only", "quote")).toMatchObject({ exported: ["quote", "order"] });
    expect(describeObject).toHaveBeenCalledTimes(2);
  });

  it("字段资料损坏时用清单重建全部对象，不丢失未选对象", async () => {
    await run("sync", "--only", "order,quote");
    await fs.writeFile(path.join((await knowledgeLocation()).versionDir!, files.metadata), "{truncated");
    await expect(getCrmObjectMetadata("order")).rejects.toThrow(/损坏/);
    expect(await run("sync", "--only", "order")).toMatchObject({ repaired: true, exported: ["order", "quote"] });
    expect(await getCrmObjectMetadata("quote")).toEqual(payload("quote"));
  });

  it("两个同时启动的同步任务保留彼此新加入的对象", async () => {
    await Promise.all([run("sync", "--only", "order"), run("sync", "--only", "fieldJob")]);
    expect(await getCrmObjectMetadata("fieldJob")).toEqual(payload("fieldJob"));
    expect(await getCrmObjectMetadata("order")).toEqual(payload("order"));
  });

  it("账号切换时不能读取另一份字段和字典，重新登录原账号可继续使用", async () => {
    const { dir } = await run("sync", "--only", "quote");
    await fs.writeFile(path.join(dir, files.dictionary), JSON.stringify({ label: "private" }));
    await getCrmObjectMetadata("quote");
    vi.stubEnv("XSY_ACCESS_TOKEN", "synthetic-other");
    await expect(getCrmObjectMetadata("quote")).rejects.toThrow(/资料缺失/);
    await expect(getCrmFieldDictionary()).rejects.toThrow(/资料缺失/);
    const second = await run("sync", "--only", "order");
    expect(second.dir).not.toBe(dir);
    vi.stubEnv("XSY_ACCESS_TOKEN", "synthetic-token");
    expect(await getCrmFieldDictionary()).toMatchObject({ dictionary: { label: "private" } });
  });

  it("同步期间切换账号不会将错位数据写入任何账户", async () => {
    describeObject.mockImplementationOnce(async () => {
      vi.stubEnv("XSY_ACCESS_TOKEN", "synthetic-new");
      return { code: 200, data: payload("order") };
    });
    expect(await run("sync", "--only", "order")).toMatchObject({ status: "error" });
    expect((await knowledgeLocation()).snapshot).toBeUndefined();
    vi.stubEnv("XSY_ACCESS_TOKEN", "synthetic-token");
    expect((await knowledgeLocation()).snapshot).toBeUndefined();
  });

  it("旧字典和元数据必须显式迁移且只能绑定一个账号", async () => {
    await fs.writeFile(path.join(root, files.metadata), JSON.stringify([{ apiKey: "order", response: payload("order") }]));
    await fs.writeFile(path.join(root, files.dictionary), JSON.stringify({ label: "legacy" }));
    await expect(getCrmFieldDictionary()).rejects.toThrow(/migrate-legacy/);
    expect(await run("sync", "--migrate-legacy")).toMatchObject({ status: "ok", exported: ["order"] });
    expect(describeObject).not.toHaveBeenCalled();
    expect(await getCrmFieldDictionary()).toMatchObject({ dictionary: { label: "legacy" } });
    vi.stubEnv("XSY_ACCESS_TOKEN", "other");
    expect(await run("sync", "--migrate-legacy")).toMatchObject({ status: "error", message: expect.stringContaining("已绑定") });
    await expect(getCrmFieldDictionary()).rejects.toThrow(/资料缺失/);
  });

  it("预演和错误参数不查询对象也不写缓存", async () => {
    expect(await run("sync", "--dry-run", "--only", "order")).toMatchObject({ status: "preview", targets: ["order"] });
    expect(await run("sync", "--only", "order,../other")).toMatchObject({ status: "error" });
    expect(describeObject).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual([]);
  });
});
