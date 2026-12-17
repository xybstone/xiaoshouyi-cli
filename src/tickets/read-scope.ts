import type { ActionContract, RecordData, TicketBackend } from "./types.js";
import type { CrmTicketBackend } from "./backend.js";
import { abortError, readSignal } from "../api/budget.js";

type ReadProtocol = "resource" | "readRequest" | "downloadRequest";
export function supportsRead<K extends ReadProtocol>(backend: TicketBackend, ...protocols: K[]): backend is TicketBackend & Pick<CrmTicketBackend, K> {
  return protocols.every((key) => typeof Reflect.get(backend, key) === "function");
}

// Each public operation gets its own metadata reads. In particular, execute
// starts a new scope rather than reusing the metadata read during prepare.
export function withFreshReads<T>(backend: TicketBackend, operation: () => Promise<T>): Promise<T> {
  return backend.withReadScope ? backend.withReadScope(operation) : operation();
}

type InspectionBackend = TicketBackend & {
  withInspectionRecord?<T>(id: string, contracts: ActionContract[], read: (record: RecordData) => Promise<T>): Promise<T>;
};

export async function withInspectionRecord<T>(backend: InspectionBackend, id: string, contracts: ActionContract[], read: (record: RecordData) => Promise<T>): Promise<T> {
  if (backend.withInspectionRecord) return backend.withInspectionRecord(id, contracts, read);
  return read(await backend.get(id));
}

/** Bound parallel independent reads, preserving their advertised order. */
export async function mapTicketReads<I, R>(items: readonly I[], read: (item: I) => Promise<R>): Promise<R[]> {
  let cursor = 0;
  let stopped = false;
  const results: R[] = [];
  const signal = readSignal();
  const run = async () => {
    while (!stopped && cursor < items.length) {
      if (signal?.aborted) throw abortError(signal);
      const index = cursor++;
      try {
        results[index] = await read(items[index]);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, 4) }, run));
  return results;
}
