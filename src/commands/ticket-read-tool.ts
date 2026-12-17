// Keep the launcher's allowlist independent of the command implementation.
const reads = new Map([
  ["search", "tickets_search"], ["get", "tickets_get"], ["batch-get", "tickets_batch_get"],
  ["workflow", "tickets_workflow"], ["timeline", "tickets_timeline"],
]);
export function ticketReadTool(command: string) {
  return reads.get(command);
}
