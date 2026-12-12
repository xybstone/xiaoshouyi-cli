import { afterEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getNeoCrmProvider, resetNeoCrmProvider } from "../../../src/auth/neocrm-provider.js";

const roots: string[] = [];
afterEach(() => {
  resetNeoCrmProvider();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function prepare() {
  const root = mkdtempSync(path.join(os.tmpdir(), "xsy-thread-"));
  roots.push(root);
  const file = path.join(root, ".home/.neocrm/credentials.json");
  const counter = path.join(root, "events");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "package.json"), '{"name":"neocrm-cli-test"}');
  writeFileSync(
    path.join(root, "src/context.js"),
    `
    const fs = require('node:fs');
    const { isMainThread } = require('node:worker_threads');
    const isolatedPaths = root => ({credentialFile: root + '/.home/.neocrm/credentials.json'});
    async function createContext({projectRoot,offline}) {
      const file = isolatedPaths(projectRoot).credentialFile;
      const log = value => fs.appendFileSync(projectRoot+'/events',value+' ');
      if (Boolean(offline) !== isMainThread) throw Error('secret-incorrect-execution-context');
      log(offline ? 'local' : 'worker');
      const auth = {
        store: {file, inspect: async () => ({exists: true, private: true})},
        usable: c => c.expiresAt > Date.now() + 30000,
        getConnection: async () => {
          if (isMainThread) throw Error('secret-main-thread-decrypt');
          log('decrypt');
          const accessToken = fs.readFileSync(file,'utf8');
          if (accessToken === 'crash') {
            setImmediate(() => { throw Error('secret-fixture-crash') });
            return new Promise(() => {});
          }
          return {accessToken, expiresAt: Date.now()+600000, userId:'user', tenantId:'tenant', clientId:'client',
            baseUrl:'https://synthetic.invalid', refreshToken:'secret', uncloneable:()=>{}};
        },
        refreshAfter401: async previous => {
          if(previous !== 'first') throw Error('secret-invalid-generation');
          log('refresh');
          fs.writeFileSync(file, 'renewed');
        }
      };
      if (offline) return {auth};
      return {auth, transport: {auth, request:async request => {
        log('identity');
        if(request.path !== '/user/info' || !request.readOnly) throw Error('secret-invalid-endpoint');
        if(fs.readFileSync(file,'utf8') === 'deny') throw Object.assign(Error('secret-denied'), {code:'FORBIDDEN'});
        return {id:'user',tenantId:'tenant', private:()=>{}};
      }}};
    }
    module.exports = {isolatedPaths,createContext};
  `,
  );
  const publish = (value: string) => {
    writeFileSync(`${file}.tmp`, value, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  publish("first");
  vi.stubEnv("XSY_ACCESS_TOKEN", "");
  vi.stubEnv("XSY_NEOCRM_PROJECT", root);
  return {
    provider: getNeoCrmProvider()!,
    publish,
    events: () => readFileSync(counter, "utf8").trim().split(" "),
  };
}

it("官方接口的解密、身份核验和原库刷新都在工作线程内，拒绝权限后保留同一个上下文", async () => {
  const s = prepare();
  for (let i = 0; i < 10; i++) await s.provider.session();
  expect(s.events()).toEqual(["local", "worker", "decrypt", "identity"]);
  const renewed = await s.provider.refreshAfter401("first");
  expect(renewed.accessToken).toBe("renewed");
  expect(JSON.stringify(renewed)).not.toContain("secret");
  expect(s.events().filter((event) => event === "refresh")).toHaveLength(1);
  s.publish("deny");
  const error = await s.provider.session().catch((error) => error);
  expect(error.code).toBe("FORBIDDEN");
  expect(error.message + JSON.stringify(error)).not.toContain("secret");
  s.publish("new");
  expect((await s.provider.session()).accessToken).toBe("new");
  expect(s.events().filter((event) => event === "worker")).toHaveLength(1);
});

it("工作线程异常退出不影响主进程，不重放本次请求，后续请求在原项目恢复", async () => {
  const s = prepare();
  s.publish("crash");
  const error = await s.provider.session().catch((error) => error);
  expect(error.code).toBe("AUTH_UNAVAILABLE");
  expect(error.message + JSON.stringify(error)).not.toContain("secret");
  expect(s.events()).toEqual(["local", "worker", "decrypt"]);
  s.publish("restored");
  expect((await s.provider.session()).accessToken).toBe("restored");
  expect(s.events().filter((event) => event === "worker")).toHaveLength(2);
});

it("CLI 单次身份读取后无须手工释放上下文便可退出", async () => {
  const s = prepare();
  const file = path.join(roots[0], "request.ts");
  const provider = path.resolve("src/auth/neocrm-provider.ts");
  writeFileSync(
    file,
    `
    import { getNeoCrmProvider } from ${JSON.stringify(provider)};
    await getNeoCrmProvider().session();
  `,
  );
  const result = await promisify(execFile)(
    process.execPath,
    [path.resolve("node_modules/vite-node/vite-node.mjs"), file],
    {
      timeout: 15_000,
    },
  );
  expect(result.stdout).not.toContain("secret");
  expect(s.events()).toEqual(["local", "worker", "decrypt", "identity"]);
}, 20_000);
