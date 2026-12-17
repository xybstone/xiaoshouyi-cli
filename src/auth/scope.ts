import { createHash } from "node:crypto";
import { AuthError } from "../api/errors.js";
import { getAuthManager } from "./manager.js";
import { getNeoCrmProvider, type NeoCrmScope } from "./neocrm-provider.js";

function neoScope(identity: Omit<NeoCrmScope, "identityVerified">) {
  return [identity.source, identity.apiBaseUrl, identity.crmBaseUrl, identity.tenantId, identity.subjectId];
}

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export async function offlineAccountScopeHash(): Promise<string> {
  const provider = getNeoCrmProvider();
  if (!provider) return getAuthManager().offlineScopeHash();
  const identity = await provider.localIdentity();
  const override = process.env.XSY_API_BASE_URL;
  if (override && override !== identity.apiBaseUrl && override !== identity.apiBaseUrl + "/")
    throw new AuthError("本地身份与指定的 API 环境不符");
  return digest(neoScope(identity));
}

export async function accountScopeHash(): Promise<string> {
  const manager = getAuthManager();
  const { token, identity } = await manager.getRequestSession();
  if (!token) throw new AuthError("请先登录以确定当前账号的本地数据范围");
  const base = process.env.XSY_API_BASE_URL || manager.getApiBaseUrl();
  if (identity) {
    if (!identity.identityVerified || manager.getApiBaseUrl() !== identity.apiBaseUrl)
      throw new AuthError("登录身份与当前 API 环境不符");
    return digest(neoScope(identity));
  } else if (process.env.XSY_ACCESS_TOKEN) {
    return digest(["env", base, token]);
  } else {
    const tenant = manager.getStatus().tenantId;
    const username = manager.getUsername();
    return digest([
      "stored",
      base,
      tenant,
      username,
      manager.getClientId(),
      tenant && username ? null : token,
    ]);
  }
}
