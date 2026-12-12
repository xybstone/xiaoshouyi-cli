import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileStorage } from "../../../src/auth/storage.js";
import { AuthManager } from "../../../src/auth/manager.js";
import { tryFileLock } from "../../../src/auth/lock.js";
import type { AuthState } from "../../../src/types/index.js";

const expired: AuthState = {
  accessToken: "old", refreshToken: "renew", expiresAt: 0,
  apiBaseUrl: "https://crm.example.test", tenantId: "tenant", clientId: "client",
  clientSecret: "synthetic-secret", username: "user", password: "synthetic-password",
};
const grant = { access_token: "fresh", expires_in: 3600, refresh_token: "next" };
let directory: string;
let file: string;
let storage: FileStorage;

beforeEach(() => {
  vi.stubEnv("XSY_NEOCRM_PROJECT", "");
  vi.stubEnv("XSY_ACCESS_TOKEN", "");
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "xsy-auth-test-"));
  file = path.join(directory, "auth.json");
  storage = new FileStorage(file);
  storage.write(expired);
  vi.spyOn(axios, "get").mockResolvedValue({ data: grant });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("普通本地认证的代际与原子写入", () => {
  it("两个管理器共享同一凭据，12 个并发请求和迟到的 401 只刷新一次", async () => {
    const managers = [new AuthManager(storage), new AuthManager(new FileStorage(file))];
    const write = vi.spyOn(FileStorage.prototype, "write");
    const tokens = await Promise.all(Array.from({ length: 12 }, (_, index) => managers[index % 2]!.getToken()));
    await Promise.all(managers.map(manager => manager.refresh("old")));
    expect(new Set(tokens)).toEqual(new Set(["fresh"]));
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(storage.read()).toMatchObject({ accessToken: "fresh", refreshToken: "next" });
    expect(fs.readdirSync(directory).sort()).toEqual(["auth.json", "auth.json.lock"]);
    expect(fs.readdirSync(storage.lockDirectory)).toEqual([]);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("续期期间其他登录替换了账号时拒绝覆盖或使用其令牌", async () => {
    const manager = new AuthManager(storage);
    const changed = { ...expired, username: "new-user", accessToken: "other" };
    vi.mocked(axios.get).mockImplementationOnce(async () => {
      expect(() => new AuthManager(storage).logout()).toThrow(/正在更新/);
      storage.write(changed);
      return { data: grant };
    });
    await expect(manager.getToken()).rejects.toThrow(/发生变化/);
    await expect(manager.getToken()).rejects.toThrow(/账号已变化/);
    expect(storage.read()).toEqual(changed);
    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  it("跨进程竞争时不抢活锁，进程意外退出后自动清理其声明", () => {
    const release = tryFileLock(storage.lockDirectory)!;
    const child = spawnSync(process.execPath, ["-e", `
      const fs = require('node:fs');
      const path = require('node:path');
      const directory = process.argv[1];
      const other = fs.readdirSync(directory)[0];
      process.kill(Number(other.split('-')[0]), 0);
      fs.writeFileSync(path.join(directory, process.pid + '-a0.claim'), '');
    `, storage.lockDirectory]);
    expect(child.status).toBe(0);
    expect(tryFileLock(storage.lockDirectory)).toBeUndefined();
    release();
    const afterCrash = tryFileLock(storage.lockDirectory);
    expect(afterCrash).toBeDefined();
    afterCrash!();
    expect(fs.readdirSync(storage.lockDirectory)).toEqual([]);
  });

  it("同一访问令牌延长有效期时，其他管理器也能识别刚完成的刷新", async () => {
    const first = new AuthManager(storage);
    const second = new AuthManager(new FileStorage(file));
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { ...grant, access_token: expired.accessToken } });
    await first.getToken();
    expect(await second.getToken()).toBe(expired.accessToken);
    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  it("网络错误不触发密码回退，不清空凭据，不泄露原始异常，且下次可重试", async () => {
    const manager = new AuthManager(storage);
    vi.mocked(axios.get).mockRejectedValueOnce(new Error("synthetic-secret"));
    await expect(manager.getToken()).rejects.toThrow(/续期失败/);
    expect(storage.read()).toEqual(expired);
    expect(axios.get).toHaveBeenCalledTimes(1);
    await expect(manager.getToken()).resolves.toBe("fresh");
  });

  it("刷新令牌被明确拒绝时仅回退一次本地密码", async () => {
    const manager = new AuthManager(storage);
    vi.mocked(axios.get).mockRejectedValueOnce({ response: { status: 400 } });
    await expect(manager.getToken()).resolves.toBe("fresh");
    const methods = vi.mocked(axios.get).mock.calls.map(([, config]) => config?.params.get("grant_type"));
    expect(methods).toEqual(["refresh_token", "password"]);
  });

  it.each([{ tenant_id: "other" }, { api_base_url: "https://other.example.test" },
    { api_base_url: "https://user:pass@crm.example.test" }, { expires_in: 0 }, { access_token: "" }])(
    "拒绝不匹配或无效的会话 %o", async changes => {
      vi.mocked(axios.get).mockResolvedValueOnce({ data: { ...grant, ...changes } });
      await expect(new AuthManager(storage).getToken()).rejects.toMatchObject({ name: "AuthError" });
      expect(storage.read()).toEqual(expired);
    },
  );

  it("静态环境令牌失效后不读写其他账号的本地凭据", async () => {
    vi.stubEnv("XSY_ACCESS_TOKEN", "static");
    const read = vi.spyOn(storage, "read");
    const manager = new AuthManager(storage);
    await expect(manager.getToken()).resolves.toBe("static");
    await expect(manager.refresh("static")).rejects.toThrow(/不能自动刷新/);
    expect(read).not.toHaveBeenCalled();
    expect(axios.get).not.toHaveBeenCalled();
  });
});
