import { getNeoCrmProvider } from "./auth/neocrm-provider.js";
import { createTicketService } from "./services/ticket.service.js";
import { withTicketReadCache } from "./tickets/metadata-cache.js";

// Startup may contact CRM, so require explicit opt-in. Keep initialize, discovery
// and health independent of CRM availability. Never select an alternate account.
export function startMcpWarmup(namedClients = false): () => void {
  if (process.env.XSY_MCP_PREWARM !== "1" || !process.env.XSY_NEOCRM_PROJECT) return () => {};
  const start = async () => {
    const provider = getNeoCrmProvider();
    if (!provider) return;
    // Named callers must populate their own field caches after authorization.
    if (namedClients || process.env.XSY_TICKET_METADATA_TTL_MS === "0") await provider.session();
    else await withTicketReadCache("default", "tickets_search", {}, () => createTicketService().backend.metadata());
  };
  void start().catch(() => {
    process.stderr.write("MCP 预热未完成，首次调用时将重新检查。\n");
  });
  const timer = setInterval(() => {
    // Background work never extends this two-minute foreground activity window.
    void Promise.resolve().then(() => getNeoCrmProvider()?.preverify(120_000)).catch(() => {});
  }, 5_000);
  timer.unref();
  return () => clearInterval(timer);
}
