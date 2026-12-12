// Reuse the original isolated authentication library; never copy its store.
import { createRequire } from "node:module";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { AuthError, classifyAuthError, type AuthErrorCode } from "../api/errors.js";
import { observeAuth } from "../api/budget.js";
import { CRM_BASE_URL } from "../config.js";
import { threadedContext } from "./neocrm-thread.js";

interface ExpiryInput {
  accessToken: string;
  expiresAt?: unknown;
  expires_at?: unknown;
  obtainedAt?: unknown;
  issuedAt?: unknown;
  issued_at?: unknown;
  expires_in?: unknown;
  expiresIn?: unknown;
  status?: unknown;
}
interface NeoCrmConnection extends ExpiryInput {
  baseUrl: string;
  tenantId?: unknown;
  userId?: unknown;
  clientId?: unknown;
  host?: unknown;
}
interface CredentialStore {
  file: string;
  inspect(): Promise<{ exists: boolean; private: boolean }>;
}
export interface NeoCrmContext {
  thread?: { stopped(): boolean; stop(): void };
  auth: {
    store?: CredentialStore;
    usable?(connection: ExpiryInput): boolean;
    getAccessToken(): Promise<string>;
    getConnection(): Promise<NeoCrmConnection>;
    refreshAfter401(previousToken: string): Promise<unknown>;
  };
  transport: {
    request(options: {
      method: "GET";
      path: "/user/info";
      kind: "identity";
      readOnly: true;
    }): Promise<unknown>;
  };
}
export interface NeoCrmScope {
  source: "neocrm";
  apiBaseUrl: string;
  crmBaseUrl: string;
  tenantId: string;
  subjectId: string;
  identityVerified: true;
}
interface Session extends NeoCrmScope {
  accessToken: string;
}
function rejected(message = "NeoCRM 会话不可用，请在原隔离环境验证登录；没有使用或清除其他账号凭据。", code: AuthErrorCode = "AUTH_UNAVAILABLE"): AuthError {
  return new AuthError(message, code);
}
function origin(value: unknown): string {
  if (typeof value !== "string") throw rejected();
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
      throw rejected();
    return url.origin;
  } catch {
    throw rejected();
  }
}
function identifier(value: unknown): string {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value <= 0)) throw rejected();
  if (!["string", "number"].includes(typeof value) || !/^[A-Za-z0-9_-]{1,128}$/.test(String(value))) throw rejected();
  return String(value);
}
function token(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 65536 || /[\x00-\x20\x7f]/.test(value)) throw rejected();
  return value;
}
function key(scope: NeoCrmScope): string {
  return JSON.stringify([scope.apiBaseUrl, scope.crmBaseUrl, scope.tenantId, scope.subjectId]);
}

