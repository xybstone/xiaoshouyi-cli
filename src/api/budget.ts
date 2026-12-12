import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { authErrorCodes, XsyError } from "./errors.js";

interface Scope {
  signal: AbortSignal;
  bulk: boolean;
  requests: number;
  queueMs: number;
  upstreamMs: number;
  pages: number;
  returnedRows: number;
  rateLimited: number;
  retries: number;
  authMs: number;
  authChecks: number;
  authCacheHits: number;
  metadataHits: number;
  metadataMisses: number;
  metadataJoined: number;
  serializationMs: number;
  responseBytes: number;
}

const context = new AsyncLocalStorage<Scope>();
export function readSignal() {
  return context.getStore()?.signal;
}
// Per-invocation counters only. Aggregate tools may contain concurrent calls.
export function readTimings() {
  const scope = context.getStore();
  if (!scope) return;
  const { requests, queueMs, upstreamMs, authMs, authChecks, authCacheHits, metadataHits, metadataMisses, metadataJoined } = scope;
  return { requests, queueMs, upstreamMs, authMs, authChecks, authCacheHits, metadataHits, metadataMisses, metadataJoined };
}
export function observeAuth(elapsedMs: number, cacheHit: boolean) {
  const scope = context.getStore();
  if (scope) {
    scope.authChecks++;
    scope.authMs += Math.round(elapsedMs);
    if (cacheHit) scope.authCacheHits++;
  }
}
export function observeTicketMetadata(kind: "hit" | "miss" | "joined") {
  const scope = context.getStore();
  if (!scope) return;
  if (kind === "hit") scope.metadataHits++;
  else if (kind === "miss") scope.metadataMisses++;
  else scope.metadataJoined++;
}
export function observeResponse(data: unknown) {
  const scope = context.getStore();
  const rows = (data as { result?: { records?: unknown } } | null)?.result?.records;
  if (scope && Array.isArray(rows)) {
    scope.pages++;
    scope.returnedRows += rows.length;
  }
}

export class BudgetError extends XsyError {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function integerSetting(key: string, fallback: number, maximum: number) {
  const raw = process.env[key];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > maximum)
    throw new XsyError(`${key} 必须在 1 至 ${maximum} 之间`);
  return value;
}

export function abortError(signal: AbortSignal) {
  return signal.reason?.name === "TimeoutError"
    ? new BudgetError("DEADLINE_EXCEEDED", "查询超过总时限，请缩小筛选范围")
    : new BudgetError("CANCELLED", "调用已取消");
}

interface Waiter {
  bulk: boolean;
  resume: () => void;
}
const waiting: Waiter[] = [];
let active = 0,
  activeBulk = 0;
function pump() {
  const limit = integerSetting("XSY_MAX_CONCURRENCY", 8, 128);
  while (active < limit) {
    const next = waiting.findIndex((entry) => !entry.bulk || activeBulk < Math.max(1, limit - 2));
    if (next === -1) break;
    waiting.splice(next, 1)[0].resume();
  }
}

async function acquire(bulk: boolean, signal?: AbortSignal): Promise<() => void> {
  if (waiting.length >= integerSetting("XSY_MAX_QUEUE", 128, 4096))
    throw new BudgetError("QUEUE_FULL", "CRM 请求队列已满，请稍后再试");
  if (signal?.aborted) throw abortError(signal);
  integerSetting("XSY_MAX_CONCURRENCY", 8, 128);
  return new Promise((resolve, reject) => {
    const cancel = () => {
      const index = waiting.indexOf(entry);
      if (index >= 0) waiting.splice(index, 1);
      reject(abortError(signal!));
    };
    const entry = {
      bulk,
      resume: () => {
        signal?.removeEventListener("abort", cancel);
        active++;
        if (bulk) activeBulk++;
        resolve(() => {
          active--;
          if (bulk) activeBulk--;
          pump();
        });
      },
    };
    signal?.addEventListener("abort", cancel, { once: true });
    waiting.push(entry);
    pump();
  });
}

const WINDOW_SIZE = 256;
class LatencyWindow {
  calls = 0;
  private readonly samples: number[] = [];
  private next = 0;

  // Use completion order, independent of how many calls are still running.
  record(ms: number) {
    this.samples[this.next] = ms;
    this.next = (this.next + 1) % WINDOW_SIZE;
  }

