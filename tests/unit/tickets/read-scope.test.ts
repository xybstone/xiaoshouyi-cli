import { afterEach, describe, expect, it, vi } from "vitest";
import { withBudget } from "../../../src/api/budget.js";
import { readTicketMetadata, withTicketReadCache } from "../../../src/tickets/metadata-cache.js";
import { mapTicketReads } from "../../../src/tickets/read-scope.js";
import type { TicketMetadata } from "../../../src/tickets/types.js";

const metadata: TicketMetadata = { apiKey: "fieldJob", fields: [], flags: { createable: true } };
const key = async () => "test";
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("只读调用共享字段定义", () => {
  it("不复用权限，过期或禁用后重新读取", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10);
    const load = vi.fn(async () => metadata);
    const read = () => withTicketReadCache("expiry", "tickets_search", {}, () => readTicketMetadata("test", load, key));
    vi.stubEnv("XSY_TICKET_METADATA_TTL_MS", "500");
    await read();
    clock.mockReturnValue(509);
    expect((await read()).flags).toEqual({});
    expect(load).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(510);
    await read();
    vi.stubEnv("XSY_TICKET_METADATA_TTL_MS", "0");
    await read(); await read();
    expect(load).toHaveBeenCalledTimes(4);
  });
  it("首个调用取消时仍存活的调用只补读一次", async () => {
    const first = new AbortController(), second = new AbortController();
    const load = vi.fn(async () => metadata).mockImplementationOnce(() => new Promise((_, reject) => {
      first.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }));
    const read = (signal: AbortSignal) => withBudget("tickets_get", signal, false, () =>
      withTicketReadCache("concurrent", "tickets_get", {}, () => readTicketMetadata("test", load, key)));
    const leader = read(first.signal), follower = read(second.signal), joined = read(second.signal);
    expect(load).toHaveBeenCalledTimes(1);
    first.abort();
    await expect(leader).rejects.toMatchObject({ code: "CANCELLED" });
    await expect(Promise.all([follower, joined])).resolves.toMatchObject([{ fields: [] }, { fields: [] }]);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("独立读取最多四个并发，遇到错误停止派发后续请求", async () => {
    const gate = Promise.withResolvers<void>();
    const read = vi.fn(async (n: number) => { if (!n) throw new Error("denied"); await gate.promise; });
    await expect(mapTicketReads([0, 1, 2, 3, 4, 5], read)).rejects.toThrow("denied");
    gate.resolve();
    await Promise.resolve(); await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(4);
  });
});