// Use the isolated store's own path/owner/symlink checks on every lookup.
// A version is evidence for reuse only when checked before and after loading.
async function generation(store: CredentialStore): Promise<string> {
  const info = await store.inspect();
  if (!info.exists) throw classifyAuthError({ code: "AUTH_REQUIRED" });
  const stat = await lstat(store.file, { bigint: true });
  if (info.private !== true || !stat.isFile() || stat.nlink !== 1n ||
      (stat.mode & 0o477n) !== 0o400n || (process.geteuid && stat.uid !== BigInt(process.geteuid())))
    throw classifyAuthError({ code: "CREDENTIAL_PERMISSIONS" });
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

// Never retain a refresh token or any other fields added by the source library.
function expiryInput(connection: NeoCrmConnection): ExpiryInput {
  const { accessToken, expiresAt, expires_at, obtainedAt, issuedAt, issued_at, expires_in, expiresIn, status } = connection;
  return { accessToken, expiresAt, expires_at, obtainedAt, issuedAt, issued_at, expires_in, expiresIn, status };
}

export class NeoCrmSessionProvider {
  private context?: Promise<NeoCrmContext>;
  private retryDelayMs = 0;
  private generation?: { store: CredentialStore; version: string; readAt: number; expiry: ExpiryInput };
  private pending?: Promise<Session>;
  private refreshing?: Promise<Session>;
  private current?: Session;
  private pinned?: string;
  private clientId?: string;
  private verifiedAt = 0;
  private lastSessionAt = -Infinity;
  constructor(
    private readonly createContext: () => Promise<NeoCrmContext>,
    private readonly now: () => number = Date.now,
    private readonly verifyTtlMs = 60_000,
  ) {}

  private async getContext(): Promise<NeoCrmContext> {
    const current = this.context;
    if (current && (await current).thread?.stopped() && this.context === current) {
      this.invalidate();
      this.context = undefined;
      this.retryDelayMs = 100;
    }
    if (!this.context) {
      this.context = (async () => {
        if (this.retryDelayMs) await delay(this.retryDelayMs);
        const result = await this.createContext();
        this.retryDelayMs = 0;
        return result;
      })().catch(error => {
        // Only the factory failing permits a new factory call. A server 403,
        // timeout or auth failure keeps the selected project and pinned scope.
        this.context = undefined;
        this.retryDelayMs = Math.min((this.retryDelayMs || 50) * 2, 2000);
        throw classifyAuthError(error);
      });
    }
    return this.context;
  }

  close(): void {
    this.invalidate();
    void this.context?.then(context => context.thread?.stop(), () => undefined);
  }

  private invalidate(): void {
    this.current = undefined;
    this.generation = undefined;
    this.verifiedAt = 0;
  }

  // Public status never contains a token; the token is only returned to HTTP.
  scope(): NeoCrmScope | undefined {
    if (!this.current) return undefined;
    const { accessToken: _secret, ...scope } = this.current;
    return scope;
  }

  // Offline snapshot selection must not refresh a token, call the gateway or
  // promote a local identity claim into a verified online session.
  async localIdentity(): Promise<Omit<NeoCrmScope, "identityVerified">> {
    try {
      const context = await this.getContext();
      const connection = await context.auth.getConnection();
      if (connection.status === "REVOKED") throw classifyAuthError({ code: "AUTH_REQUIRED" });
      const { identityVerified: _verified, ...scope } = this.checkConnection(connection);
      return scope;
    } catch (error) { throw classifyAuthError(error); }
  }

  async session(): Promise<Session> {
    const session = await this.readSession("foreground");
    this.lastSessionAt = this.now();
    return session;
  }

  // Only foreground session() advances the activity window. Background checks
  // must not keep their own timer alive or renew an expired grant.
  async preverify(maxIdleMs = Infinity): Promise<void> {
    const cached = this.generation;
    if (!cached || !this.current || this.pending || this.refreshing) return;
    const now = this.now();
    if (now < this.lastSessionAt || now - this.lastSessionAt >= maxIdleMs) return;
    if (now - this.verifiedAt >= this.verifyTtlMs - 10_000) await this.readSession("identity");
    else if (now - cached.readAt >= 25_000) await this.readSession("credentials");
  }

  private async readSession(mode: "foreground" | "credentials" | "identity"): Promise<Session> {
    if (this.refreshing) return this.refreshing;
    if (this.pending) return this.pending;
    this.pending = this.load(mode);
    try {
      return await this.pending;
    } finally {
      this.pending = undefined;
    }
  }

  async refreshAfter401(previousToken?: string): Promise<Session> {
    if (this.refreshing) return this.refreshing;
    const pending = this.pending;
    // Publish one refresh promise before yielding so concurrent 401s share it.
    this.refreshing = (async () => {
      if (pending) await pending;
      const previous = previousToken ?? this.current?.accessToken;
      this.invalidate();
      const context = await this.getContext();
      const connection = await context.auth.getConnection();
      this.checkConnection(connection);
      if (!previous) throw rejected();
      // The original library handles its interprocess lock and stale generation.
      await context.auth.refreshAfter401(token(previous));
      return this.load();
    })().catch(error => {
      this.invalidate();
      throw classifyAuthError(error);
    });
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }

  private checkConnection(connection: NeoCrmConnection): NeoCrmScope {
    const crmBaseUrl = connection.host
      ? origin(`https://${String(connection.host)}`)
      : CRM_BASE_URL;
    const scope: NeoCrmScope = {
      source: "neocrm",
      apiBaseUrl: origin(connection.baseUrl),
      crmBaseUrl,
      tenantId: identifier(connection.tenantId),
      subjectId: identifier(connection.userId),
      identityVerified: true,
    };
    const client = identifier(connection.clientId);
    if ((this.pinned && key(scope) !== this.pinned) || (this.clientId && client !== this.clientId))
      throw classifyAuthError({ code: "AUTH_SCOPE_CHANGED" });
    return scope;
  }

  private async load(mode: "foreground" | "credentials" | "identity" = "foreground"): Promise<Session> {
    const early = mode !== "foreground";
    const started = performance.now();
    let cacheHit = false;
    try {
      const context = await this.getContext();
      const { auth } = context;
      // Older providers without explicit inspection and expiry checks always
      // use the full source read sequence. Never assume a token lifetime.
      const store = auth.usable && auth.store?.inspect && typeof auth.store.file === "string" &&
        path.isAbsolute(auth.store.file) ? auth.store : undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const version = store && await generation(store);
        const now = this.now();
        const cached = this.generation;
        // Background work is only for the original, still usable generation.
        // A foreground call must inspect any replacement and handle renewal.
        if (early && (!cached || store !== cached.store || version !== cached.version || !auth.usable?.(cached.expiry)))
          throw classifyAuthError({ code: "AUTH_REQUIRED" });
        if (!early && cached && store === cached.store && version === cached.version && this.current &&
            now >= cached.readAt && now - cached.readAt < 30_000 &&
            now >= this.verifiedAt && now - this.verifiedAt < this.verifyTtlMs && auth.usable?.(cached.expiry)) {
          cacheHit = true;
          return this.current;
        }
        const legacyToken = !store ? token(await auth.getAccessToken()) : undefined;
        const connection = await auth.getConnection();
        const claimed = this.checkConnection(connection);
        const accessToken = token(connection.accessToken);
        if (legacyToken && legacyToken !== accessToken) continue;
        if (store && !auth.usable?.(connection)) {
          this.invalidate();
          if (attempt || early) throw classifyAuthError({ code: "AUTH_REQUIRED" });
          // The original library re-reads inside its cross-process refresh
          // lock and rechecks the generation before committing credentials.
          await auth.getAccessToken();
          continue;
        }
        const fresh = mode !== "identity" && this.current?.accessToken === accessToken && (!store || cached?.version === version) &&
          now >= this.verifiedAt && now - this.verifiedAt < this.verifyTtlMs;
        if (!fresh) {
          const raw = await context.transport.request({
            method: "GET", path: "/user/info", kind: "identity", readOnly: true,
          });
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw rejected();
          const identity = raw as Record<string, unknown>;
          if (identifier(identity.id) !== claimed.subjectId || identifier(identity.tenantId) !== claimed.tenantId)
            throw classifyAuthError({ code: "AUTH_SCOPE_CHANGED" });
          if (!store) {
            const latest = await auth.getConnection();
            const latestScope = this.checkConnection(latest);
            if (token(latest.accessToken) !== accessToken) continue;
            if (String(latest.clientId) !== String(connection.clientId) || key(latestScope) !== key(claimed))
              throw classifyAuthError({ code: "AUTH_SCOPE_CHANGED" });
          }
        }
        if (store && version) {
          if (await generation(store) !== version || !auth.usable?.(connection)) continue;
          this.generation = { store, version, readAt: now, expiry: expiryInput(connection) };
        }
        if (!fresh) this.verifiedAt = this.now();
        this.pinned ??= key(claimed);
        this.clientId ??= identifier(connection.clientId);
        this.current = Object.freeze({ ...claimed, accessToken });
        return this.current;
      }
      throw rejected();
    } catch (error) {
      this.invalidate();
      throw classifyAuthError(error);
    } finally {
      observeAuth(performance.now() - started, cacheHit);
    }
  }
}

