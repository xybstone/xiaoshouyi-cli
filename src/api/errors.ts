// 错误分类

export class XsyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XsyError";
  }
}

// At the credential boundary report only known error codes and our own messages.
// An upstream message, nested cause or URL can contain the full auth request.
const authMessages = {
  AUTH_REQUIRED: "NeoCRM 需要重新登录，请在原隔离环境验证登录状态。",
  FORBIDDEN: "NeoCRM 拒绝了当前账号的访问，请核对接口权限。",
  NETWORK_ERROR: "NeoCRM 身份服务连接失败，请检查网络后重试。",
  REQUEST_TIMEOUT: "NeoCRM 身份服务请求超时，请稍后重试。",
  AUTH_SCOPE_CHANGED: "NeoCRM 账号、租户或环境已变化，请确认账号后重启调用进程并重新准备计划。",
  AUTH_UNAVAILABLE: "NeoCRM 会话暂不可用，请检查原隔离环境后重试。",
  CREDENTIAL_PERMISSIONS: "NeoCRM 私有凭据路径或权限不符合要求，请检查原隔离环境。",
  AUTH_LOCK_TIMEOUT: "NeoCRM 凭据正在由其他进程更新，请稍后重试。",
} as const;
export type AuthErrorCode = keyof typeof authMessages;
export const authErrorCodes = Object.freeze(Object.keys(authMessages) as AuthErrorCode[]);

export class AuthError extends XsyError {
  constructor(message = "认证失败，请先运行: xsy auth login", readonly code: AuthErrorCode = "AUTH_REQUIRED") {
    super(message);
    this.name = "AuthError";
  }
}

export function classifyAuthError(error: unknown): AuthError {
  const source = error && typeof error === "object" ? error as {
    code?: unknown; status?: unknown; response?: { status?: unknown }; details?: { status?: unknown };
  } : {};
  const status = source.response?.status ?? source.details?.status ?? source.status ?? source.code;
  const code = source.code;
  let safe: AuthErrorCode = "AUTH_UNAVAILABLE";
  if (status === 403 || status === "403" || error instanceof PermissionError) safe = "FORBIDDEN";
  else if (status === 401 || status === "401") safe = "AUTH_REQUIRED";
  else if (typeof code === "string" && Object.hasOwn(authMessages, code)) safe = code as AuthErrorCode;
  else if (code === "AUTH_FAILED" || code === "CREDENTIAL_FORMAT") safe = "AUTH_REQUIRED";
  else if (code === "AUTH_CHANGED") safe = "AUTH_SCOPE_CHANGED";
  else if (code === "CREDENTIAL_ACCESS" || code === "FILE_SECURITY_ERROR" || code === "EACCES" || code === "EPERM") safe = "CREDENTIAL_PERMISSIONS";
  else if (code === "ECONNABORTED" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || status === 408 || status === 504) safe = "REQUEST_TIMEOUT";
  else if (code === "ENOTFOUND" || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EAI_AGAIN" || error instanceof NetworkError) safe = "NETWORK_ERROR";
  return new AuthError(authMessages[safe], safe);
}

export class PermissionError extends XsyError {
  constructor(message = "当前账号没有执行此操作的权限") {
    super(message);
    this.name = "PermissionError";
  }
}

/** API 业务错误（code !== 200） */
export class ApiError extends XsyError {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
  }
}

/** 网络错误（超时、DNS、连接中断等） */
export class NetworkError extends XsyError {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

// 从 axios error 中提取用户友好的错误消息
export function classifyError(err: unknown): XsyError {
  if (err instanceof XsyError) return err;

  const anyErr = (err && typeof err === "object" ? err : {}) as Record<string, unknown>;

  // Axios 错误
  if (anyErr.isAxiosError) {
    const response = anyErr.response as Record<string, unknown> | undefined;
    const status = response?.status as number | undefined;

    if (status === 401) {
      return new AuthError();
    }
    if (status === 403) return new PermissionError();

    if (response?.data) {
      const data = response.data as Record<string, unknown>;
      const code = data.code as number;
      const msg = (data.msg || data.message) as string;
      if (code && msg) {
        return new ApiError(code, msg);
      }
    }

    if (anyErr.code === "ECONNABORTED" || anyErr.code === "ETIMEDOUT") {
      return new NetworkError("请求超时");
    }
    if (anyErr.code === "ENOTFOUND" || anyErr.code === "ECONNREFUSED") {
      return new NetworkError("无法连接到服务器");
    }

    return new NetworkError(`网络错误: ${(anyErr.message as string) || "未知"}`);
  }

  // 普通 Error
  if (err instanceof Error) {
    return new XsyError(err.message);
  }

  return new XsyError(String(err));
}
