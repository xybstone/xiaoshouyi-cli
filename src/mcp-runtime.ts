import { createHash } from "node:crypto";
import { abortError, BudgetError, integerSetting, withBudget } from "./api/budget.js";
import { accountScopeHash } from "./auth/scope.js";
import { callMcpTool, mcpToolDefinitions } from "./mcp-tools.js";
import { TicketError } from "./tickets/types.js";

export interface Caller {
  name: string;
  tools?: string[];
}

let catalog: ReturnType<typeof mcpToolDefinitions> | undefined;
let gates: string | undefined;
export function availableTools(caller: Caller) {
  const current = `${process.env.XSY_TICKET_WRITES === "1"}:${Buffer.byteLength(process.env.XSY_TICKET_APPROVAL_SECRET ?? "") >= 32}`;
  if (!catalog || current !== gates) {
    catalog = mcpToolDefinitions();
    gates = current;
  }
  return catalog.filter((tool) => !caller.tools || caller.tools.includes(tool.name));
}

const monthly = new Map<string, { controller: AbortController; users: number; result: Promise<unknown> }>();
function untilCancelled<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancelled = () => reject(abortError(signal));
    if (signal.aborted) cancelled();
    else signal.addEventListener("abort", cancelled, { once: true });
    result.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancelled));
  });
}

async function monthlySummary(args: Record<string, unknown>, signal: AbortSignal, actor: string) {
  const scope = await accountScopeHash();
  if (signal.aborted) throw abortError(signal);
  const normalized = Object.keys(args)
    .sort()
    .map((field) => [field, args[field]]);
  const key = createHash("sha256")
    .update(JSON.stringify([scope, actor, normalized, Math.floor((Date.now() + 28800000) / 86400000)]))
    .digest("hex");
  let pending = monthly.get(key);
  if (!pending) {
    const controller = new AbortController();
    const result = withBudget("sales_monthly_summary.upstream", controller.signal, true, () =>
      callMcpTool("sales_monthly_summary", args),
    );
    pending = { controller, users: 0, result };
    monthly.set(key, pending);
  }
  pending.users++;
  try {
    return await untilCancelled(pending.result, signal);
  } finally {
    if (--pending.users === 0) {
      monthly.delete(key);
      pending.controller.abort();
    }
  }
}

let running = 0;
export async function invokeTool(
  name: string,
  args: Record<string, unknown>,
  disconnected: AbortSignal,
  caller: Caller = { name: "default" },
) {
  try {
    if (!availableTools(caller).some((tool) => tool.name === name))
      throw new BudgetError("UNSUPPORTED", "该工具不存在或未启用");
    const timeout = integerSetting("XSY_MCP_TOOL_TIMEOUT_MS", 120_000, 3_600_000);
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(timeout)]);
    if (running >= integerSetting("XSY_MCP_MAX_CALLS", 32, 512))
      throw new BudgetError("BUSY", "服务调用繁忙，请稍后再试");
    running++;
    try {
      const mutating = [
        "tickets_execute",
        "tickets_operation_review",
        "tickets_prepare",
        "tickets_operation_get",
        "tickets_attachment_download",
        "tickets_attachment_download_uploaded",
      ].includes(name);
      const bulk = [
        "sales_monthly_summary",
        "sales_hci_quote_details",
        "sales_standard_pricebook",
        "tickets_capabilities",
      ].includes(name);
      const result = await withBudget(
        name,
        signal,
        bulk,
        () => {
          const pending =
            name === "sales_monthly_summary"
              ? monthlySummary(args, signal, caller.name)
              : callMcpTool(name, args);
          return mutating ? pending : untilCancelled(pending, signal);
        },
        caller.name,
      );
      const text = JSON.stringify(result);
      if (
        !mutating &&
        Buffer.byteLength(text) >
          integerSetting("XSY_MCP_MAX_RESULT_BYTES", 8 * 1024 * 1024, 64 * 1024 * 1024)
      )
        throw new BudgetError("RESULT_TOO_LARGE", "结果超过上限，请缩小范围或使用分页明细");
      return { content: [{ type: "text" as const, text }] };
    } finally {
      running--;
    }
  } catch (error) {
    const code = error instanceof TicketError || error instanceof BudgetError ? error.code : "TOOL_ERROR";
    const details = error instanceof TicketError ? error.details : undefined;
    const message = error instanceof Error ? error.message : "工具调用失败";
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify({ code, message, details }) }],
    };
  }
}
