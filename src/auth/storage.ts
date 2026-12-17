// 凭据存储抽象 — macOS Keychain（优先） + 文件（兜底）

import { execSync } from "node:child_process";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AuthState } from "../types/index.js";
import { AUTH_FILE } from "../config.js";

// ---- 抽象接口 ----

export interface AuthStorage {
  readonly lockDirectory?: string;
  read(): AuthState | null;
  write(state: AuthState): void;
  delete(): void;
}

// ---- macOS Keychain 实现 ----

const KEYCHAIN_SERVICE = "xiaoshouyi-cli";
const KEYCHAIN_ACCOUNT = "auth";

let _keychainAvailable: boolean | null = null;

function keychainAvailable(): boolean {
  if (_keychainAvailable !== null) return _keychainAvailable;
  try {
    execSync("security -v", { stdio: "ignore" });
    _keychainAvailable = process.platform === "darwin";
  } catch {
    _keychainAvailable = false;
  }
  return _keychainAvailable;
}

export class KeychainStorage implements AuthStorage {
  readonly lockDirectory = `${AUTH_FILE}.lock`;
  read(): AuthState | null {
    if (!keychainAvailable()) return null;
    try {
      const raw = execSync(
        `security find-generic-password -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}" -w`,
        { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (!raw) return null;
      return JSON.parse(raw) as AuthState;
    } catch {
      return null;
    }
  }

  write(state: AuthState): void {
    if (!keychainAvailable()) return;
    const json = JSON.stringify(state);
    // -U (upsert) handles create-or-update, no need for manual delete
    execSync(
      `security add-generic-password -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}" -w - -U`,
      { input: json, stdio: ["pipe", "ignore", "ignore"] }
    );
  }

  delete(): void {
    if (!keychainAvailable()) return;
    try {
      execSync(
        `security delete-generic-password -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}"`,
        { stdio: "ignore" }
      );
    } catch { /* ignore */ }
  }
}

// ---- 文件存储实现（兜底 / CI 环境） ----

export class FileStorage implements AuthStorage {
  constructor(private readonly file = AUTH_FILE) {}

  get lockDirectory(): string { return `${this.file}.lock`; }

  read(): AuthState | null {
    try {
      const handle = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { return JSON.parse(readFileSync(handle, "utf8")) as AuthState; }
      finally { closeSync(handle); }
    } catch {
      return null;
    }
  }

  write(state: AuthState): void {
    const directory = path.dirname(this.file);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${randomUUID()}.tmp`);
    const handle = openSync(temporary, "wx", 0o600);
    try {
      try {
        writeFileSync(handle, JSON.stringify(state));
        fsyncSync(handle);
      } finally { closeSync(handle); }
      renameSync(temporary, this.file);
      if (process.platform !== "win32") {
        const parent = openSync(directory, "r");
        try { fsyncSync(parent); } finally { closeSync(parent); }
      }
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  delete(): void {
    try {
      unlinkSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

// ---- 工厂：优先 Keychain，兜底 File ----

export function createAuthStorage(): AuthStorage {
  if (keychainAvailable()) {
    return new KeychainStorage();
  }
  return new FileStorage();
}