let configuredRoot: string | undefined;
let provider: NeoCrmSessionProvider | undefined;
export function getNeoCrmProvider(): NeoCrmSessionProvider | undefined {
  const project = process.env.XSY_NEOCRM_PROJECT;
  if (!project) {
    if (configuredRoot) throw rejected("不能在运行中切换凭据来源，请重启进程。", "AUTH_SCOPE_CHANGED");
    return undefined;
  }
  if (process.env.XSY_ACCESS_TOKEN) throw rejected("XSY_NEOCRM_PROJECT 与 XSY_ACCESS_TOKEN 只能选择一个凭据来源。");
  let root: string;
  try { root = realpathSync(path.resolve(project)); } catch { throw rejected(); }
  if (configuredRoot && root !== configuredRoot) throw rejected("不能在运行中切换 NeoCRM 隔离项目，请重启进程。", "AUTH_SCOPE_CHANGED");
  if (!provider) {
    configuredRoot = root;
    provider = new NeoCrmSessionProvider(async () => {
      try {
        const packageFile = path.join(root, "package.json");
        const packageStat = lstatSync(packageFile);
        if (!packageStat.isFile() || packageStat.isSymbolicLink() || packageStat.size > 1024 * 1024) throw rejected();
        const manifest = JSON.parse(readFileSync(packageFile, "utf8"));
        if (manifest.name !== "neocrm-cli-test") throw rejected();
        const entry = realpathSync(path.join(root, "src/context.js"));
        const stat = lstatSync(entry, { bigint: true });
        if (!entry.startsWith(`${root}${path.sep}src${path.sep}`) || !stat.isFile()) throw rejected();
        const require = createRequire(path.join(root, "package.json"));
        // The host explicitly selects trusted local source; never use npm's main,
        // execute package scripts, download a module, or accept a path from MCP.
        const module = require(entry) as {
          isolatedPaths?(projectRoot: string): { credentialFile: string };
          createContext(options: { projectRoot: string; offline?: boolean }): Promise<NeoCrmContext>;
        };
        // Official adapter: use its offline constructor for local inspection.
        // Older adapters continue through their original, unmodified context.
        if (typeof module.isolatedPaths === "function") {
          const file = module.isolatedPaths(root).credentialFile;
          const { auth } = await module.createContext({ projectRoot: root, offline: true });
          if (file !== path.join(root, ".home", ".neocrm", "credentials.json") ||
              auth.store?.file !== file || !auth.store.inspect || !auth.usable) throw rejected();
          const version = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
          return await threadedContext(auth, { root, file, version, entry });
        }
        return await module.createContext({ projectRoot: root });
      } catch (error) { throw classifyAuthError(error); }
    });
  }
  return provider;
}

// Clears in-memory test/session objects only; never modifies either auth store.
export function resetNeoCrmProvider(): void {
  provider?.close();
  provider = undefined;
  configuredRoot = undefined;
}
