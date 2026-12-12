// Exercise the built launcher over real local sockets, with a synthetic OAuth
// project and an in-memory CRM adapter. No network access or real credentials.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.geteuid) process.exit(0);
const root = mkdtempSync(path.join(tmpdir(), "xsy-reader-test-"));
const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const source = path.join(root, "src");
const events = path.join(root, "events");
const mock = path.join(root, "mock.mjs");
const file = path.join(root, "identity");
const env = { ...process.env, XSY_NEOCRM_PROJECT: root, XSY_CRM_COOKIE: "", XSY_API_BASE_URL: "", XSY_ACCESS_TOKEN: "",
  XSY_TICKET_WRITES: "", XSY_TICKET_APPROVAL_SECRET: "", XSY_TICKET_CONTRACTS: "", XSY_CLI_SESSION: "",
  XSY_TICKET_METADATA_TTL_MS: "300000", NODE_OPTIONS: `--import=${pathToFileURL(mock)}` };
const run = (args, overrides = {}) => promisify(execFile)(process.execPath, [entry, ...args], {
  env: { ...env, ...overrides }, cwd: root, timeout: 30000,
});
const session = async action => JSON.parse((await run(["session", action])).stdout).running;
try {
  mkdirSync(source);
  writeFileSync(file, "original", { mode: 0o600 });
  writeFileSync(path.join(root, "package.json"), '{"name":"neocrm-cli-test"}');
  writeFileSync(path.join(source, "context.js"), `
    const fs = require('node:fs');
    const user = () => fs.readFileSync('identity','utf8');
    exports.createContext = async () => ({ auth: {
      store: { file: ${JSON.stringify(file)}, inspect: async () => ({exists:true,private:true}) },
      usable: () => true,
      getConnection: async () => ({accessToken:'test',userId:user(),tenantId:'tenant',clientId:'client',baseUrl:'https://synthetic.invalid'})
    },transport: {request:async () => ({id:user(),tenantId:'tenant'})}});
  `);
  writeFileSync(mock, `
    import axios from ${JSON.stringify(import.meta.resolve("axios"))};
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { Server } from 'node:net';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function(file, ...args) {
      writeFileSync('socket-path', file);
      return listen.call(this, file, ...args);
    };
    let n = 0;
    axios.defaults.adapter = async config => {
      const describe = config.url.endsWith('/description');
      if (!describe && !config.url.endsWith('/query')) throw Error('unexpected request');
      appendFileSync('events',describe?'M':'Q');
      const data = describe ? {code:200,data:{apiKey:'fieldJob',fields:[{apiKey:'status',enabled:true,type:'String'}]}}
        : {code:200,result:{records:[{id:'1',status:++n}],totalSize:1,count:1}};
      return { data, status:200, statusText:'OK', headers:{}, config };
    };
  `);
  assert.equal(await session("status"), false);
  assert.equal(await session("start"), true);
  assert.equal(await session("status"), true);
  // Exercise the reader directly as well. The launcher is not the security boundary.
  const socketFile = readFileSync(path.join(root, "socket-path"), "utf8");
  const raw = async frame => {
    const socket = createConnection(socketFile);
    socket.write(frame + "\n");
    let response = "";
    for await (const chunk of socket) response += chunk;
    return response;
  };
  const denied = JSON.parse(await raw(JSON.stringify(["ticket", "execute", "synthetic"])));
  assert.equal(denied.code, 1);
  assert.equal(JSON.parse(denied.text).code, "VALIDATION_FAILED");
  assert.equal(await raw("{invalid"), "");
  const args = ["--fields", "id,status", "ticket", "get", "1"];
  const first = await run([...args, "--debug"]);
  const timings = JSON.parse(first.stderr);
  assert.equal(timings.session, "local");
  assert.equal(timings.requests, 1);
  assert.equal(timings.metadataHits, 1);
  assert.ok(timings.authChecks > 0 && timings.authChecks === timings.authCacheHits);
  assert.equal(JSON.parse(first.stdout).result.status, 1);
  const pair = await Promise.all([run(args), run(["ticket", "batch-get", "1", "--fields", "id,status"])]);
  assert.deepEqual([JSON.parse(pair[0].stdout).result.status, JSON.parse(pair[1].stdout).result.records[0].status].sort(), [2, 3]);
  await assert.rejects(run(["ticket", "search", "--size", "101"]), e => JSON.parse(e.stderr).code === "VALIDATION_FAILED");
  await assert.rejects(run(["ticket", "get", "1", "--bogus"]), e => e.code === 1);
  assert.equal(await session("status"), true);
  const other = await run(["session", "status"], { XSY_TICKET_CONTRACTS: path.join(root, "different.json") });
  assert.equal(JSON.parse(other.stdout).running, false);
  assert.equal(readFileSync(events, "utf8"), "MQQQ");
  chmodSync(file, 0o644);
  await assert.rejects(run(args), e => e.code === 1);
  chmodSync(file, 0o600);
  writeFileSync(file, "different");
  await assert.rejects(run(args), e => e.code === 1);
  assert.equal(readFileSync(events, "utf8"), "MQQQ");
  assert.equal(await session("stop"), false);
  const direct = await run([...args, "--debug"]);
  assert.equal(JSON.parse(direct.stderr).session, "direct");
  assert.equal(JSON.parse(direct.stderr).requests, 2);
  assert.equal(JSON.parse(direct.stdout).result.status, 1);
  assert.equal(readFileSync(events, "utf8"), "MQQQMQ");
  assert.equal(await session("status"), false);
  console.log("Local CLI session smoke passed: isolated socket, fresh records, concurrent callers, validation and identity boundaries.");
} finally {
  await session("stop").catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
