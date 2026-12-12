import { afterEach, describe, expect, it, vi } from "vitest";

const signal = new AbortController().signal;

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("MCP call latency metrics", () => {
  it("keeps a rolling window of completed calls per tool and globally, independently of totals", async () => {
    const { withBudget, requestMetrics } = await import("../../src/api/budget.js");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const run = (name: string, ms: number) => withBudget(name, signal, false, async () => { now += ms; });
    expect(requestMetrics().global).toMatchObject({ calls: 0, sampleCount: 0, p99Ms: 0 });
    for (let i = 0; i < 10; i++) await run("tickets_search", 60000);
    for (let i = 256; i > 0; i--) await run("tickets_search", i);
    const expected = { calls: 266, sampleCount: 256, windowSize: 256, p50Ms: 128, p95Ms: 244, p99Ms: 254 };
    expect(requestMetrics().tools.tickets_search).toMatchObject(expected);
    expect(requestMetrics().global).toMatchObject(expected);
    for (let i = 0; i < 3; i++) await run("tickets_get", 1000);
    const metrics = requestMetrics();
    expect(metrics.tools.tickets_search).toMatchObject(expected);
    expect(metrics.tools.tickets_get).toMatchObject({ calls: 3, sampleCount: 3, p99Ms: 1000 });
    expect(metrics.global).toMatchObject({ calls: 269, sampleCount: 256, p99Ms: 1000 });
    expect(metrics.tools.tickets_search).not.toHaveProperty("samples");
  });

  it("times a client call through rendering and excludes probes and nested upstream work from the global window", async () => {
    const { withBudget, requestMetrics } = await import("../../src/api/budget.js");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    await withBudget("ready", signal, false, async () => { now += 100; });
    await withBudget("sales_monthly_summary", signal, true, async () => {
      await withBudget("sales_monthly_summary.upstream", signal, true, async () => { now += 80; });
      expect(requestMetrics().global).toMatchObject({ calls: 1, sampleCount: 0 });
    }, undefined, () => {
      now += 20;
      return { output: "ok", bytes: 2 };
    });
    await expect(withBudget("tickets_get", signal, false, async () => {
      now += 500;
      throw new Error("private query detail");
    })).rejects.toThrow();
    const metrics = requestMetrics();
    expect(metrics.global).toMatchObject({ calls: 2, sampleCount: 2, p50Ms: 100, p99Ms: 500 });
    expect(metrics.tools["sales_monthly_summary.upstream"]).toMatchObject({ calls: 1, p99Ms: 80 });
    expect(metrics.tools.sales_monthly_summary).toMatchObject({ p99Ms: 100, serializationMs: 20 });
    expect(metrics.tools.tickets_get).toMatchObject({ calls: 1, failures: 1, p99Ms: 500 });
    expect(JSON.stringify(metrics)).not.toContain("private query detail");
  });

  it("attributes metadata joins, misses and hits to the calling tool across async boundaries", async () => {
    const { withBudget, requestMetrics, observeTicketMetadata } = await import("../../src/api/budget.js");
    observeTicketMetadata("miss");
    await Promise.all([
      withBudget("tickets_get", signal, false, async () => {
        observeTicketMetadata("miss");
        await Promise.resolve();
        observeTicketMetadata("hit");
      }),
      withBudget("tickets_search", signal, false, async () => observeTicketMetadata("joined")),
    ]);
    expect(requestMetrics().tools).toMatchObject({
      tickets_get: { metadataHits: 1, metadataMisses: 1, metadataJoined: 0 },
      tickets_search: { metadataHits: 0, metadataMisses: 0, metadataJoined: 1 },
    });
  });

  it("bounds the number of internal labels and folds malformed names into a shared bucket", async () => {
    const { withBudget, requestMetrics } = await import("../../src/api/budget.js");
    await withBudget("invalid/private-name", signal, false, async () => {});
    for (let i = 0; i < 100; i++) await withBudget(`label_${i}`, signal, false, async () => {});
    const metrics = requestMetrics();
    expect(metrics.global.calls).toBe(101);
    expect(Object.keys(metrics.tools).length).toBeLessThanOrEqual(65);
    expect(metrics.tools.other.calls).toBeGreaterThan(1);
    expect(JSON.stringify(metrics)).not.toContain("private-name");
  });
});
