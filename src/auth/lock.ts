import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function removeClaim(file: string): void {
  try { unlinkSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export function tryFileLock(directory: string): (() => void) | undefined {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const name = `${process.pid}-${randomUUID()}.claim`;
  const file = path.join(directory, name);
  const release = () => removeClaim(file);
  const handle = openSync(file, "wx", 0o600);
  closeSync(handle);
  let acquired = false;
  try {
    for (const entry of readdirSync(directory)) {
      if (entry === name) continue;
      const match = /^([1-9]\d*)-[a-f0-9-]+\.claim$/.exec(entry);
      if (!match) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          removeClaim(path.join(directory, entry));
          continue;
        }
      }
      return undefined;
    }
    acquired = true;
    return release;
  } finally {
    if (!acquired) release();
  }
}

export async function withFileLock<Result>(
  directory: string | undefined,
  operation: () => Promise<Result>,
  timeout = 65_000,
): Promise<Result> {
  if (!directory) return operation();
  const end = performance.now() + timeout;
  do {
    const release = tryFileLock(directory);
    if (release) {
      try { return await operation(); }
      finally { release(); }
    }
    await delay(30 + Math.random() * 70);
  } while (performance.now() < end);
  throw new Error("正在由另一个进程更新本地资料，请稍后重试");
}
