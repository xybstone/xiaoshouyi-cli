import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as secureServer } from "node:https";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import pkg from "../package.json" with { type: "json" };
import { availableTools, invokeTool, type Caller } from "./mcp-runtime.js";
import { createReadinessProbe } from "./mcp-readiness.js";
import { enableMetrics, requestMetrics } from "./api/budget.js";

export interface McpHttpOptions {
  host: string;
  port: number;
  token?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  clients?: Array<Caller & { token: string; tools: string[] }>;
  tls?: { cert: string; key: string };
}
const loopbacks = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_BODY = 1024 * 1024;
const clientSchema = z
  .array(
    z
      .object({
        name: z.string().regex(/^[\w-]{1,64}$/),
        token: z.string().regex(/^[!-~]{32,256}$/),
        tools: z.array(z.string().regex(/^[a-z_]+$/)).min(1),
      })
      .strict(),
  )
  .min(1)
  .max(100);

export function mcpHttpOptions(env: NodeJS.ProcessEnv = process.env): McpHttpOptions {
  const value = env.XSY_MCP_HTTP_PORT || "3333";
  if (!/^\d+$/.test(value)) throw new Error("XSY_MCP_HTTP_PORT 必须为整数");
  const options: McpHttpOptions = {
    host: env.XSY_MCP_HTTP_HOST || "127.0.0.1",
    port: Number(value),
    token: env.XSY_MCP_HTTP_TOKEN || undefined,
    allowedHosts: env.XSY_MCP_HTTP_ALLOWED_HOSTS?.split(",")
      .map((v) => v.trim())
      .filter(Boolean),
    allowedOrigins: env.XSY_MCP_HTTP_ALLOWED_ORIGINS?.split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  };
  if (env.XSY_MCP_HTTP_CLIENTS) {
    try {
      options.clients = clientSchema.parse(JSON.parse(env.XSY_MCP_HTTP_CLIENTS));
    } catch {
      throw new Error("XSY_MCP_HTTP_CLIENTS 配置无效");
    }
  }
  if (env.XSY_MCP_TLS_CERT || env.XSY_MCP_TLS_KEY) {
    if (!env.XSY_MCP_TLS_CERT || !env.XSY_MCP_TLS_KEY) throw new Error("TLS 证书与密钥需成对配置");
    options.tls = { cert: env.XSY_MCP_TLS_CERT, key: env.XSY_MCP_TLS_KEY };
  }
  validateOptions(options);
  return options;
}

function validateOptions(options: McpHttpOptions) {
  if (options.clients) {
    const clients = options.clients;
    if (
      !clientSchema.safeParse(clients).success ||
      options.token ||
      clients.some((client) => client.name === "default") ||
      new Set(clients.map((client) => client.name)).size !== clients.length ||
      new Set(clients.map((client) => client.token)).size !== clients.length
    )
      throw new Error("独立客户端名称和令牌必须唯一，不能与默认令牌并用");
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)
    throw new Error("XSY_MCP_HTTP_PORT 必须在0至65535之间");
  if (!loopbacks.has(options.host)) {
    if (!options.clients && Buffer.byteLength(options.token ?? "") < 32)
      throw new Error("非回环监听需要至少32字节的 XSY_MCP_HTTP_TOKEN");
    if (!options.allowedHosts?.length)
      throw new Error("非回环监听需要 XSY_MCP_HTTP_ALLOWED_HOSTS（域名或IP及端口）");
  }
  for (const authority of options.allowedHosts ?? []) {
    try {
      const url = new URL(`http://${authority}`);
      if (
        url.hostname.includes("*") ||
        url.host !== authority.toLowerCase() ||
        url.pathname !== "/" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error();
    } catch {
      throw new Error("无效 XSY_MCP_HTTP_ALLOWED_HOSTS；须使用明确的主机及端口");
    }
  }
  for (const origin of options.allowedOrigins ?? []) {
    try {
      const url = new URL(origin);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.origin !== origin ||
        url.username ||
        url.password
      )
        throw new Error();
    } catch {
      throw new Error("无效 XSY_MCP_HTTP_ALLOWED_ORIGINS；须使用明确的HTTP origin");
    }
  }
}

function jsonError(res: ServerResponse, status: number, message: string, code = -32000) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }));
}

class BodyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function body(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > MAX_BODY) {
    req.resume();
    throw new BodyError(413, "请求超过1MiB");
  }
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        chunks.length = 0;
        reject(new BodyError(413, "请求超过1MiB"));
      } else chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", () => reject(new BodyError(400, "读取请求失败")));
    req.once("aborted", () => reject(new BodyError(400, "请求已中断")));
  });
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new BodyError(400, "JSON解析失败");
  }
}

