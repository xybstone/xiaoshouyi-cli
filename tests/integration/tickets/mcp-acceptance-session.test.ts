import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpAcceptanceSession, runAcceptance, TEST_MARKER } from "../../../scripts/ticket-live-acceptance.mjs";
import { getApiClient, resetApiClient } from "../../../src/api/client.js";
import { invokeTool } from "../../../src/mcp-runtime.js";
import { TicketService } from "../../../src/services/ticket.service.js";
import { CrmTicketBackend } from "../../../src/tickets/backend.js";
import { OperationStore } from "../../../src/tickets/operation-store.js";
import { API_ORIGIN, StatefulSyntheticCrm, syntheticRegistry } from "../../fixtures/tickets/stateful-crm.js";

// Exercise the production MCP handler, approval guard and ledger. Only the
// local transport, CRM and login are synthetic. No subprocess or network I/O.
const injected = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../../../src/services/ticket.service.js", async (original) => ({
  ...await original<typeof import("../../../src/services/ticket.service.js")>(),
  createTicketService: () => injected.service,
}));
vi.mock("../../../src/auth/manager.js", () => ({ getAuthManager: () => ({
  getToken: async () => "synthetic-only", getApiBaseUrl: () => "https://synthetic.invalid",
  getUsername: () => "synthetic-user", getStatus: () => ({ tenantId: "synthetic-tenant" }),
  getSessionIdentity: async () => undefined,
}) }));

const secret = "synthetic-host-signing-secret-32-characters";
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "xsy-session-"));
  vi.stubEnv("XSY_ACCESS_TOKEN", ""); vi.stubEnv("XSY_NEOCRM_PROJECT", "");
  vi.stubEnv("XSY_API_BASE_URL", API_ORIGIN); vi.stubEnv("XSY_TICKET_WRITES", "1");
  vi.stubEnv("XSY_TICKET_APPROVAL_SECRET", secret); resetApiClient();
});
afterEach(() => {
  injected.service = undefined; resetApiClient(); vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const manifest = { version: 1, suite: "session-synthetic", steps: [
  { key: "create", action: "create", input: { name: `${TEST_MARKER} local`, entityType: "2" }, expected: { status: "New" } },
  { key: "submit", action: "submit", input: { reason: "test" }, expected: { status: "Submitted" } },
  { key: "assign", action: "assign", input: { responsibleId: "3" }, expected: { status: "Assigned" } },
] };
function approve(step: { planId: string; fingerprint: string }) {
  const body = Buffer.from(JSON.stringify({ planId: step.planId, fingerprint: step.fingerprint,
    approvedBy: "host", reference: "reviewed", expiresAt: new Date(Date.now() + 60000).toISOString() })).toString("base64url");
  return { mode: "execute", confirm: step.fingerprint, confirmationReference: "reviewed",
    approval: `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}` };
}
function setup() {
  const server = new StatefulSyntheticCrm(), registry = syntheticRegistry();
  // The runner checks the standard create envelope before it adopts an ID.
  registry.get("create").request!.payload = { data: { $ref: "input" } };
  getApiClient().defaults.adapter = config => {
    if (config.url === "/synthetic/actions/create") config.data = JSON.stringify(JSON.parse(config.data).data);
    return server.adapter(config);
  };
  injected.service = new TicketService(new CrmTicketBackend(registry), registry, new OperationStore(path.join(directory, "operations")));
  const options = { output: path.join(directory, "evidence"), manifest };
  const transport = {
    dropped: false, close: vi.fn(),
    callTool: vi.fn(async (input: { name: string; arguments: Record<string, unknown> }) => {
      const result = await invokeTool(input.name, input.arguments, new AbortController().signal);
      if (transport.dropped && input.name === "tickets_execute") throw new Error("MCP disconnected after write");
      return result;
    }),
  };
  const connect = vi.fn(async () => transport);
  const session = createMcpAcceptanceSession({ connect });
  return { server, options, transport, connect, session };
}

describe("常驻 MCP 验收会话", () => {
  it("默认零调用，三次逐笔批准只建立一次连接并回读同一目标", async () => {
    const { server, options, transport, connect, session } = setup();
    const dry = await session.run(options);
    expect(dry.mcpCalls).toBe(0); expect(connect).not.toHaveBeenCalled();
    let report = await session.run({ ...options, mode: "prepare" });
    const signatures = [];
    for (const [index, definition] of manifest.steps.entries()) {
      expect(report.pendingStep).toBe(definition.key);
      const approval = approve(report.steps[index]); signatures.push(approval.approval);
      report = await session.run({ ...options, ...approval });
      expect(server.writes).toHaveLength(index + 1);
      expect(report.cliCalls).toBe(0);
      expect(report.steps[index].outcome).toBe("synthetic_passed");
    }
    expect(report).toMatchObject({ complete: true, liveAcceptancePassed: false, evidenceKind: "synthetic" });
    expect(new Set(server.writes.map((entry) => entry.ticketId)).size).toBe(1);
    expect(connect).toHaveBeenCalledTimes(1);
    // Includes target/provenance guards, three independent approvals and
    // three caller-requested acceptance reads, all over the same transport.
    expect(transport.callTool).toHaveBeenCalledTimes(15);
    expect(transport.callTool.mock.calls.filter(([t]) => t.name === "tickets_execute")).toHaveLength(3);
    const artifacts = readdirSync(options.output).map(file => readFileSync(path.join(options.output, file), "utf8")).join("");
    for (const signature of signatures) expect(artifacts).not.toContain(signature);
    await session.close(); expect(transport.close).toHaveBeenCalledTimes(1);
    await expect(session.run(options)).rejects.toThrow("SESSION_CLOSED");
  }, 15000);
  it("未签名、错误签名和尝试通过 CLI 切换审批通道均不会写入", async () => {
    const { server, options, session } = setup();
    const report = await session.run({ ...options, mode: "prepare" });
    const approval = approve(report.steps[0]);
    await expect(session.run({ ...options, ...approval, approval: undefined })).rejects.toThrow("HOST_APPROVAL_REQUIRED");
    await expect(runAcceptance({ ...options, ...approval }, { invoke: vi.fn() })).rejects.toThrow("MCP_INPUT_WITH_CLI");
    await expect(runAcceptance({ ...options, ...approval, approval: undefined }, { invoke: vi.fn() })).rejects.toThrow("CHECKPOINT_TRANSPORT_MISMATCH");
    const denied = await session.run({ ...options, ...approval, approval: "invalid.signature" });
    expect(denied.steps[0].code).toBe("CONFIRMATION_REQUIRED");
    expect(server.writes).toHaveLength(0);
    await session.close();
  });
  it("写后丢失响应只核对原操作，不重发创建", async () => {
    const { server, options, transport, session } = setup();
    const plan = await session.run({ ...options, mode: "prepare" });
    transport.dropped = true;
    const uncertain = await session.run({ ...options, ...approve(plan.steps[0]) });
    expect(uncertain.steps[0].outcome).toBe("outcome_unknown");
    const recovered = await session.run({ ...options, mode: "reconcile" });
    expect(recovered.steps[0].outcome).toBe("synthetic_passed");
    expect(server.writes).toHaveLength(1);
    expect(transport.callTool.mock.calls.filter(([t]) => t.name === "tickets_execute")).toHaveLength(1);
    await session.close();
  });
});
