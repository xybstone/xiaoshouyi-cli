// OAuth2 Password Grant 认证管理器

import axios from "axios";
import { createHash } from "node:crypto";
import { API_BASE_URL, AUTH_BASE_URL, DEFAULT_TIMEOUT, TOKEN_REFRESH_MARGIN } from "../config.js";
import type { AuthState, AuthConfig } from "../types/index.js";
import type { AuthStorage } from "./storage.js";
import { createAuthStorage } from "./storage.js";
import { getNeoCrmProvider, type NeoCrmScope } from "./neocrm-provider.js";
import { AuthError } from "../api/errors.js";
import { tryFileLock, withFileLock } from "./lock.js";

// OAuth2 token 响应体
interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number; // seconds
  tenant_id?: string;
  api_base_url?: string;
}

function validateGrant(data: TokenResponse): void {
  if (!data || typeof data.access_token !== "string" || !data.access_token.trim() ||
      !Number.isSafeInteger(Number(data.expires_in) * 1000) || Number(data.expires_in) <= 0)
    throw new AuthError("认证服务未返回有效的会话");
  if (data.api_base_url) {
    try {
      const url = new URL(data.api_base_url);
      if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
        throw new Error();
    } catch { throw new AuthError("认证服务未返回有效的 API 地址"); }
  }
}

function sameAccount(left: AuthState, right: AuthState): boolean {
  return left.tenantId === right.tenantId && left.username === right.username &&
    left.apiBaseUrl === right.apiBaseUrl && left.clientId === right.clientId;
}

/** 判断错误是否为认证相关（400/401），应 fallthrough；网络等错误应向上抛 */
function isAuthError(err: unknown): boolean {
  if (
    err && typeof err === "object" &&
    "response" in err &&
    typeof (err as Record<string, unknown>).response === "object"
  ) {
    const status = ((err as Record<string, unknown>).response as Record<string, unknown>).status;
    return status === 400 || status === 401;
  }
  return false;
}

export class AuthManager {
  private storage: AuthStorage;
  private state: AuthState | null = null;
  private refreshing?: Promise<void>;

  constructor(storage?: AuthStorage) {
    this.storage = storage ?? createAuthStorage();
    // Selecting an isolated provider must not even read another local account.
    this.state = getNeoCrmProvider() || process.env.XSY_ACCESS_TOKEN ? null : this.storage.read();
  }

  // 是否已登录且 token 未过期
  isAuthenticated(): boolean {
    const provider = getNeoCrmProvider();
    if (provider) return provider.scope()?.identityVerified === true;
    if (!this.state) return false;
    return Date.now() < this.state.expiresAt - TOKEN_REFRESH_MARGIN;
  }

  // 获取有效 access token，必要时自动刷新
  async getToken(): Promise<string | null> {
    const provider = getNeoCrmProvider();
    if (provider) return (await provider.session()).accessToken;
    // 环境变量直通（CI 场景）
    if (process.env.XSY_ACCESS_TOKEN) {
      return process.env.XSY_ACCESS_TOKEN;
    }

    if (!this.state) return null;

    // 未过期直接返回
    if (Date.now() < this.state.expiresAt - TOKEN_REFRESH_MARGIN) {
      return this.state.accessToken;
    }

    // 尝试刷新
    try {
      await this.refresh();
      return this.state?.accessToken ?? null;
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new AuthError("Token 续期失败，已保留本地凭据，请检查登录状态或网络");
    }
  }

  async login(config: AuthConfig): Promise<AuthState> {
    if (getNeoCrmProvider()) throw new AuthError("请在原 NeoCRM 隔离环境登录，或重启进程后选择本项目认证；不会复制登录凭据。");
    return withFileLock(this.storage.lockDirectory, () => this.loginStored(config));
  }

  private async loginStored(config: AuthConfig): Promise<AuthState> {
    const params = new URLSearchParams();
    params.append("grant_type", "password");
    params.append("client_id", config.clientId);
    params.append("client_secret", config.clientSecret);
    params.append("username", config.username);
    params.append("password", config.password);

    const response = await axios.get<TokenResponse>(
      `${AUTH_BASE_URL}/auc/oauth2/token`,
      {
        params,
        timeout: DEFAULT_TIMEOUT,
        maxRedirects: 0,
      }
    );

    const data = response.data;
    validateGrant(data);
    const state: AuthState = {
      accessToken: data.access_token,
      // NOTE: 销售易 Password Grant 通常不返回 refresh_token
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      apiBaseUrl: data.api_base_url || API_BASE_URL,
      tenantId: data.tenant_id,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      // 存储 username/password 用于 refresh_token 不可用时的 fallback 重登录
      // 这些凭据以 0o600 权限持久化在本地文件或 Keychain 中，等同于明文存储
      username: config.username,
      password: config.password,
      rawPassword: config.rawPassword,
      securityToken: config.securityToken,
    };

    this.storage.write(state);
    this.state = state;
    return state;
  }

