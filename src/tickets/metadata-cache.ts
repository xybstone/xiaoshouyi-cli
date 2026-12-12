import { AsyncLocalStorage } from "node:async_hooks";
import { abortError, integerSetting, observeTicketMetadata, readSignal } from "../api/budget.js";
import { fail, type TicketMetadata } from "./types.js";

// Only read tools consuming field definitions may opt in. Capability probes,
// prepare, execute, reconciliation and verification always fetch fresh metadata.
const eligible = new Set(["tickets_search", "tickets_get", "tickets_batch_get", "tickets_timeline", "tickets_workflow"]);
type Entry = { key: string; expires: number; value?: TicketMetadata; pending?: Promise<TicketMetadata>; signal?: AbortSignal };
const callers = new AsyncLocalStorage<{ actor: string; entry?: Entry }>();
const entries = new Map<string, Entry>();
const maxCallers = 32;

export async function withTicketReadCache<T>(
  actor: string, name: string, args: Record<string, unknown>, run: () => Promise<T>,
): Promise<T> {
  if (name === "tickets_capabilities" && args.refresh === true) entries.delete(actor);
  if (!eligible.has(name)) return callers.exit(run);
  const scope: { actor: string; entry?: Entry } = { actor };
  try {
    return await callers.run(scope, run);
  } catch (error) {
    // A delayed failure must not evict another identity's newer entry.
    if (!readSignal()?.aborted && scope.entry && entries.get(actor) === scope.entry) entries.delete(actor);
    throw error;
  }
}

export async function readTicketMetadata(
  key: string, load: () => Promise<TicketMetadata>, currentKey: () => Promise<string>,
): Promise<TicketMetadata> {
  const scope = callers.getStore();
  if (!scope) return load();
  const { actor } = scope;
  const ttl = process.env.XSY_TICKET_METADATA_TTL_MS === "0" ? 0 : integerSetting("XSY_TICKET_METADATA_TTL_MS", 30000, 300000);
  if (!ttl) {
    entries.delete(actor);
    return load();
  }
  const signal = readSignal();
  if (signal?.aborted) throw abortError(signal);
  const existing = entries.get(actor);
  if (existing?.key === key && existing.expires > performance.now()) {
    scope.entry = existing;
    if (existing.value) {
      observeTicketMetadata("hit");
      return existing.value;
    }
    if (existing.pending && !existing.signal?.aborted) {
      observeTicketMetadata("joined");
      try {
        return await existing.pending;
      } catch (error) {
        // The leading reader owns its transport signal. A surviving reader
        // can start a new describe if that caller disconnected mid-request.
        if (!existing.signal?.aborted || signal?.aborted) throw error;
        return readTicketMetadata(key, load, currentKey);
      }
    }
  }
  observeTicketMetadata("miss");
  const pending = load().then(async (metadata) => {
    if (signal?.aborted) throw abortError(signal);
    if (await currentKey() !== key) fail("CONTEXT_MISMATCH", "读取工单字段期间身份或凭据已变化，请重新查询");
    return { ...metadata, flags: {} };
  });
  const entry: Entry = { key, signal, expires: performance.now() + ttl, pending };
  scope.entry = entry;
  entries.set(actor, entry);
  if (entries.size > maxCallers) entries.delete(entries.keys().next().value!);
  try {
    const metadata = await pending;
    if (signal?.aborted) throw abortError(signal);
    // Never retain the request's promise/AsyncLocalStorage or permission flags.
    delete entry.pending;
    delete entry.signal;
    entry.value = metadata;
    return metadata;
  } catch (error) {
    if (entries.get(actor) === entry) entries.delete(actor);
    throw error;
  }
}
