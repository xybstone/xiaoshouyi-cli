// Exercise the real aggregator and query decoder, with no network or stored credentials.
import assert from "node:assert/strict";
import { getApiClient } from "../src/api/client.js";
import { monthlySummary } from "../src/sales/finance.js";

process.env.XSY_NEOCRM_PROJECT = "";
process.env.XSY_ACCESS_TOKEN = "synthetic";
process.env.XSY_API_BASE_URL = "https://synthetic.invalid";

async function run(totalSize: number) {
  const api = getApiClient();
  let calls = 0,
    heapDelta = 0;
  let timer: Promise<number> | undefined;
  global.gc!();
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  api.defaults.adapter = async (config) => {
    const [, offset, size] = config.params.q.match(/limit (\d+),(\d+)$/).map(Number);
    assert.equal(offset, calls * 100);
    calls++;
    const records = Array.from({ length: Math.min(size, totalSize - offset) }, (_, index) => ({
      id: offset + index + 1,
      amount: "10.00",
      productsAmount: 1,
      signDate__c: Date.UTC(2026, (offset + index) % 12, 10),
    }));
    if (offset + records.length === totalSize) {
      global.gc!();
      heapDelta = process.memoryUsage().heapUsed - before;
      const last = performance.now();
      timer = new Promise((resolve) => setTimeout(() => resolve(performance.now() - last), 0));
    }
    return {
      config,
      status: 200,
      statusText: "OK",
      headers: {},
      data: { code: 200, result: { records, totalSize, count: records.length } },
    };
  };
  const result = await monthlySummary({ start: "2026-01-01", end: "2026-12-31" });
  assert.equal(result.rows.length, 12);
  for (const [index, row] of result.rows.entries()) {
    const count = Math.ceil((totalSize - index) / 12);
    assert.deepEqual(row, {
      month: `2026-${String(index + 1).padStart(2, "0")}`,
      amount: count * 10,
      orderCount: count,
      productsAmount: count,
    });
  }
  assert.equal(calls, Math.ceil(totalSize / 100));
  return {
    totalSize,
    calls,
    amount: totalSize * 10,
    elapsedMs: Math.round(performance.now() - start),
    retainedMiBAtLastPage: Number((heapDelta / 1024 / 1024).toFixed(2)),
    lastPageTimerMs: Math.round((await timer)!),
  };
}
await run(1200);
for (const total of [100000, 500000, 500000]) console.log(JSON.stringify(await run(total)));
