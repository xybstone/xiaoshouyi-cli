import { AsyncLocalStorage } from "node:async_hooks";
import type { Command } from "commander";
import { readTimings, withBudget } from "../api/budget.js";
import { DEFAULT_TIMEOUT } from "../config.js";
import type { ApiResponse } from "../types/index.js";

interface CliPolicy {
  timeout: number;
  dryRun: boolean;
}

const requests = new AsyncLocalStorage<CliPolicy>();
const timings = new WeakMap<Command, ReturnType<typeof readTimings>>();

export function withReadTimings<T>(command: Command, tool: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return withBudget(tool, signal, tool === "tickets_batch_get", async () => {
    try { return await fn(); }
    finally {
      if (command.optsWithGlobals().debug) timings.set(command, readTimings());
    }
  });
}

export function withCliPolicy<T>(command: Command, operation: () => Promise<T>): Promise<T> {
  const options = command.optsWithGlobals();
  const timeout = Number(options.timeout ?? DEFAULT_TIMEOUT / 1000);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 300)
    throw new Error("HTTP 超时范围为 1 至 300 秒");
  return requests.run({ timeout: timeout * 1000, dryRun: options.dryRun === true }, operation);
}

export function cliTimeout(): number {
  return requests.getStore()?.timeout ?? DEFAULT_TIMEOUT;
}

export function previewWrite(operation: Record<string, unknown>): ApiResponse | undefined {
  if (!requests.getStore()?.dryRun) return undefined;
  return { code: 200, msg: "仅预览，未发送请求", result: { dryRun: true, ...operation } };
}

export function installCliPolicy(program: Command, diagnostic: (line: string) => void = line => console.error(line)): void {
  program
    .option("--format <format>", "输出格式: json | table | raw", "json")
    .option("--jq <expr>", "暂不支持，请将输出传给 jq")
    .option("--fields <fields>", "只输出指定字段，逗号分隔")
    .option("-v, --verbose", "详细输出")
    .option("--debug", "调试输出")
    .option("-y, --yes", "确认删除普通 CRM 记录，不能替代工单确认")
    .option("--dry-run", "仅预览支持的写操作，未支持预览的写命令将报错")
    .option("--timeout <seconds>", "HTTP 超时（秒）", "30");
  let startedAt = 0;
  program.hook("preAction", (_, command) => {
    const options = command.optsWithGlobals();
    const group = command.parent?.name();
    const name = command.name();
    const invalid = (message: string) => command.error(JSON.stringify({ status: "error", code: "VALIDATION_FAILED", message }));
    if (options.jq !== undefined) invalid("--jq 尚不支持，请将 JSON 输出传给 jq 处理");
    if (options.fields !== undefined && !String(options.fields).split(",").every(field => field.trim()))
      invalid("--fields 不能包含空字段");
    if (options.format !== undefined && !["json", "table", "raw"].includes(options.format))
      invalid("--format 必须是 json、table 或 raw");
    if (options.dryRun && (
      (group === "auth" && name !== "status") || name === "refresh-cookie" ||
      (group === "data" && name === "sync") ||
      (group === "ticket" && (name === "prepare" || name.includes("download") || options.reconcile))
    )) invalid("此命令不支持 --dry-run，未执行操作");
    startedAt = performance.now();
  });
  program.hook("postAction", (_, command) => {
    const options = command.optsWithGlobals();
    if (options.debug || options.verbose) diagnostic(JSON.stringify({
      command: [command.parent?.name(), command.name()].join(" "),
      durationMs: Math.round(performance.now() - startedAt),
      exitCode: process.exitCode ?? 0,
      ...(options.debug ? { dryRun: options.dryRun === true, format: options.format, ...timings.get(command),
        processMs: Math.round(performance.now()), session: "direct" } : {}),
    }));
  });
}
