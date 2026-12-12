import { defineConfig } from "vitest/config";
import { availableParallelism } from "node:os";

export default defineConfig({
  test: {
    // Several suites also spawn real CLI and lock contenders. Avoid launching
    // dozens of simultaneous Vite compilers on high-core shared runners.
    maxWorkers: Math.min(6, availableParallelism()),
    minWorkers: 1,
    // Developer shell credentials must never select a real account in tests.
    // Individual fixtures explicitly install synthetic identities/transports.
    env: {
      XSY_NEOCRM_PROJECT: "",
      XSY_ACCESS_TOKEN: "synthetic-test-token-not-valid",
      XSY_API_BASE_URL: "https://127.0.0.1:1",
      XSY_CRM_COOKIE: "",
      XSY_TICKET_CONTRACTS: "",
      XSY_TICKET_METADATA_TTL_MS: "",
      XSY_TICKET_WRITES: "",
      XSY_TICKET_APPROVAL_SECRET: "",
      XSY_TICKET_STATE_DIR: "",
      XSY_MAX_CONCURRENCY: "",
      XSY_MAX_QUEUE: "",
      XSY_MCP_TOOL_TIMEOUT_MS: "",
      XSY_MCP_MAX_CALLS: "",
      XSY_MCP_MAX_SUBSCRIBERS: "",
      XSY_MCP_MAX_RESULT_BYTES: "",
      XSY_MCP_AUDIT: "",
      XSY_STANDARD_PRICEBOOK_ID: "",
      XSY_QUOTE_BATCH_SIZE: "20",
    },
  },
});