  snapshot() {
    const sorted = this.samples.slice().sort((a, b) => a - b);
    const percentile = (ratio: number) => sorted[Math.ceil(sorted.length * ratio) - 1] ?? 0;
    return {
      calls: this.calls,
      sampleCount: sorted.length,
      windowSize: WINDOW_SIZE,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
    };
  }
}

type Aggregate = Omit<Scope, "signal" | "bulk"> & {
  latency: LatencyWindow;
  failures: number;
  cancelled: number;
  rejected: number;
  errors: Record<string, number>;
};
function counters() {
  return {
    requests: 0,
    queueMs: 0,
    upstreamMs: 0,
    pages: 0,
    returnedRows: 0,
    rateLimited: 0,
    retries: 0,
    authMs: 0,
    authChecks: 0,
    authCacheHits: 0,
    metadataHits: 0,
    metadataMisses: 0,
    metadataJoined: 0,
    serializationMs: 0,
    responseBytes: 0,
  };
}
const errorCodes = new Set([
  "BUSY",
  "RESULT_TOO_LARGE",
  "SERIALIZATION_FAILED",
  "QUEUE_FULL",
  "DEADLINE_EXCEEDED",
  "CANCELLED",
  "CANCELLED_BEFORE_DISPATCH",
  "PLAN_EXPIRED",
  "VALIDATION_FAILED",
  ...authErrorCodes,
]);
const stats = new Map<string, Aggregate>();
const globalLatency = new LatencyWindow();
const counterKeys = Object.keys(counters()) as (keyof ReturnType<typeof counters>)[];
function toolStats(name: string): Aggregate {
  // MCP validates tool names against its catalog before dispatch. Keep a hard
  // bound here too, including calls from internal adapters.
  const existing = stats.get(name);
  if (existing) return existing;
  if (stats.size >= 64 || !/^[a-z][a-z0-9_.-]{0,79}$/.test(name)) name = "other";
  const entry = stats.get(name) ?? {
    ...counters(), latency: new LatencyWindow(), failures: 0, cancelled: 0, rejected: 0, errors: {},
  };
  stats.set(name, entry);
  return entry;
}
// Count observed operations only. Listing metrics never reads private ledger files.
const unresolved = new Map<string, { state: string; since: number }>();
let evictions = 0;
function observeOperation(result: unknown) {
  const { operationId, state } = (result ?? {}) as { operationId?: unknown; state?: unknown };
  if (typeof operationId !== "string" || typeof state !== "string") return;
  if (["outcome_unknown", "applied_pending_verification", "dispatching"].includes(state)) {
    const previous = unresolved.get(operationId);
    if (previous?.state !== state) unresolved.set(operationId, { state, since: Date.now() });
    if (unresolved.size > 10000) {
      unresolved.delete(unresolved.keys().next().value!);
      evictions++;
    }
  } else if (["verified", "rejected", "not_applied"].includes(state)) unresolved.delete(operationId);
}
const loop = monitorEventLoopDelay({ resolution: 20 });
export function enableMetrics() {
  loop.enable();
}
export function requestMetrics() {
  const tools = Object.fromEntries(
    Array.from(stats, ([name, entry]) => {
      const { latency, errors, ...other } = entry;
      return [name, { ...other, errors: { ...errors }, ...latency.snapshot() }];
    }),
  );
  const { rss, heapUsed } = process.memoryUsage();
  const pending = Object.fromEntries(
    ["outcome_unknown", "applied_pending_verification", "dispatching"].map((state) => {
      const group = [...unresolved.values()].filter((item) => item.state === state);
      return [
        state,
        {
          count: group.length,
          oldestObservedMs: group.reduce((max, item) => Math.max(max, Date.now() - item.since), 0),
        },
      ];
    }),
  );
  return {
    active,
    activeBulk,
    queued: waiting.length,
    rss,
    heapUsed,
    eventLoopP95Ms: loop.percentile(95) / 1e6,
    global: globalLatency.snapshot(),
    tools,
    observedOperations: { pending, evictions },
  };
}