function protocolServer(caller: Caller, disconnected: AbortSignal) {
  const server = new Server({ name: "xsy-sales", version: pkg.version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: availableTools(caller) }));
  server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    invokeTool(
      request.params.name,
      request.params.arguments ?? {},
      AbortSignal.any([disconnected, extra.signal]),
      caller,
    ),
  );
  return server;
}

// Stateless Streamable HTTP: each POST has its own SDK transport and SSE reply.
// Tool state and write confirmation remain in the shared service/operation store.
export function createMcpHttpServer(options: McpHttpOptions) {
  validateOptions(options);
  enableMetrics();
  const readiness = createReadinessProbe();
  const callers = (
    options.clients ?? (options.token ? [{ token: options.token, name: "default", tools: undefined }] : [])
  ).map(({ token, ...caller }) => ({
    caller,
    digest: createHash("sha256").update(`Bearer ${token}`).digest(),
  }));
  const listener = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) jsonError(res, 500, "MCP请求处理失败", -32603);
      else res.end();
    });
  };
  const http = options.tls
    ? secureServer(
        { cert: readFileSync(options.tls.cert), key: readFileSync(options.tls.key), minVersion: "TLSv1.2" },
        listener,
      )
    : createServer(listener);
  http.requestTimeout = 60_000;
  http.headersTimeout = 15_000;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const address = http.address();
    const port = address && typeof address !== "string" ? address.port : options.port;
    const defaults = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    const hosts = new Set([
      ...(loopbacks.has(options.host) ? defaults : []),
      ...(options.allowedHosts ?? []).map((v) => v.toLowerCase()),
    ]);
    if (!req.headers.host || !hosts.has(req.headers.host.toLowerCase())) {
      jsonError(res, 403, "Host不在允许范围");
      return;
    }
    const origins = new Set(
      [...hosts]
        .map((host) => `${options.tls ? "https" : "http"}://${host}`)
        .concat(options.allowedOrigins ?? []),
    );
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(origin)) {
      jsonError(res, 403, "Origin不在允许范围");
      return;
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Expose-Headers", "MCP-Session-Id, MCP-Protocol-Version");
    }
    if (req.method === "OPTIONS" && req.url === "/mcp") {
      res
        .writeHead(204, {
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "Content-Type, Authorization, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID",
        })
        .end();
      return;
    }
    let caller: Caller = { name: "default" };
    if (callers.length) {
      const supplied = createHash("sha256")
        .update(req.headers.authorization ?? "")
        .digest();
      const match = callers.find((entry) => timingSafeEqual(supplied, entry.digest));
      if (!match) {
        res.setHeader("WWW-Authenticate", "Bearer");
        jsonError(res, 401, "需要有效的服务访问令牌");
        return;
      }
      caller = match.caller;
    }
    if (req.url === "/ready") {
      if (!callers.length || (caller.tools && !caller.tools.includes("ready"))) {
        jsonError(res, 403, "当前客户端未授权检查 CRM 依赖");
        return;
      }
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        jsonError(res, 405, "CRM 依赖检查只允许 GET");
        return;
      }
      const result = await readiness(caller.name);
      res.writeHead(result.status === "ready" ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.url === "/metrics" && req.method === "GET") {
      if (caller.tools && !caller.tools.includes("metrics")) {
        jsonError(res, 403, "当前客户端未授权读取指标");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(requestMetrics()));
      return;
    }
    if (req.url === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          server: "xsy-sales",
          transport: "streamable-http",
          sessionMode: "stateless",
          version: pkg.version,
        }),
      );
      return;
    }
    if (req.url !== "/mcp") {
      jsonError(res, 404, "接口不存在");
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS");
      jsonError(res, 405, "此无状态MCP端点使用POST请求；响应可为SSE流");
      return;
    }
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      jsonError(res, 415, "Content-Type须为application/json");
      return;
    }
    let parsed: unknown;
    try {
      parsed = await body(req);
    } catch (error) {
      if (error instanceof BodyError && !res.destroyed)
        jsonError(res, error.status, error.message, error.status === 400 ? -32700 : -32000);
      return;
    }
    if (res.destroyed) return;
    const disconnected = new AbortController();
    const server = protocolServer(caller, disconnected.signal);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.once("close", () => {
      disconnected.abort();
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch {
      await server.close().catch(() => {});
      if (!res.headersSent) jsonError(res, 500, "MCP请求处理失败", -32603);
      else res.end();
    }
  }
  return http;
}
