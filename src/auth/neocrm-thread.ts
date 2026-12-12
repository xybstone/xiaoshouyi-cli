import { Worker } from "node:worker_threads";
import { classifyAuthError } from "../api/errors.js";
import type { NeoCrmContext } from "./neocrm-provider.js";

type Method = "ready" | "connection" | "token" | "refresh" | "identity";
type Request = { resolve(value: unknown): void; reject(error: unknown): void };

// The main thread uses the original isolated store for inspection and its
// synchronous expiry predicate. Only blocking operations go through this port.
export async function threadedContext(
  local: NeoCrmContext["auth"],
  source: { root: string; entry: string; version: string; file: string },
): Promise<NeoCrmContext> {
  const file = import.meta.url.endsWith(".ts") ? "./neocrm-worker.mjs" : "./auth/neocrm-worker.js";
  const worker = new Worker(new URL(file, import.meta.url), {
    workerData: source,
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  // Don't attach readers to captured output. They keep the worker's stdio
  // MessagePort referenced even after worker.unref(), hanging one-shot CLI runs.
  const pending = new Map<number, Request>();
  let stopped = false;
  let cursor = 0;
  function stop() {
    if (stopped) return;
    stopped = true;
    for (const request of pending.values()) request.reject(classifyAuthError(undefined));
    pending.clear();
    void worker.terminate().catch(() => undefined);
  }
  worker.once("error", stop);
  worker.once("exit", stop);
  worker.on("messageerror", stop);
  worker.on("message", ({ id, result, failure }) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (!pending.size) worker.unref();
    if (failure) request.reject(classifyAuthError(failure));
    else request.resolve(result);
  });
  async function call<T>(method: Method, previousToken?: string): Promise<T> {
    if (stopped) throw classifyAuthError(undefined);
    return new Promise((resolve, reject) => {
      const id = ++cursor;
      worker.ref();
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        worker.postMessage({ id, method, previousToken });
      } catch {
        stop();
      }
    });
  }
  try {
    await call("ready");
  } catch (error) {
    stop();
    throw error;
  }
  return {
    auth: {
      store: local.store,
      usable: local.usable!.bind(local),
      getAccessToken: () => call("token"),
      getConnection: () => call("connection"),
      refreshAfter401: (previous) => call("refresh", previous),
    },
    transport: { request: () => call("identity") },
    thread: { stopped: () => stopped, stop },
  };
}
