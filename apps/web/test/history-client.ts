import assert from "node:assert/strict";
import type { HistoryMcpConfig } from "@baton/harness";

export async function historyRequest(config: HistoryMcpConfig, method: string, params?: object) {
  const response = await fetch(config.url, {
    method: "POST", headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).result;
}
