import type { HistoryMcpConfig } from "./session.ts";

export function acpHistoryServers(history?: HistoryMcpConfig) {
  return history ? [{ type: "http", name: history.serverName, url: history.url,
    headers: [{ name: "Authorization", value: `Bearer ${history.token}` }] }] : [];
}

export function historyToolNames(history?: HistoryMcpConfig): string[] {
  return history?.allowedTools.map((name) => `mcp__${history.serverName}__${name}`) ?? [];
}

export function historyUpgradeMessage(cli: string): string {
  return `Update ${cli} to a version that supports Baton’s Streamable HTTP MCP history tools.`;
}

export function historyConfigurationError(error: unknown, cli: string, history?: HistoryMcpConfig): unknown {
  return history && error instanceof Error && /mcpServers|streamable HTTP|unsupported MCP transport/i.test(error.message)
    ? new Error(historyUpgradeMessage(cli), { cause: error }) : error;
}
