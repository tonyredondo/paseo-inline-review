// During a rolling upgrade the daemon can reject an unregistered method
// before the request reaches the plugin process. Keep other failures intact.
export function missingRpc(error: unknown, method: string) {
  const message = String(error);
  return message.includes("does not contribute RPC " + method) || message.includes("Unknown RPC method: " + method);
}
