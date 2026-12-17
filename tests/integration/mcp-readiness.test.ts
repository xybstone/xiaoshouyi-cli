import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { InternalAxiosRequestConfig } from "axios";
import { getApiClient, resetApiClient } from "../../src/api/client.js";
import { AuthError } from "../../src/api/errors.js";
import { QUERY_PATH } from "../../src/config.js";
import { createMcpHttpServer, type McpHttpOptions } from "../../src/mcp-http.js";
import { createReadinessProbe } from "../../src/mcp-readiness.js";

const mocks = vi.hoisted(() => ({ session: vi.fn(), getToken: vi.fn(), refresh: vi.fn() }));
vi.mock("../../src/auth/manager.js", () => ({
  getAuthManager: () => ({
    getRequestSession: mocks.session,
    getToken: mocks.getToken,
    refresh: mocks.refresh,
    getApiBaseUrl: () => "https://synthetic.invalid",
  }),
}));

const token = "synthetic-service-token-for-http-ready-only";
const headers = { Authorization: `Bearer ${token}` };
const credential = "synthetic-upstream-token";
const session = { token: credential, identity: { identityVerified: true, subjectId: "synthetic-subject" } };
const record = { id: "91079245", ignored: "private-data" };
const success = { code: "200", result: { count: 1, totalSize: 11, records: [record] } };
const response = (config: InternalAxiosRequestConfig, data: unknown, status = 200) => ({
  status,
  statusText: "synthetic",
  config,
  headers: {},
  data,
});
const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, success));
const servers: Server[] = [];
async function start(options: Partial<McpHttpOptions> = { token }) {
  const server = createMcpHttpServer({ host: "127.0.0.1", port: 0, ...options });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback unavailable");
  return `http://127.0.0.1:${address.port}`;
}
beforeEach(() => {
  vi.stubEnv("XSY_NEOCRM_PROJECT", "");
  vi.stubEnv("XSY_ACCESS_TOKEN", "");
  vi.stubEnv("XSY_API_BASE_URL", "");
  vi.stubEnv("XSY_MCP_AUDIT", "");
  mocks.session.mockReset().mockResolvedValue(session);
  mocks.getToken.mockReset().mockResolvedValue(credential);
  mocks.refresh.mockReset();
  resetApiClient();
  getApiClient().defaults.adapter = adapter.mockReset();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetApiClient();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

describe("MCP process and CRM health are independent", () => {
  it("never contacts the auth provider or CRM on liveness or unapproved probes", async () => {
    const url = await start({
      clients: [
        { name: "reader", tools: ["metrics", "tickets_search"], token },
        { name: "monitor", tools: ["ready"], token: "m".repeat(32) },
      ],
    });
    expect((await fetch(url + "/health", { headers })).status).toBe(200);
    expect((await fetch(url + "/ready")).status).toBe(401);
    expect((await fetch(url + "/ready", { headers })).status).toBe(403);
    const monitor = { Authorization: `Bearer ${"m".repeat(32)}` };
    expect((await fetch(url + "/ready", { method: "POST", headers: monitor })).status).toBe(405);
    expect((await fetch(url + "/ready?q=other", { headers: monitor })).status).toBe(404);
    expect(
      (await fetch(url + "/ready", { headers: { ...monitor, Origin: "https://untrusted.invalid" } })).status,
    ).toBe(403);
    expect((await fetch((await start({})) + "/ready")).status).toBe(403);
    expect(mocks.session).not.toHaveBeenCalled();
    expect(adapter).not.toHaveBeenCalled();
    const result = await fetch(url + "/ready", { headers: monitor });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toMatchObject({
      status: "ready",
      cached: false,
      checks: { authentication: "verified", read: "ok" },
    });
    expect(adapter).toHaveBeenCalledTimes(1);
  });
  it("allows one bounded read and returns no auth data or CRM values, including on cached results", async () => {
    const url = await start();
    const results = await Promise.all(Array.from({ length: 6 }, () => fetch(url + "/ready", { headers })));
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(await result.text()).not.toMatch(/synthetic-|private-data|91079245/);
    }
    const cached = await fetch(url + "/ready", { headers });
    expect(await cached.json()).toMatchObject({ cached: true, checkedAt: expect.any(String) });
    expect(mocks.session).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0][0]).toMatchObject({
      method: "get",
      url: QUERY_PATH,
      params: { q: "select id from fieldJob limit 0,1" },
      timeout: 5000,
      maxContentLength: 65536,
      maxRedirects: 0,
      xsyReplay: "read",
    });
  });
  it.each([
    [new AuthError("private-data", "AUTH_SCOPE_CHANGED"), "AUTH_SCOPE_CHANGED"],
    [{ response: { status: 403 }, message: "private-data" }, "FORBIDDEN"],
    [{ code: "ETIMEDOUT", message: "private-data" }, "REQUEST_TIMEOUT"],
    [{ code: "ECONNREFUSED", message: "private-data" }, "NETWORK_ERROR"],
    [{ code: "private-data", message: "private-data" }, "AUTH_UNAVAILABLE"],
  ] as const)("does not attempt a read when authentication fails (%s)", async (error, code) => {
    mocks.session.mockRejectedValueOnce(error);
    const url = await start();
    const failed = await fetch(url + "/ready", { headers });
    expect(failed.status).toBe(503);
    const data = await failed.json();
    expect(data).toMatchObject({ code, checks: { authentication: "failed", read: "skipped" } });
    expect(JSON.stringify(data)).not.toContain("private-data");
    expect((await fetch(url + "/health", { headers })).status).toBe(200);
    expect(adapter).not.toHaveBeenCalled();
  });
  it.each([
    [200, { code: "403", message: "private-data" }, "FORBIDDEN"],
    [403, success, "FORBIDDEN"],
    [302, "private-data", "INVALID_RESPONSE"],
    [200, "private-data", "INVALID_RESPONSE"],
    [200, { code: 200, result: { totalSize: 5, records: [] } }, "INVALID_RESPONSE"],
    [200, { code: 200, result: { totalSize: 1, records: [record], count: 0 } }, "INVALID_RESPONSE"],
    [200, { code: 200, result: { totalSize: 1, records: [{}] } }, "INVALID_RESPONSE"],
  ] as const)(
    "reports failed CRM read separately from a verified provider (%s)",
    async (status, body, code) => {
      adapter.mockImplementationOnce(async (config) => response(config, body, status));
      const result = await fetch((await start()) + "/ready", { headers });
      expect(result.status).toBe(503);
      const data = await result.json();
      expect(data).toMatchObject({
        status: "not_ready",
        code,
        checks: { authentication: "verified", read: "failed" },
      });
      expect(JSON.stringify(data)).not.toContain("private-data");
      expect(mocks.refresh).not.toHaveBeenCalled();
    },
  );
  it("deduplicates a stalled session, bounds waiting, suppresses late reads and recovers after the cooldown", async () => {
    vi.useFakeTimers();
    const probe = createReadinessProbe();
    let finish!: (session: unknown) => void;
    mocks.session.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const waiting = Promise.all([probe("default"), probe("default")]);
    await vi.advanceTimersByTimeAsync(5000);
    const failures = await waiting;
    expect(failures[0]).toEqual(failures[1]);
    expect(failures[0]).toMatchObject({ code: "REQUEST_TIMEOUT", checks: { read: "skipped" } });
    finish(session);
    await vi.advanceTimersByTimeAsync(9999);
    expect(await probe("default")).toMatchObject({ cached: true, code: "REQUEST_TIMEOUT" });
    expect(mocks.session).toHaveBeenCalledTimes(1);
    expect(adapter).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    mocks.session.mockResolvedValueOnce({ token: credential });
    adapter.mockImplementationOnce(async (config) =>
      response(config, { code: 200, result: { records: [], totalSize: 0 } }),
    );
    expect(await probe("default")).toMatchObject({
      cached: false,
      status: "ready",
      checks: { authentication: "credential_available", read: "ok" },
    });
    expect(adapter).toHaveBeenCalledTimes(1);
  });
  it("aborts the in-flight CRM read when the end-to-end limit expires", async () => {
    vi.useFakeTimers();
    adapter.mockImplementationOnce(
      (config) =>
        new Promise((_resolve, reject) => {
          config.signal?.addEventListener?.("abort", () => reject(new Error("private-data")));
        }),
    );
    const pending = createReadinessProbe()("default");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      checks: { authentication: "verified", read: "failed" },
    });
    expect(adapter.mock.calls[0][0].signal?.aborted).toBe(true);
  });
});
