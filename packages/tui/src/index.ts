import { agentServer } from "tui/agent";

export * from "./surface.ts";
export * from "./omarchy.ts";
export * from "./theme.ts";
export * from "./layout.ts";
export * from "./tabs.ts";
export * from "./rex.ts";
export * from "./client.ts";
export * from "./primitives.ts";
export * from "./demo.ts";
export * from "./app.ts";
export { createTestApp } from "tui";
export { agentServer, createAgent } from "tui/agent";

export function serveTuiAgentMcp(name = "tui-bridge"): void {
  const prev = process.argv[2];
  process.argv[2] = "mcp";
  const served = agentServer({ name, allow: () => true }).serve();
  if (!served && prev !== undefined) {
    process.argv[2] = prev;
  }
}
