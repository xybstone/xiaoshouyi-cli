import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { getApiClient, resetApiClient } from "../../src/api/client.js";
import { invokeTool } from "../../src/mcp-runtime.js";
import { createMcpHttpServer } from "../../src/mcp-http.js";
import { requestMetrics } from "../../src/api/budget.js";

vi.mock("../../src/auth/scope.js", () => ({ accountScopeHash: async () => "synthetic" }));
vi.mock("../../src/auth/manager.js", () => ({
  getAuthManager: () => ({
    getToken: async () => "synthetic",
    getApiBaseUrl: () => "https://synthetic.invalid",
  }),
}));
afterEach(() => {
  resetApiClient();
  vi.unstubAllEnvs();
});
const name = "sales_monthly_summary";
const args = { start: "2026-01-01", end: "2026-01-31" };
function simulate(totalSize: number) {
  const hold = Promise.withResolvers<void>();
  const calls: AbortSignal[] = [];
  getApiClient().defaults.adapter = async (config) => {
    const offset = Number(config.params.q.match(/limit (\d+),/)[1]);
    calls.push(config.signal as AbortSignal);
    await hold.promise;
    const records = Array.from({ length: Math.min(totalSize - offset, 100) }, (_, i) => ({
      id: i + 1 + offset,
      signDate__c: Date.UTC(2026, 0, 10),
      amount: 0.1,
      productsAmount: 1,
    }));
    return {
      status: 200,
      statusText: "",
      headers: {},
      config,
      data: { code: 200, result: { totalSize, count: records.length, records } },
    };
  };
  return { hold, calls };
}
describe("MCP execution across transports", () => {
  it("deduplicates six reports for the same caller and does not cancel other subscribers", async () => {
    const { hold, calls } = simulate(10000);
    const first = new AbortController();
    const results = Array.from({ length: 6 }, (_, i) =>
      invokeTool(
        name,
        i % 2 ? args : { end: args.end, start: args.start },
        i ? new AbortController().signal : first.signal,
      ),
    );
    await vi.waitFor(() => expect(calls.length).toBe(1));
    first.abort();
    expect(await results[0]).toMatchObject({ isError: true });
    expect(calls[0].aborted).toBe(false);
    hold.resolve();
    for (const result of await Promise.all(results.slice(1))) {
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        rows: [{ month: "2026-01", amount: 1000, orderCount: 10000 }],
      });
    }
    expect(calls).toHaveLength(100);
    expect(requestMetrics().tools["sales_monthly_summary.upstream"]).toMatchObject({
      returnedRows: 10000,
      requests: 100,
    });
  });
  it("separates callers and stops scheduling subsequent pages after the deadline", async () => {
    const { hold, calls } = simulate(200);
    vi.stubEnv("XSY_MCP_TOOL_TIMEOUT_MS", "50");
    const results = await Promise.all(
      ["a", "b"].map((actor) =>
        invokeTool(name, args, new AbortController().signal, { name: actor, tools: [name] }),
      ),
    );
    expect(calls).toHaveLength(2);
    expect(results.map((result) => JSON.parse(result.content[0].text).code)).toEqual([
      "DEADLINE_EXCEEDED",
      "DEADLINE_EXCEEDED",
    ]);
    expect(calls.every((signal) => signal.aborted)).toBe(true);
    hold.resolve();
    await vi.waitFor(() => expect(requestMetrics().active).toBe(0));
    expect(calls).toHaveLength(2);
  });
  it("propagates actual HTTP disconnection and checks named client permissions on discovery, calls and metrics", async () => {
    const { hold, calls } = simulate(2000);
    const reader = "a".repeat(40),
      monitor = "b".repeat(40);
    const server = createMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      clients: [
        { name: "reader", token: reader, tools: [name] },
        { name: "monitor", token: monitor, tools: ["metrics"] },
      ],
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("listener");
    const url = `http://127.0.0.1:${address.port}`;
    const headers = {
      Authorization: `Bearer ${reader}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    const post = (method: string, params: unknown, signal?: AbortSignal) =>
      fetch(url + "/mcp", {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }).then((res) => res.text());
    try {
      expect((await fetch(url + "/metrics", { headers })).status).toBe(403);
      expect(
        (await fetch(url + "/metrics", { headers: { Authorization: `Bearer ${monitor}` } })).status,
      ).toBe(200);
      const list = await post("tools/list", {});
      expect(list).toContain(name);
      expect(list).not.toContain("tickets_search");
      expect(await post("tools/call", { name: "tickets_get", arguments: { id: "1" } })).toContain(
        "UNSUPPORTED",
      );
      const cancellation = new AbortController();
      const pending = post("tools/call", { name, arguments: args }, cancellation.signal).catch(() => {});
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      cancellation.abort();
      await pending;
      await vi.waitFor(() => expect(calls[0].aborted).toBe(true));
      hold.resolve();
      await vi.waitFor(() => expect(requestMetrics().active).toBe(0));
      expect(calls).toHaveLength(1);
    } finally {
      hold.resolve();
      server.closeAllConnections();
      server.close();
    }
  });
});
