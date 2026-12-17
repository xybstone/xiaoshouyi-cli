import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMcpWarmup } from "../../src/mcp-warmup.js";

const mock = vi.hoisted(() => ({ session: vi.fn(), preverify: vi.fn(), metadata: vi.fn() }));
vi.mock("../../src/auth/neocrm-provider.js", () => ({ getNeoCrmProvider: () => mock }));
vi.mock("../../src/services/ticket.service.js", () => ({ createTicketService: () => ({ backend: mock }) }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("XSY_NEOCRM_PROJECT", "/synthetic");
  vi.stubEnv("XSY_TICKET_METADATA_TTL_MS", "30000");
  vi.stubEnv("XSY_MCP_PREWARM", "1");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("MCP startup and idle maintenance", () => {
  it("does no work without explicit opt-in and a NeoCRM project", async () => {
    vi.stubEnv("XSY_MCP_PREWARM", undefined);
    startMcpWarmup();
    vi.stubEnv("XSY_MCP_PREWARM", "1");
    vi.stubEnv("XSY_NEOCRM_PROJECT", "");
    startMcpWarmup();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mock.session).not.toHaveBeenCalled();
    expect(mock.metadata).not.toHaveBeenCalled();
    expect(mock.preverify).not.toHaveBeenCalled();
  });
  it("keeps named client metadata isolated and stops scheduling after close", async () => {
    const stop = startMcpWarmup(true);
    await vi.advanceTimersByTimeAsync(5_000);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.session).toHaveBeenCalledOnce();
    expect(mock.preverify).toHaveBeenCalledOnce();
    expect(mock.metadata).not.toHaveBeenCalled();
  });
  it("does not expose a failing upstream response or poll metadata on a timer", async () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    mock.metadata.mockRejectedValueOnce(new Error("private response"));
    const stop = startMcpWarmup();
    await vi.advanceTimersByTimeAsync(60_000);
    stop();
    expect(mock.metadata).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.stringify(write.mock.calls)).not.toContain("private response");
  });
});