  async refresh(previousToken?: string): Promise<void> {
    const provider = getNeoCrmProvider();
    if (provider) {
      await provider.refreshAfter401(previousToken);
      return;
    }
    if (process.env.XSY_ACCESS_TOKEN)
      throw new AuthError("环境 Token 不能自动刷新；未使用其他本地账号凭据。");
    if (this.refreshing) return this.refreshing;
    const previous = this.state;
    if (!previous) throw new AuthError();
    if (previousToken && previousToken !== previous.accessToken && this.isAuthenticated()) return;
    this.refreshing = withFileLock(this.storage.lockDirectory, async () => {
      const stored = this.storage.read();
      if (!stored || !sameAccount(previous, stored) || this.state !== previous)
        throw new AuthError("本地登录账号已变化，请重新确认身份");
      this.state = stored;
      // Some grants extend the same bearer value. Check the expiry generation too.
      if ((stored.accessToken !== previous.accessToken || stored.expiresAt > previous.expiresAt) && this.isAuthenticated()) return;
      await this.refreshStored();
    });
    try { await this.refreshing; }
    finally { this.refreshing = undefined; }
  }

  private async refreshStored(): Promise<void> {
    // 阶段 1：尝试 refresh_token grant
    if (this.state?.refreshToken) {
      try {
        await this.refreshWithGrant("refresh_token", { refresh_token: this.state.refreshToken });
        return;
      } catch (err) {
        // 仅在认证错误（400/401）时 fallthrough，网络/超时等直接抛出
        if (!isAuthError(err)) throw err;
      }
    }

    // 阶段 2：fallback — 用存储的 username/password 重新走 password grant
    const { username, password } = this.state ?? {};
    if (username && password) {
      await this.refreshWithGrant("password", { username, password });
      return;
    }

    throw new Error("No valid credential to refresh token");
  }

