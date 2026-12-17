import { chmodSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { Command, CommanderError } from "commander";
import { getNeoCrmProvider } from "./auth/neocrm-provider.js";
import { tryFileLock } from "./auth/lock.js";
import { formatTicketError, formatTicketResult, registerTicketReads } from "./commands/ticket.js";
import { installCliPolicy, withReadTimings } from "./middleware/cli-policy.js";
import { createTicketService } from "./services/ticket.service.js";
import { withTicketReadCache } from "./tickets/metadata-cache.js";
import { failure, maxReply, maxRequest, readTool, receive, sessionPath, type Reply } from "./cli-session-protocol.js";

const report = (running: boolean): Reply => ({ code: 0, text: JSON.stringify({ running, readOnly: true }) });
const invalid = failure("VALIDATION_FAILED", "本机会话只接受有效的只读工单查询");

async function read(args: string[], signal: AbortSignal): Promise<Reply> {
  const tool = readTool(args);
  if (!tool) return invalid;
  // A fresh parser per invocation, with no write handlers or process-global output.
  let result = invalid;
  let diagnostic = "";
  const program = new Command().name("xsy").exitOverride().configureOutput({
    writeOut: () => {}, writeErr: message => { diagnostic += message; },
  });
  installCliPolicy(program, line => { diagnostic = line; });
  registerTicketReads(program.command("ticket"), async (command, run) => {
    result = await withReadTimings(command, tool, signal, () =>
      withTicketReadCache("local", tool, {}, async () => ({ code: 0 as const, text: formatTicketResult(command, await run()) })));
  });
  try {
    await program.parseAsync(args, { from: "user" });
    return diagnostic ? { ...result, diagnostic } : result;
  } catch (error) {
    if (error instanceof CommanderError) return diagnostic ? { code: 1, text: diagnostic.trimEnd() } : invalid;
    return { code: 1, text: formatTicketError(error) };
  }
}

async function warm(): Promise<Reply> {
  return withTicketReadCache("local", "tickets_search", {}, async () => {
    await createTicketService().backend.metadata();
    return report(true);
  });
}

async function serve() {
  const file = sessionPath(true);
  if (!file) throw new Error();
  const release = tryFileLock(file + ".lock");
  if (!release) throw new Error();
  const reply = (socket: Socket, result: Reply) => {
    if (socket.destroyed) return;
    const data = JSON.stringify(result) + "\n";
    socket.end(Buffer.byteLength(data) <= maxReply ? data : JSON.stringify(failure("RESULT_TOO_LARGE", "请缩小查询范围")) + "\n");
  };
  let active = 0;
  let lastRead = -Infinity;
  async function preheat() {
    const result = await warm();
    lastRead = performance.now();
    return result;
  }
  // Only precheck for a minute after a read or an explicit warm-up. Failure
  // invalidates the session in the provider; foreground reads verify again.
  const maintenance = setInterval(() => {
    if (active || performance.now() - lastRead > 60_000) return;
    void Promise.resolve().then(() => getNeoCrmProvider()?.preverify()).catch(() => {});
  }, 5000);
  maintenance.unref();
  const server = createServer(socket => {
    const controller = new AbortController();
    socket.once("close", () => controller.abort());
    socket.setTimeout(5000);
    void receive(socket, maxRequest).then(async args => {
      if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) return reply(socket, invalid);
      idle.refresh();
      socket.setTimeout(310000);
      if (args.length === 2 && args[0] === "session") {
        if (args[1] === "stop") { reply(socket, report(false)); shutdown(); return; }
        if (args[1] === "status") return reply(socket, report(true));
      }
      if (active >= 16) return reply(socket, failure("BUSY", "本地查询繁忙，请稍后重试"));
      if (readTool(args)) lastRead = performance.now();
      active++;
      try {
        const result = args.length === 2 && args[0] === "session" && args[1] === "start"
          ? await preheat() : await read(args, controller.signal);
        reply(socket, result);
      } finally { active--; }
    }).catch(() => reply(socket, failure("SESSION_UNAVAILABLE", "本机会话读取失败")));
  });
  server.maxConnections = 32;
  const idle = setTimeout(shutdown, 3600000);
  function shutdown() {
    clearInterval(maintenance);
    clearTimeout(idle);
    if (server.listening) server.close(release);
  }
  try {
    await preheat();
    // The exclusive process lock is held throughout the socket lifetime. Only
    // an orphan from a crashed reader can remain here.
    rmSync(file, { force: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(file, () => resolve());
    });
    chmodSync(file, 0o600);
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    process.send!(report(true));
  } catch (error) {
    shutdown(); release(); throw error;
  }
}

if (process.send) {
  process.umask(0o077);
  serve().catch(() => {
    process.send?.(failure("SESSION_UNAVAILABLE", "预热失败，请检查 NeoCRM 登录状态、工单契约和字段读取权限。"));
    process.exitCode = 1;
  });
}
