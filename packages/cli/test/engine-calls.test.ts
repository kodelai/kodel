/**
 * The calls and subagents the engine adapters report (TASK-PSJR), read from the recorded streams of each engine: a
 * call carries its whole input and output for the holder to keep, a subagent is started and completed once by the
 * id its own words and calls carry as `parent`, and kodel's calls of a subagent still reach the watcher.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineEvent } from "@kodel-ai/local";
import { ClaudeStreamReader, replayClaudeStream } from "../src/claude-sdk";
import { replayCodexStream } from "../src/codex-worker";
import { replayOpencodeStream } from "../src/opencode-worker";

const STREAMS = join(import.meta.dir, "../../../fixtures/engine-streams");
const recorded = (engine: string, version: string, scenario: string) =>
  readFileSync(join(STREAMS, engine, version, `${scenario}.jsonl`), "utf8");

type Of<K extends EngineEvent["type"]> = Extract<EngineEvent, { type: K }>;
const ofType = <K extends EngineEvent["type"]>(events: EngineEvent[], type: K): Of<K>[] =>
  events.filter((e): e is Of<K> => e.type === type);

/** Every subagent started once and completed once, and every event with a `parent` names one of them. */
function expectJoined(events: EngineEvent[]): string[] {
  const started = ofType(events, "subagent.started").map((e) => e.subagent);
  const completed = ofType(events, "subagent.completed").map((e) => e.subagent);
  expect(started.length).toBeGreaterThan(0);
  expect(new Set(started).size).toBe(started.length);
  expect([...completed].sort()).toEqual([...started].sort());
  for (const event of events) {
    const parent = (event as { parent?: string }).parent;
    if (parent !== undefined) expect(started).toContain(parent);
  }
  // a subagent starts before anything of its own
  for (const id of started) {
    const at = events.findIndex((e) => e.type === "subagent.started" && e.subagent === id);
    const first = events.findIndex((e) => (e as { parent?: string }).parent === id);
    if (first >= 0) expect(at).toBeLessThan(first);
  }
  return started;
}

describe("psjr: the calls and subagents of the engines", () => {
  test("psjr_claude_subagent_is_joined_by_its_call_id", () => {
    const replay = replayClaudeStream(recorded("claude", "v2.1.332", "gate"));
    const [agent] = expectJoined(replay.events);
    const call = ofType(replay.events, "tool.started").find((e) => e.name === "Agent");
    expect(agent).toBe(call?.tool);
    expect(ofType(replay.events, "subagent.started")[0]?.title).toBe(
      (call?.input as { description?: string } | undefined)?.description ?? "",
    );
    // the subagent's calls carry its id; kodel's call among them still reaches the watcher
    const inside = ofType(replay.events, "tool.started").filter((e) => e.parent === agent);
    expect(inside.map((e) => e.name)).toContain("mcp__kodel__pipeline_attachment_list");
    expect(replay.subagentKodelCalls).toEqual(["mcp__kodel__pipeline_attachment_list"]);
    // a call's whole input and output go to the holder
    expect(ofType(replay.events, "tool.started").every((e) => e.input !== undefined)).toBe(true);
    expect(ofType(replay.events, "tool.completed").some((e) => (e.output ?? "") !== "")).toBe(true);
  });

  test("psjr_claude_background_subagent_ends_with_its_task", () => {
    const replay = replayClaudeStream(recorded("claude", "v2.1.335", "background"));
    const [agent] = expectJoined(replay.events);
    const done = ofType(replay.events, "subagent.completed")[0];
    // its call returned at once ("launched"); its end is the task's, with the report claude gave
    expect(done).toMatchObject({ subagent: agent, status: "completed" });
    expect(done?.result).toContain("greeting.txt");
    const at = replay.events.indexOf(done as EngineEvent);
    const callDone = replay.events.findIndex(
      (e) => e.type === "tool.completed" && e.tool === agent,
    );
    expect(callDone).toBeLessThan(at);
    // its words are kept, as its own
    expect(
      ofType(replay.events, "message.completed").filter((m) => m.parent === agent).length,
    ).toBeGreaterThan(0);
  });

  test("psjr_claude_subagent_words_stream_with_their_parent", () => {
    const events: EngineEvent[] = [];
    const reader = new ClaudeStreamReader({
      event: (e) => events.push(e),
      native: () => {},
      permission: () => {},
      unknown: () => {},
      respond: () => {},
    });
    const line = (value: unknown) => reader.line(JSON.stringify(value));
    line({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_A",
            name: "Task",
            input: { description: "Dig", prompt: "Look" },
          },
        ],
      },
    });
    line({
      type: "stream_event",
      parent_tool_use_id: "toolu_A",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "dig" } },
    });
    line({
      type: "assistant",
      parent_tool_use_id: "toolu_A",
      message: { role: "assistant", content: [{ type: "text", text: "dug" }] },
    });
    line({
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_A", content: "found it", is_error: true },
        ],
      },
    });
    expect(events).toEqual([
      {
        type: "tool.started",
        tool: "toolu_A",
        name: "Task",
        summary: '{"description":"Dig","prompt":"Look"}',
        input: { description: "Dig", prompt: "Look" },
      },
      { type: "subagent.started", subagent: "toolu_A", title: "Dig", prompt: "Look" },
      { type: "message.delta", text: "dig", parent: "toolu_A" },
      { type: "message.completed", text: "dug", parent: "toolu_A" },
      {
        type: "tool.completed",
        tool: "toolu_A",
        ok: false,
        summary: "found it",
        output: "found it",
      },
      { type: "subagent.completed", subagent: "toolu_A", status: "failed", result: "found it" },
    ]);
  });

  test("psjr_codex_subagent_is_its_thread", () => {
    const replay = replayCodexStream(recorded("codex", "v0.165.0", "gate"));
    const [thread] = expectJoined(replay.events);
    expect(ofType(replay.events, "subagent.started")[0]?.title).toBe("inspect attachments");
    const inside = ofType(replay.events, "tool.started").filter((e) => e.parent === thread);
    expect(inside.map((e) => e.name)).toEqual(["kodel.pipeline_attachment_list"]);
    expect(replay.subagentKodelCalls).toEqual(["kodel.pipeline_attachment_list"]);
    expect(inside[0]?.input).toBeDefined();
    const done = ofType(replay.events, "tool.completed").find((e) => e.parent === thread);
    expect(done?.output).toContain("attachments");
    expect(ofType(replay.events, "subagent.completed")[0]?.result).toContain("attachment");
  });

  test("psjr_opencode_subagent_is_its_child_session", () => {
    const replay = replayOpencodeStream(recorded("opencode", "v2.0.32", "gate"));
    const [child] = expectJoined(replay.events);
    expect(child).toBe("ses_0002");
    expect(ofType(replay.events, "subagent.started")[0]).toMatchObject({
      title: "List run attachments",
    });
    expect(ofType(replay.events, "subagent.started")[0]?.parent).toBeUndefined();
    const inside = ofType(replay.events, "tool.started").filter((e) => e.parent === child);
    expect(inside.map((e) => e.name)).toContain("kodel_pipeline_attachment_list");
    expect(ofType(replay.events, "subagent.completed")[0]?.result).toContain("No attachments");
  });
});