export async function withBudget<T, R = T>(
  name: string,
  signal: AbortSignal,
  bulk: boolean,
  run: () => Promise<T>,
  actor?: string,
  render?: (value: T) => { output: R; bytes: number },
): Promise<R> {
  const scope: Scope = { ...counters(), signal, bulk };
  const start = performance.now();
  const entry = toolStats(name);
  entry.latency.calls++;
  // Readiness probes and nested work (e.g. a shared monthly report) have
  // their own counters, but are not additional client calls.
  const topLevel = !context.getStore() && name !== "ready";
  if (topLevel) globalLatency.calls++;
  let outcome = "ok";
  try {
    if (signal.aborted) throw abortError(signal);
    const result = await context.run(scope, run);
    if (name.startsWith("tickets_")) observeOperation(result);
    const state = (result as { state?: unknown } | null)?.state;
    if (
      typeof state === "string" &&
      ["verified", "rejected", "outcome_unknown", "applied_pending_verification", "not_applied"].includes(
        state,
      )
    )
      outcome = state;
    if (!render) return result as unknown as R;
    const encoding = performance.now();
    try {
      const { output, bytes } = render(result);
      scope.responseBytes += bytes;
      return output;
    } finally {
      scope.serializationMs += Math.round(performance.now() - encoding);
    }
  } catch (error) {
    entry.failures++;
    const failure = signal.aborted ? abortError(signal) : error;
    const code = (failure as { code?: unknown } | null)?.code;
    outcome = typeof code === "string" && errorCodes.has(code) ? code : "TOOL_ERROR";
    entry.errors[outcome] = (entry.errors[outcome] ?? 0) + 1;
    if (outcome === "BUSY") entry.rejected++;
    if (signal.aborted) {
      entry.cancelled++;
    }
    throw failure;
  } finally {
    const elapsedMs = Math.round(performance.now() - start);
    entry.latency.record(elapsedMs);
    if (topLevel) globalLatency.record(elapsedMs);
    for (const key of counterKeys) entry[key] += scope[key];
    if (actor && (actor !== "default" || process.env.XSY_MCP_AUDIT === "1"))
      process.stderr.write(
        JSON.stringify({
          time: new Date().toISOString(),
          actor,
          tool: name,
          outcome,
          elapsedMs,
          requests: scope.requests,
        }) + "\n",
      );
  }
}

function retryDelay(status: number | undefined, retryAfter: unknown, attempt: number) {
  if (![429, 502, 503, 504].includes(status ?? 0) || attempt >= 2) return;
  if (retryAfter !== undefined && retryAfter !== null) {
    const text = String(retryAfter);
    const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - Date.now();
    if (ms > 5000) return;
    if (Number.isFinite(ms)) return Math.max(0, ms);
  }
  return 200 * 2 ** attempt + Math.floor(Math.random() * 80);
}

export function budgetAdapter(adapter: AxiosAdapter, read: boolean): AxiosAdapter {
  return async (config: InternalAxiosRequestConfig) => {
    config.adapter = adapter;
    const scope = context.getStore();
    // A queued write can be withdrawn. Never pass the caller's cancellation
    // signal to the transport once the submission has begun.
    const signal = read && config.signal instanceof AbortSignal ? config.signal : scope?.signal;
    const beforeDispatch = (reason: unknown): never => {
      if (!read && signal?.aborted)
        throw new BudgetError("CANCELLED_BEFORE_DISPATCH", "调用在发送前取消，未提交写入");
      throw reason;
    };
    for (let attempt = 0; ; attempt++) {
      const queued = performance.now();
      const release = await acquire(!!scope?.bulk, signal).catch(beforeDispatch);
      const start = performance.now();
      let wait: number | undefined;
      try {
        if (signal?.aborted) beforeDispatch(abortError(signal));
        if (
          config.xsyExpiresAt !== undefined &&
          (!Number.isFinite(config.xsyExpiresAt) || Date.now() >= config.xsyExpiresAt)
        )
          throw new BudgetError("PLAN_EXPIRED", "发送前计划或确认已过期，未发出请求");
        if (scope) {
          scope.queueMs += Math.round(start - queued);
          scope.requests++;
        }
        const response = await adapter(config);
        if (scope && response.status === 429) scope.rateLimited++;
        wait = read ? retryDelay(response.status, response.headers?.["retry-after"], attempt) : undefined;
        if (wait === undefined) return response;
      } catch (error) {
        if (!read || !axios.isAxiosError(error)) throw error;
        if (scope && error.response?.status === 429) scope.rateLimited++;
        wait = retryDelay(error.response?.status, error.response?.headers?.["retry-after"], attempt);
        if (wait === undefined) throw error;
      } finally {
        if (scope) scope.upstreamMs += Math.round(performance.now() - start);
        release();
      }
      if (scope) scope.retries++;
      await delay(wait, undefined, { signal });
    }
  };
}
