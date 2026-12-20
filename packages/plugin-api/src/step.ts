import { AGENT_STEP, TOOL_RESULT } from "./markers";
import type { AgentStep, AgentStepHooks, McpContent, Options, ToolResult } from "./types";

/**
 * A kind of step built on Kodel's agent step: the hooks you give, Kodel's defaults for the others. A marker with data:
 * the behaviour lives in the host.
 */
export function agentStep<S = Options, O = Options, A extends string = string>(
  hooks: AgentStepHooks<S, O, A> = {},
): AgentStep<S, O, A> {
  return Object.freeze({ ...hooks, base: "agent" as const, [AGENT_STEP]: true as const });
}

export const isAgentStep = (v: unknown): v is AgentStep =>
  typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[AGENT_STEP] === true;

/** An answer of a tool given as MCP content. */
export function toolResult(r: { content: McpContent[]; isError?: boolean }): ToolResult {
  return {
    [TOOL_RESULT]: true,
    content: r.content,
    ...(r.isError === undefined ? {} : { isError: r.isError }),
  };
}

export const isToolResult = (v: unknown): v is ToolResult =>
  typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[TOOL_RESULT] === true;
