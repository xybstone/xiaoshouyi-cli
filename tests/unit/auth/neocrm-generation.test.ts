import { chmodSync, lstatSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NeoCrmSessionProvider, type NeoCrmContext } from "../../../src/auth/neocrm-provider.js";
import { AuthError } from "../../../src/api/errors.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  let now = 1_000;
  const directory = mkdtempSync(path.join(os.tmpdir(), "xsy-session-test-"));
  roots.push(directory);
  const file = path.join(directory, "synthetic");
  const value = {
    accessToken: "first",
    refreshToken: "not-for-cache",
    baseUrl: "https://synthetic.invalid",
    tenantId: "1",
    userId: "2",
    clientId: "3",
    status: "ACTIVE",
    expiresAt: 120_000,
  };
  const publish = (changes: Partial<typeof value>) => {
    Object.assign(value, changes);
    writeFileSync(`${file}.tmp`, "synthetic", { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  publish({});
  const inspect = vi.fn(async () => {
    if (lstatSync(directory).mode & 0o077) throw { code: "CREDENTIAL_PERMISSIONS" };
    return { exists: !!lstatSync(file, { throwIfNoEntry: false }), private: true };
  });
  const getConnection = vi.fn(async () => ({ ...value }));
  const getAccessToken = vi.fn(async () => {
    publish({ accessToken: "renewed", expiresAt: now + 120_000 });
    return value.accessToken;
  });
  const refreshAfter401 = vi.fn(async () => publish({ accessToken: "rotated" }));
  const request = vi.fn(async () => ({ id: value.userId, tenantId: value.tenantId }));
  const context: NeoCrmContext = {
    auth: {
      store: { inspect, file },
      getConnection,
      getAccessToken,
      refreshAfter401,
      usable: (connection) => Number(connection.expiresAt) > now + 30_000 && connection.status !== "REVOKED",
    },
    transport: { request },
  };
  const create = vi.fn(async () => context);
  const provider = new NeoCrmSessionProvider(create, () => now);
  return {
    directory,
    file,
    publish,
    inspect,
    getConnection,
    getAccessToken,
    refreshAfter401,
    request,
    create,
    provider,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("NeoCRM 会话的短时复用", () => {
  it("22 次串行读取只解密一次，每次都检查私有路径，过期时重新读取并按身份时限复核", async () => {
    const s = fixture();
    for (let i = 0; i < 22; i++) await s.provider.session();
    expect(s.getConnection).toHaveBeenCalledTimes(1);
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.inspect.mock.calls.length).toBeGreaterThanOrEqual(22);
    expect(s.getAccessToken).not.toHaveBeenCalled();
    expect(JSON.stringify(await s.provider.session())).not.toContain("not-for-cache");
    s.advance(30_001);
    await s.provider.session();
    expect(s.getConnection).toHaveBeenCalledTimes(2);
    expect(s.request).toHaveBeenCalledTimes(1);
    s.advance(30_001);
    await s.provider.session();
    expect(s.request).toHaveBeenCalledTimes(2);
  });

  it("活跃会话提前核验一次，后续仍检查凭据私有性与身份", async () => {
    const s = fixture();
    await s.provider.session();
    s.advance(26_000);
    await s.provider.preverify();
    s.advance(23_000);
    await s.provider.session();
    expect(s.getConnection).toHaveBeenCalledTimes(2);
    expect(s.request).toHaveBeenCalledTimes(1);
    s.advance(2000);
    await Promise.all([s.provider.preverify(), s.provider.preverify(), s.provider.session()]);
    s.advance(15_000);
    await s.provider.session();
    expect(s.request).toHaveBeenCalledTimes(2);
    expect(s.getConnection).toHaveBeenCalledTimes(3);
    s.publish({ userId: "different" });
    await expect(s.provider.session()).rejects.toMatchObject({ code: "AUTH_SCOPE_CHANGED" });
    expect(s.provider.scope()).toBeUndefined();
  });

  it("后台认证不会自行延长 MCP 活跃时限，空闲后的首次请求必须复核", async () => {
    const s = fixture();
    s.publish({ expiresAt: 600_000 });
    await s.provider.session();
    for (let i = 0; i < 4; i++) {
      s.advance(50_000);
      await s.provider.preverify(120_000);
    }
    expect(s.request).toHaveBeenCalledTimes(3);
    expect(s.getConnection).toHaveBeenCalledTimes(3);
    await s.provider.session();
    expect(s.request).toHaveBeenCalledTimes(4);
    s.advance(50_000);
    await s.provider.preverify(120_000);
    expect(s.request).toHaveBeenCalledTimes(5);
  });

  it("定时预核验不续期已过期的授权，不在失败后继续提供上次身份", async () => {
    const s = fixture();
    await s.provider.session();
    s.advance(95_000);
    await expect(s.provider.preverify()).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(s.provider.scope()).toBeUndefined();
    expect(s.getAccessToken).not.toHaveBeenCalled();
    expect(s.request).toHaveBeenCalledTimes(1);
  });

  it("文件原子替换后立即复核，身份切换会清掉可用状态", async () => {
    const s = fixture();
    await s.provider.session();
    s.publish({ accessToken: "other" });
    expect((await s.provider.session()).accessToken).toBe("other");
    expect(s.request).toHaveBeenCalledTimes(2);
    s.publish({ userId: "4" });
    await expect(s.provider.session()).rejects.toMatchObject({ code: "AUTH_SCOPE_CHANGED" });
    expect(s.provider.scope()).toBeUndefined();
    expect(s.request).toHaveBeenCalledTimes(2);
  });

  it("核验途中发生换代，旧身份结果不能绑定到新凭据", async () => {
    const s = fixture();
    s.request.mockImplementationOnce(async () => {
      s.publish({ accessToken: "new" });
      return { id: "2", tenantId: "1" };
    });
    expect((await s.provider.session()).accessToken).toBe("new");
    expect(s.request).toHaveBeenCalledTimes(2);
  });

  it("短时缓存也遵循原库过期裕量，续期和并发 401 始终由原库执行", async () => {
    const s = fixture();
    s.publish({ expiresAt: 35_000 });
    await s.provider.session();
    s.advance(5_000);
    expect((await s.provider.session()).accessToken).toBe("renewed");
    expect(s.getAccessToken).toHaveBeenCalledTimes(1);
    await Promise.all(Array.from({ length: 8 }, () => s.provider.refreshAfter401("renewed")));
    expect(s.refreshAfter401).toHaveBeenCalledTimes(1);
    expect(s.refreshAfter401).toHaveBeenCalledWith("renewed");
    expect((await s.provider.session()).accessToken).toBe("rotated");
    expect(s.request).toHaveBeenCalledTimes(3);
  });

  it("私有目录或文件权限变化、删除时立即停止复用", async () => {
    const s = fixture();
    await s.provider.session();
    chmodSync(s.directory, 0o755);
    await expect(s.provider.session()).rejects.toMatchObject({ code: "CREDENTIAL_PERMISSIONS" });
    chmodSync(s.directory, 0o700);
    await s.provider.session();
    expect(s.request).toHaveBeenCalledTimes(2);
    chmodSync(s.file, 0o644);
    await expect(s.provider.session()).rejects.toMatchObject({ code: "CREDENTIAL_PERMISSIONS" });
    chmodSync(s.file, 0o600);
    await s.provider.session();
    unlinkSync(s.file);
    await expect(s.provider.session()).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(s.provider.scope()).toBeUndefined();
  });

  it("初始化失败后重建一次，多个调用共享重试，同一上下文遇到权限拒绝不重建", async () => {
    const s = fixture();
    s.create.mockRejectedValueOnce(new Error("internal"));
    await expect(s.provider.session()).rejects.toMatchObject({ code: "AUTH_UNAVAILABLE" });
    await Promise.all(Array.from({ length: 10 }, () => s.provider.session()));
    expect(s.create).toHaveBeenCalledTimes(2);
    s.advance(61_000);
    s.request.mockRejectedValueOnce({ code: "FORBIDDEN" });
    await expect(s.provider.session()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await s.provider.session();
    expect(s.create).toHaveBeenCalledTimes(2);
  });

  it("显式本地身份读取不触发刷新或在线验证，不产生可用会话，拒绝吊销的凭据", async () => {
    const s = fixture();
    s.publish({ expiresAt: 0 });
    expect(await s.provider.localIdentity()).toEqual({
      source: "neocrm",
      tenantId: "1",
      subjectId: "2",
      apiBaseUrl: "https://synthetic.invalid",
      crmBaseUrl: "https://crm.xiaoshouyi.com",
    });
    expect(s.provider.scope()).toBeUndefined();
    s.publish({ status: "REVOKED" });
    await expect(s.provider.localIdentity()).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(s.request).not.toHaveBeenCalled();
    expect(s.refreshAfter401).not.toHaveBeenCalled();
    expect(s.getAccessToken).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: "AUTH_REQUIRED" }, "AUTH_REQUIRED"],
    [{ code: "FORBIDDEN" }, "FORBIDDEN"],
    [{ code: "NETWORK_ERROR" }, "NETWORK_ERROR"],
    [{ code: "ETIMEDOUT" }, "REQUEST_TIMEOUT"],
    [{ response: { status: 403 } }, "FORBIDDEN"],
    [{ code: "secret-value" }, "AUTH_UNAVAILABLE"],
  ] as const)("将源库错误映射为安全错误码 %o", async (source, expected) => {
    const s = fixture();
    s.request.mockRejectedValueOnce(Object.assign(new Error("secret-url"), source));
    const error = await s.provider.session().catch((error) => error);
    expect(error).toBeInstanceOf(AuthError);
    expect(error.code).toBe(expected);
    expect(error.message + JSON.stringify(error)).not.toContain("secret");
    expect(s.provider.scope()).toBeUndefined();
  });
});
