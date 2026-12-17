import axios from "axios";
import { BudgetError, withBudget } from "./api/budget.js";
import { getApiClient } from "./api/client.js";
import { AuthError, classifyAuthError, type AuthErrorCode } from "./api/errors.js";
import { getAuthManager } from "./auth/manager.js";
import { QUERY_PATH } from "./config.js";
import { idSchema, object } from "./tickets/types.js";

const DEADLINE_MS = 5_000;
const CACHE_MS = 10_000;
type Failure = AuthErrorCode | "INVALID_RESPONSE" | "UPSTREAM_UNAVAILABLE" | "RATE_LIMITED" | "QUEUE_FULL";
interface Result {
  status: "ready" | "not_ready";
  checks: {
    authentication: "verified" | "credential_available" | "failed";
    read: "ok" | "failed" | "skipped";
  };
  code?: Failure;
  checkedAt: string;
}

class ProbeFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

function responseError(status: unknown): Failure {
  if (status === 401 || status === "401") return "AUTH_REQUIRED";
  if (status === 403 || status === "403") return "FORBIDDEN";
  if (status === 429 || status === "429") return "RATE_LIMITED";
  if (status === 408 || status === 504 || status === "408" || status === "504") return "REQUEST_TIMEOUT";
  if (typeof status === "number" && status >= 500) return "UPSTREAM_UNAVAILABLE";
  return "INVALID_RESPONSE";
}

async function checkRead(signal: AbortSignal) {
  const response = await getApiClient().get<unknown>(QUERY_PATH, {
    params: { q: "select id from fieldJob limit 0,1" },
    signal,
    xsyReplay: "read",
    timeout: DEADLINE_MS,
    maxRedirects: 0,
    maxContentLength: 64 * 1024,
    validateStatus: () => true,
  });
  if (response.status !== 200) throw new ProbeFailure(responseError(response.status));
  const { code, result } = object(response.data);
  if (code !== 200 && code !== "200") throw new ProbeFailure(responseError(code));
  const { records, totalSize, count } = object(result);
  if (
    !Array.isArray(records) ||
    typeof totalSize !== "number" ||
    !Number.isSafeInteger(totalSize) ||
    totalSize < 0 ||
    records.length !== Math.min(totalSize, 1) ||
    (count !== undefined && count !== records.length)
  )
    throw new ProbeFailure("INVALID_RESPONSE");
  if (records.length) {
    const { id } = object(records[0]);
    if (
      !(typeof id === "string"
        ? idSchema.safeParse(id).success
        : typeof id === "number" && Number.isSafeInteger(id) && id > 0)
    )
      throw new ProbeFailure("INVALID_RESPONSE");
  }
}

function failureCode(error: unknown, duringAuth: boolean): Failure {
  if (error instanceof ProbeFailure) return error.code;
  if (error instanceof BudgetError && error.code === "QUEUE_FULL") return "QUEUE_FULL";
  if (duringAuth || error instanceof AuthError) return classifyAuthError(error).code;
  if (axios.isAxiosError(error) && error.response) return responseError(error.response.status);
  const code = classifyAuthError(error).code;
  return code === "AUTH_UNAVAILABLE" ? "UPSTREAM_UNAVAILABLE" : code;
}

async function runProbe(actor: string): Promise<Result> {
  const controller = new AbortController();
  const { signal } = controller;
  let authentication: Result["checks"]["authentication"] = "failed";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new DOMException("Deadline exceeded", "TimeoutError"));
      reject(new ProbeFailure("REQUEST_TIMEOUT"));
    }, DEADLINE_MS);
  });
  try {
    await withBudget(
      "ready",
      signal,
      false,
      () =>
        Promise.race([
          deadline,
          (async () => {
            const { token, identity } = await getAuthManager().getRequestSession();
            signal.throwIfAborted();
            if (!token) throw new ProbeFailure("AUTH_REQUIRED");
            if (identity && !identity.identityVerified) throw new ProbeFailure("AUTH_SCOPE_CHANGED");
            authentication = identity ? "verified" : "credential_available";
            await checkRead(signal);
          })(),
        ]),
      actor,
    );
    return { status: "ready", checks: { authentication, read: "ok" }, checkedAt: new Date().toISOString() };
  } catch (error) {
    const duringAuth = authentication === "failed";
    const code = signal.aborted ? "REQUEST_TIMEOUT" : failureCode(error, duringAuth);
    if (code === "AUTH_REQUIRED" || code === "AUTH_SCOPE_CHANGED" || error instanceof AuthError)
      authentication = "failed";
    return {
      status: "not_ready",
      code,
      checkedAt: new Date().toISOString(),
      checks: { authentication, read: duringAuth ? "skipped" : "failed" },
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Coalesce per HTTP service. Cache only the public verdict, including transient failures. */
export function createReadinessProbe() {
  let cached: { result: Result; expires: number } | undefined;
  let running: Promise<Result> | undefined;
  return async (actor: string) => {
    if (cached && performance.now() < cached.expires) return { ...cached.result, cached: true };
    running ??= runProbe(actor)
      .then((result) => {
        cached = { result, expires: performance.now() + CACHE_MS };
        return result;
      })
      .finally(() => {
        running = undefined;
      });
    return { ...(await running), cached: false };
  };
}