  private async refreshWithGrant(
    grantType: string,
    extraParams: Record<string, string>,
  ): Promise<void> {
    const s = this.state;
    if (!s) throw new Error("No auth state");

    const params = new URLSearchParams();
    params.append("grant_type", grantType);
    params.append("client_id", s.clientId);
    params.append("client_secret", s.clientSecret);
    for (const [key, value] of Object.entries(extraParams)) {
      params.append(key, value);
    }

    const response = await axios.get<TokenResponse>(
      `${AUTH_BASE_URL}/auc/oauth2/token`,
      { params, timeout: DEFAULT_TIMEOUT, maxRedirects: 0 }
    );

    const data = response.data;
    validateGrant(data);
    const current = this.storage.read();
    if (!current || this.state !== s || !sameAccount(current, s) ||
        current.accessToken !== s.accessToken || current.refreshToken !== s.refreshToken || current.expiresAt !== s.expiresAt ||
        current.clientSecret !== s.clientSecret || current.password !== s.password ||
        current.rawPassword !== s.rawPassword || current.securityToken !== s.securityToken ||
        (s.tenantId && data.tenant_id && String(s.tenantId) !== String(data.tenant_id)) ||
        (data.api_base_url && new URL(data.api_base_url).origin !== new URL(s.apiBaseUrl).origin))
      throw new AuthError("刷新期间账号、环境或凭据发生变化，未覆盖本地登录");
    const state = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || s.refreshToken,
      expiresAt: Date.now() + data.expires_in * 1000,
      apiBaseUrl: data.api_base_url || s.apiBaseUrl,
      tenantId: data.tenant_id ?? s.tenantId,
      clientId: s.clientId,
      clientSecret: s.clientSecret,
      username: s.username,
      password: s.password,
      rawPassword: s.rawPassword,
      securityToken: s.securityToken,
    };
    this.storage.write(state);
    this.state = state;
  }

  getApiBaseUrl(): string {
    const provider = getNeoCrmProvider();
    if (provider) {
      const base = provider.scope()?.apiBaseUrl;
      if (!base) throw new AuthError("请先读取并验证 NeoCRM 会话。");
      if (process.env.XSY_API_BASE_URL) {
        try {
          const url = new URL(process.env.XSY_API_BASE_URL);
          if (url.origin !== base || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
            throw new Error();
        } catch {
          throw new AuthError("XSY_API_BASE_URL 与 NeoCRM 会话环境不符；未发送请求。");
        }
      }
      return base;
    }
    return this.state?.apiBaseUrl ?? API_BASE_URL;
  }

  async getSessionIdentity(): Promise<NeoCrmScope | undefined> {
    const provider = getNeoCrmProvider();
    if (!provider) return undefined;
    const { accessToken: _secret, ...scope } = await provider.session();
    return scope;
  }

  // A caller that needs both values must use one original-provider read. This
  // is an atomic projection, not a token cache or a replacement for HTTP auth.
  async getRequestSession(): Promise<{ token: string | null; identity: NeoCrmScope | undefined }> {
    const provider = getNeoCrmProvider();
    if (!provider) return { token: await this.getToken(), identity: undefined };
    const session = await provider.session();
    return {
      token: session.accessToken,
      identity: {
        source: session.source,
        apiBaseUrl: session.apiBaseUrl,
        crmBaseUrl: session.crmBaseUrl,
        tenantId: session.tenantId,
        subjectId: session.subjectId,
        identityVerified: session.identityVerified,
      },
    };
  }

  getStatus(): {
    authenticated: boolean;
    tenantId?: string;
    expiresAt?: number;
    hasRefreshToken: boolean;
    hasCredentialsForRelogin: boolean;
    canAutoRefreshCrmCookie: boolean;
  } {
    const provider = getNeoCrmProvider();
    if (provider) return {
      authenticated: provider.scope()?.identityVerified === true,
      tenantId: provider.scope()?.tenantId,
      hasRefreshToken: false,
      hasCredentialsForRelogin: false,
      canAutoRefreshCrmCookie: false,
    };
    if (!this.state) {
      return { authenticated: false, hasRefreshToken: false, hasCredentialsForRelogin: false, canAutoRefreshCrmCookie: false };
    }
    return {
      authenticated: this.isAuthenticated(),
      tenantId: this.state.tenantId,
      expiresAt: this.state.expiresAt,
      hasRefreshToken: !!this.state.refreshToken,
      hasCredentialsForRelogin: !!(this.state.username && this.state.password),
      canAutoRefreshCrmCookie: !!(this.state.username && this.state.rawPassword),
    };
  }

  /** 获取用户名（用于 CRM 登录） */
  getUsername(): string | undefined {
    if (getNeoCrmProvider()) return undefined;
    return this.state?.username;
  }

  getClientId(): string | undefined {
    return this.state?.clientId;
  }

  // Resolve the same local scope even when the grant has expired. Never refresh here.
  offlineScopeHash(): string {
    const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    const base = process.env.XSY_API_BASE_URL || this.getApiBaseUrl();
    if (process.env.XSY_ACCESS_TOKEN) return hash(["env", base, process.env.XSY_ACCESS_TOKEN]);
    if (!this.state?.accessToken) throw new AuthError("没有已绑定的本地登录身份");
    const { tenantId, username, clientId, accessToken } = this.state;
    return hash(["stored", base, tenantId, username, clientId, tenantId && username ? null : accessToken]);
  }

  /** 获取原始密码（不含安全令牌，用于 CRM 登录） */
  getRawPassword(): string | undefined {
    if (getNeoCrmProvider()) return undefined;
    return this.state?.rawPassword;
  }

  logout(): void {
    if (getNeoCrmProvider()) throw new AuthError("请在原 NeoCRM 隔离环境登出；没有删除本项目或源项目凭据。");
    const directory = this.storage.lockDirectory;
    const release = directory && tryFileLock(directory);
    if (directory && !release) throw new AuthError("登录资料正在更新，请稍后再登出");
    try {
      this.storage.delete();
      this.state = null;
    } finally { if (release) release(); }
  }

  // 强制重置（清除存储 + 重置内存状态）
  reset(): void {
    this.logout();
  }
}

// 全局单例
let instance: AuthManager | null = null;

export function getAuthManager(): AuthManager {
  if (!instance) {
    instance = new AuthManager();
  }
  return instance;
}
