import { createConnection } from "node:net";
import { existsSync } from "node:fs";
import { failure, maxReply, maxRequest, readerFile, readTool, receive, sessionPath, type Reply } from "./cli-session-protocol.js";
import pkg from "../package.json" with { type: "json" };

try { process.loadEnvFile(); } catch { /* optional */ }

async function request(file: string, args: string[]): Promise<Reply | undefined> {
  const data = JSON.stringify(args) + "\n";
  if (Buffer.byteLength(data) > maxRequest || !existsSync(file)) return;
  const socket = createConnection(file);
  try {
    const connected = await new Promise<boolean>((resolve, reject) => {
      socket.once("connect", () => resolve(true));
      socket.once("error", (err: NodeJS.ErrnoException) => ["ENOENT", "ECONNREFUSED"].includes(String(err.code)) ? resolve(false) : reject(err));
      socket.setTimeout(5000, () => socket.destroy(new Error("TIMEOUT")));
    });
    if (!connected) return;
    // After dispatch, never retry through another path, even on disconnect.
    socket.setTimeout(310000);
    socket.write(data);
    const result = await receive(socket, maxReply) as Reply;
    if (typeof result?.text !== "string" || ![0, 1].includes(result.code)) throw new Error("INVALID_RESPONSE");
    return result;
  } finally { socket.destroy(); }
}

async function start(): Promise<Reply> {
  const { fork } = await import("node:child_process");
  const child = fork(readerFile, [], {
    detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
    env: { ...process.env, XSY_TICKET_WRITES: "", XSY_TICKET_APPROVAL_SECRET: "", XSY_MCP_HTTP_TOKEN: "", XSY_MCP_HTTP_CLIENTS: "" },
  });
  try {
    return await new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error("TIMEOUT")); }, 60000);
      timer.unref();
      child.once("message", response => { clearTimeout(timer); resolve(response as Reply); });
      child.once("error", reject);
      child.once("exit", () => { clearTimeout(timer); reject(new Error("START_FAILED")); });
    });
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

async function fastPath(args: string[]): Promise<Reply | undefined> {
  if (args.length === 1 && ["--version", "-V"].includes(args[0])) return { code: 0, text: pkg.version };
  const manage = args.length === 2 && args[0] === "session" && ["start", "stop", "status"].includes(args[1]);
  if (!manage && (!readTool(args) || process.env.XSY_CLI_SESSION === "0")) return;
  const file = sessionPath(manage && args[1] === "start");
  if (file) {
    const reply = await request(file, args);
    if (reply) return reply;
    if (manage && args[1] === "start") return start();
  }
  if (manage) return args[1] === "start"
    ? failure("SESSION_UNAVAILABLE", "本机会话需要 Unix 和独立的 XSY_NEOCRM_PROJECT，不能混用其他身份或环境覆盖。")
    : { code: 0, text: JSON.stringify({ running: false }) };
}

const result = await fastPath(process.argv.slice(2)).catch(() => failure("SESSION_UNAVAILABLE", "本机会话不可用，请检查配置或重新启动会话。"));
if (result) {
  process.exitCode = result.code;
  if (result.code) console.error(result.text);
  else console.log(result.text);
  if (result.diagnostic) console.error(JSON.stringify({
    ...JSON.parse(result.diagnostic), session: "local", processMs: Math.round(performance.now()),
  }));
} else {
  // Independent build entry: no eager imports of Commander, Zod or Axios.
  const entry = import.meta.url.endsWith(".ts") ? "./cli-main.ts" : "./cli-main.js";
  await import(entry);
}
