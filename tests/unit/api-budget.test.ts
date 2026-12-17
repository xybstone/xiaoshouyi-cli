import { afterEach, describe, expect, it, vi } from "vitest";
import { getApiClient, resetApiClient } from "../../src/api/client.js";
import { requestMetrics, withBudget } from "../../src/api/budget.js";
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";

vi.mock("../../src/auth/manager.js", () => ({
  getAuthManager: () => ({
    getToken: async () => "synthetic",
    getApiBaseUrl: () => "https://synthetic.invalid",
  }),
}));
const response = (config: InternalAxiosRequestConfig, status = 200) => ({
  config,
  status,
  statusText: "",
  headers: { "retry-after": "0" },
  data: JSON.stringify({ result: { records: [{ id: 1 }] } }),
});
afterEach(() => {
  resetApiClient();
  vi.unstubAllEnvs();
});

describe("request scheduling at the CRM adapter boundary", () => {
  it("limits queued requests, cancels queued reads, rechecks expiration just before dispatch", async () => {
    vi.stubEnv("XSY_MAX_CONCURRENCY", "1");
    vi.stubEnv("XSY_MAX_QUEUE", "1");
    const api = getApiClient();
    const latch = Promise.withResolvers<void>();
    const calls: string[] = [];
    api.defaults.adapter = async (config) => {
      calls.push(config.url!);
      await latch.promise;
      return response(config);
    };
    const running = api.get("/first");
    await vi.waitFor(() => expect(calls).toEqual(["/first"]));
    const controller = new AbortController();
    const cancelled = api.get("/second", { signal: controller.signal });
    await vi.waitFor(() => expect(requestMetrics().queued).toBe(1));
    await expect(api.post("/extra")).rejects.toMatchObject({ code: "QUEUE_FULL" });
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    const expired = api.post("/commit", {}, { xsyExpiresAt: Date.now() + 10 });
    await vi.waitFor(() => expect(requestMetrics().queued).toBe(1));
    latch.resolve();
    await running;
    await expect(expired).rejects.toMatchObject({ code: "PLAN_EXPIRED" });
    expect(calls).toEqual(["/first"]);
    expect(requestMetrics()).toMatchObject({ active: 0, queued: 0 });
  });
  it("retries read responses and rejected rate limits only, counts decoded rows once", async () => {
    const api = getApiClient();
    const adapter = vi
      .fn<AxiosAdapter>()
      .mockImplementationOnce(async (config) => {
        throw new AxiosError("rate", "bad", config, undefined, response(config, 429));
      })
      .mockImplementationOnce(async (config) => response(config, 503))
      .mockImplementation(async (config) => response(config));
    api.defaults.adapter = adapter;
    await withBudget("page-test", new AbortController().signal, true, () =>
      api.post("/list", {}, { xsyReplay: "read" }),
    );
    expect(requestMetrics().tools["page-test"]).toMatchObject({
      calls: 1,
      requests: 3,
      returnedRows: 1,
      pages: 1,
      rateLimited: 1,
      retries: 2,
    });
    adapter.mockImplementation(async (config) => response(config, 503));
    expect((await api.post("/create", {})).status).toBe(503);
    expect(adapter).toHaveBeenCalledTimes(4);
  });
  it("withdraws a queued write on disconnect before it reaches CRM", async () => {
    vi.stubEnv("XSY_MAX_CONCURRENCY", "1");
    const api = getApiClient();
    const hold = Promise.withResolvers<void>();
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      await hold.promise;
      return response(config);
    });
    api.defaults.adapter = adapter;
    const first = api.get("/slow");
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(1));
    const controller = new AbortController();
    const pending = withBudget("tickets_execute", controller.signal, false, async () => {
      try { await api.post("/commit"); }
      catch (error) { return (error as {code:string}).code; }
    });
    await vi.waitFor(() => expect(requestMetrics().queued).toBe(1));
    controller.abort();
    try { expect(await pending).toBe("CANCELLED_BEFORE_DISPATCH"); }
    finally { hold.resolve(); await first; }
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(requestMetrics().queued).toBe(0);
  });
  it("does not cancel a dispatched write and tracks only anonymized pending outcomes", async () => {
    const controller = new AbortController();
    const api = getApiClient();
    api.defaults.adapter = async (config) => {
      controller.abort();
      return response(config);
    };
    const operationId = "private-identifier";
    const receipt = await withBudget("tickets_execute", controller.signal, false, async () => {
      await api.post("/write");
      return { state: "outcome_unknown", operationId };
    });
    expect(receipt.operationId).toBe(operationId);
    expect(requestMetrics().observedOperations.pending.outcome_unknown.count).toBe(1);
    expect(JSON.stringify(requestMetrics())).not.toContain(operationId);
    await withBudget("tickets_operation_get", new AbortController().signal, false, async () => ({
      state: "verified",
      operationId,
    }));
    expect(requestMetrics().observedOperations.pending.outcome_unknown.count).toBe(0);
  });
});
