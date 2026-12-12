// Shared by the tiny CLI launcher and the long-running local reader. Keep this
// module free of application imports: the launcher should only load Node builtins.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Socket } from "node:net";
import { ticketReadTool } from "./commands/ticket-read-tool.js";

export const maxRequest = 64 * 1024;
export const maxReply = 8 * 1024 * 1024;
export type Reply = { code: 0 | 1; text: string; diagnostic?: string };
export function failure(code: string, message: string): Reply {
  return { code: 1, text: JSON.stringify({ status: "error", code, message }) };
}
export const readerFile = fileURLToPath(new URL("./cli-session.js", import.meta.url));
export function readTool(args: string[]) {
  if (args.some(arg => ["--help", "-h"].includes(arg))) return;
  let i = 0;
  while (i < args.length && args[i] !== "ticket") {
    if (/^--(fields|format|timeout)$/.test(args[i])) i += 2;
    else if (/^--(fields|format|timeout)=/.test(args[i]) || ["--debug", "--verbose", "-v"].includes(args[i])) i++;
    else return;
  }
  return ticketReadTool(args[i + 1]);
}

// A socket is discoverable only inside this uid's private directory. A rebuild,
// another adapter or a different contract path selects a separate reader.
export function sessionPath(create = false): string | undefined {
  const env = process.env;
  if (!process.geteuid || !env.XSY_NEOCRM_PROJECT || env.XSY_ACCESS_TOKEN || env.XSY_CRM_COOKIE || env.XSY_API_BASE_URL) return;
  const uid = process.geteuid();
  const dir = `/tmp/xsy-reader-${uid}`;
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077) throw new Error("Unsafe session directory");
  const build = statSync(readerFile, { bigint: true });
  const scope = [readerFile, String(build.ino), String(build.ctimeNs), process.version,
    realpathSync(env.XSY_NEOCRM_PROJECT), env.XSY_TICKET_CONTRACTS ? path.resolve(env.XSY_TICKET_CONTRACTS) : "",
    env.XSY_TICKET_METADATA_TTL_MS, env.XSY_MAX_CONCURRENCY, env.XSY_MAX_QUEUE];
  const file = path.join(dir, createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 32) + ".sock");
  const socket = lstatSync(file, { throwIfNoEntry: false });
  if (socket && (!socket.isSocket() || socket.uid !== uid || socket.mode & 0o077)) throw new Error("Unsafe session socket");
  return file;
}

// One newline-delimited JSON frame per connection. No error ever echoes the frame.
export function receive(socket: Socket, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    function fail() { socket.destroy(); reject(new Error("Session connection interrupted")); }
    function data(chunk: Buffer) {
      size += chunk.length;
      if (size > limit) return fail();
      chunks.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline === -1) return;
      if (newline !== chunk.length - 1) return fail();
      socket.off("data", data);
      socket.off("close", fail);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { fail(); }
    }
    socket.on("data", data).once("close", fail).once("error", fail).once("timeout", fail);
  });
}
