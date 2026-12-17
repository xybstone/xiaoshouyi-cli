// Only the approved adapter performs credential decryption, refresh, locking
// and identity transport. Keep its synchronous key derivation off the MCP loop.
import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { realpathSync, lstatSync } from "node:fs";
import path from "node:path";

async function connect() {
  const { root, entry, version } = workerData;
  const current = realpathSync(path.join(root, "src/context.js"));
  const stat = lstatSync(current, { bigint: true });
  if (
    current !== entry ||
    !current.startsWith(`${root}${path.sep}src${path.sep}`) ||
    !stat.isFile() ||
    [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":") !== version
  )
    throw { code: "AUTH_SCOPE_CHANGED" };
  const source = createRequire(entry)(entry);
  const context = await source.createContext({ projectRoot: root });
  if (context.auth.store.file !== workerData.file || context.transport.auth !== context.auth)
    throw { code: "AUTH_SCOPE_CHANGED" };
  return context;
}

async function execute({ auth, transport }, method, previousToken) {
  switch (method) {
    case "ready":
      return;
    case "connection": {
      // Do not clone the entire connection, especially its refresh credentials.
      const {
        accessToken,
        tenantId,
        userId,
        clientId,
        host,
        baseUrl,
        expiresAt,
        expires_at,
        obtainedAt,
        issuedAt,
        issued_at,
        expires_in,
        expiresIn,
        status,
      } = await auth.getConnection();
      return {
        accessToken,
        tenantId,
        userId,
        clientId,
        host,
        baseUrl,
        expiresAt,
        expires_at,
        obtainedAt,
        issuedAt,
        issued_at,
        expires_in,
        expiresIn,
        status,
      };
    }
    case "token":
      return auth.getAccessToken();
    case "refresh":
      await auth.refreshAfter401(previousToken);
      return;
    case "identity": {
      const { id, tenantId } = await transport.request({
        method: "GET",
        path: "/user/info",
        kind: "identity",
        readOnly: true,
      });
      return { id, tenantId };
    }
    default:
      throw { code: "AUTH_UNAVAILABLE" };
  }
}

let opening;
parentPort.on("message", async ({ id, method, previousToken }) => {
  try {
    const context = await (opening ??= connect());
    const result = await execute(context, method, previousToken);
    parentPort.postMessage({ id, result });
  } catch (error) {
    // Source error text, URL and cause never cross the worker boundary.
    const status = error?.response?.status ?? error?.details?.status ?? error?.status;
    const code =
      typeof error?.code === "string" && /^[A-Z_]{1,40}$/.test(error.code) ? error.code : undefined;
    parentPort.postMessage({ id, failure: { code, status: Number.isInteger(status) ? status : undefined } });
  }
});
