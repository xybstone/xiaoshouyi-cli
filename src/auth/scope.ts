import { createHash } from "node:crypto";
import { AuthError } from "../api/errors.js";
import { getAuthManager } from "./manager.js";

export async function accountScopeHash(): Promise<string> {
  const manager = getAuthManager();
  const { token, identity } = await manager.getRequestSession();
  if (!token) throw new AuthError("请先登录以确定当前账号的本地数据范围");
  const base = process.env.XSY_API_BASE_URL || manager.getApiBaseUrl();
  const hash = createHash("sha256");
  if (identity) {
    if (!identity.identityVerified || manager.getApiBaseUrl() !== identity.apiBaseUrl)
      throw new AuthError("登录身份与当前 API 环境不符");
    hash.update(JSON.stringify([identity.source,identity.apiBaseUrl,identity.crmBaseUrl,identity.tenantId,identity.subjectId]));
  } else if (process.env.XSY_ACCESS_TOKEN) {
    hash.update(JSON.stringify(["env", base, token]));
  } else {
    const tenant = manager.getStatus().tenantId;
    const username = manager.getUsername();
    hash.update(JSON.stringify(["stored", base, tenant, username, manager.getClientId(), tenant && username ? null : token]));
  }
  return hash.digest("hex");
}
