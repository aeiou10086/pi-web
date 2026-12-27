import {
  createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  type ExtensionToolContext, type LoadExtensionsResult, type SessionManager, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { RemoteWorkspace } from "./remote-workspace";
import { remoteSessionOperations } from "./remote-session";
import { refusal } from "./errors";

// These are the only coding tools routed by pi-ssh-remote. In particular, do
// not carry a local PowerShell, search tool, subagent or MCP across a reload.
export const SSH_TOOLS = ["read", "bash", "edit", "write"];
export function remoteToolNames(names: readonly string[]): string[] {
  return names.filter((name) => SSH_TOOLS.includes(name));
}

/** A saved connected:true requests a reconnect; it cannot confirm session_start
 * succeeded. Check pi-ssh-remote's live status (0.1.13) for both tools and `!`. */
export async function liveNativeRemoteTool(
  extensions: LoadExtensionsResult["extensions"], name: string, id: string,
  signal: AbortSignal | undefined, ctx: ExtensionToolContext,
) {
  const ssh = extensions.find((ext) => /(?:^|[/\\])pi-ssh-remote(?:[/\\]|\.[cm]?[jt]s$|$)/.test(ext.path));
  const status = ssh?.tools.get("remote")?.definition;
  const tool = ssh?.tools.get(name)?.definition;
  if (!status || !tool) throw refusal(`SSH ${name} unavailable: pi-ssh-remote is not loaded or lacks this tool`, 409);
  const result = await status.execute(`${id}:status`, { action: "status" }, signal, undefined, ctx);
  const first = result?.content?.[0];
  if (first?.type !== "text" || !/^Connected: .+; tool routing: remote(?:;|$)/.test(first.text)) {
    throw refusal("SSH routing is not active; refusing local execution", 409);
  }
  signal?.throwIfAborted();
  return { tool };
}

export async function liveRemoteTool(
  remote: RemoteWorkspace, manager: SessionManager, extensions: LoadExtensionsResult["extensions"],
  name: string, id: string, signal: AbortSignal | undefined, ctx: ExtensionToolContext,
) {
  const live = await liveNativeRemoteTool(extensions, name, id, signal, ctx);
  return { tool: live.tool, operations: remoteSessionOperations(remote, manager.getEntries()) };
}

/**
 * An SDK allow-list alone is insufficient: if the SSH extension is absent the
 * same names resolve to local builtins. SDK customTools win even on a registry
 * rebuild; reuse pi's schemas and pre-validation normalization, never its local execute.
 * Resolve the live extension again per call (reload replaces its closures).
 */
export function remoteToolOptions(
  remote: RemoteWorkspace | undefined,
  manager: SessionManager,
  extensions: () => LoadExtensionsResult,
  allowed: readonly string[] = SSH_TOOLS,
) {
  const cwd = manager.getCwd();
  const schemas = [createReadToolDefinition(cwd), createBashToolDefinition(cwd), createEditToolDefinition(cwd), createWriteToolDefinition(cwd)];
  const tools = remoteToolNames(allowed);
  const customTools = schemas.filter(({ name }) => tools.includes(name)).map(({ name, label, description, parameters, prepareArguments }): ToolDefinition => ({
    name, label, description, parameters, prepareArguments,
    async execute(id, args, signal, onUpdate, ctx) {
      const { tool } = remote
        ? await liveRemoteTool(remote, manager, extensions().extensions, name, id, signal, ctx)
        : await liveNativeRemoteTool(extensions().extensions, name, id, signal, ctx);
      return tool.execute(id, args, signal, onUpdate, ctx);
    },
  }));
  // pi retains MCP resource tools outside a tools allow-list as well as mcp__*.
  return { tools, customTools, excludeTools: ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"] };
}
