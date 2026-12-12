import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Developer shell credentials must never select a real account in tests.
    // Individual fixtures explicitly install synthetic identities/transports.
    env: {
      XSY_NEOCRM_PROJECT: "",
      XSY_ACCESS_TOKEN: "synthetic-test-token-not-valid",
      XSY_API_BASE_URL: "https://127.0.0.1:1",
      XSY_CRM_COOKIE: "",
      XSY_TICKET_CONTRACTS: "",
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
