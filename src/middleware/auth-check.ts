// auth-check 中间件 — 在需要认证的命令执行前检查登录状态

import { getAuthManager } from "../auth/manager.js";
import type { Command } from "commander";
import { AuthError, classifyError } from "../api/errors.js";
import { withCliPolicy } from "./cli-policy.js";

export async function requireAuth(): Promise<void> {
  const manager = getAuthManager();
  const token = await manager.getToken();
  if (!token) throw new AuthError("未登录，请先运行: xsy auth login");
}

// 包装一个 action handler，在执行前检查认证
export function withAuth<T extends unknown[]>(
  fn: (...args: T) => void | Promise<void>
): (...args: T) => Promise<void> {
  return async (...args: T) => {
    try {
      const command = args.at(-1) as Command;
      await withCliPolicy(command, async () => {
        await requireAuth();
        await fn(...args);
      });
    } catch (error) {
      const reason = classifyError(error);
      console.error(JSON.stringify({ status: "error", code: reason instanceof AuthError ? reason.code : reason.name, message: reason.message }));
      process.exitCode = 1;
    }
  };
}
