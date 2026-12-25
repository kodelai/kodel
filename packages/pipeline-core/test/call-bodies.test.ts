/**
 * The calls of an sdk session's agent (TASK-PSJR): what the feed keeps of a call (its input, the tail of its output,
 * the subagent it is made in), the subagents themselves, and the bodies of the calls kept beside the feed.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CALL_BODY_LIMIT,
  CALL_BODY_VERSION,
  CALL_TEXT_LIMIT,
  callBody,
  callInputText,
  cutCallText,
  decodeCallBody,
  decodeEvent,
  decodeEvents,
  encodeCallBody,
  encodeEvent,
  eventText,
  isCallBodyId,
  maskCallInput,
  maskSecretText,
  SESSION_EVENT_VERSION,
  type SessionEvent,
} from "../src";

const fixtures = join(import.meta.dir, "../../../fixtures/session-formats");
const bodiesDir = join(fixtures, "bodies/v1");
const SECRET = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const BODY = "00000000-0000-7000-8000-0000000000b1";

describe("the calls of an sdk session (TASK-PSJR)", () => {
  test("psjr_call_body_fixtures_decode_and_write_back_as_read", () => {
    const files = readdirSync(bodiesDir).sort();
    expect(files).toEqual([
      "00000000-0000-7000-8000-0000000000b1.json",
      "00000000-0000-7000-8000-0000000000b4.json",
    ]);
    for (const file of files) {
      const text = readFileSync(join(bodiesDir, file), "utf8").replace(/\r\n/g, "\n");
      const raw = JSON.parse(text) as Record<string, unknown>;
      const read = decodeCallBody(raw);
      expect(read.ok, file).toBe(true);
      if (!read.ok) continue;
      expect(`${read.body.id}.json`).toBe(file);
      expect(JSON.parse(encodeCallBody(read.body))).toEqual(raw);
      // a newer `v` is refused with "upgrade kodel"; an unknown key of this one is dropped
      const newer = decodeCallBody({ ...raw, v: CALL_BODY_VERSION + 1 });
      expect(newer).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
      if (!newer.ok) expect(newer.why).toContain("upgrade kodel");
      const later = decodeCallBody({ ...raw, future: 1 });
      expect(later.ok && encodeCallBody(later.body)).toBe(encodeCallBody(read.body));
    }
    // one that does not fit is "cannot read", never a crash
    expect(decodeCallBody({ v: 1, id: BODY })).toMatchObject({ ok: false, code: "CANNOT_READ" });
    expect(decodeCallBody("x")).toMatchObject({ ok: false, code: "CANNOT_READ" });
  });

  test("psjr_call_body_carries_no_credential", () => {
    const body = { v: 1 as const, id: BODY, tool: "t", name: "n" };
    expect(() => encodeCallBody({ ...body, output: `the token ${SECRET}` })).toThrow();
    expect(() => encodeCallBody({ ...body, extra: 1 } as never)).toThrow();
    expect(isCallBodyId(BODY)).toBe(true);
    expect(isCallBodyId("../x")).toBe(false);
    // what the holder writes: masked, redacted, within the cap
    const input = callInputText({ claim_token: "ct-1", deep: [{ password: "p" }], path: SECRET });
    expect(JSON.parse(input ?? "{}")).toMatchObject({
      claim_token: "•••",
      deep: [{ password: "•••" }],
    });
    expect(input).not.toContain(SECRET);
    expect(input).not.toContain("ct-1");
    const kept = callBody({
      id: BODY,
      tool: "t",
      name: "n",
      ...(input === undefined ? {} : { input }),
    });
    expect(() => encodeCallBody(kept)).not.toThrow();
    expect(maskCallInput({ tokens: 3, max_tokens: 4, token_hash: "h" })).toEqual({
      tokens: 3,
      max_tokens: 4,
      token_hash: "h",
    });
    expect(callInputText({})).toBeUndefined();
    expect(callInputText("ls -la")).toBe("ls -la");
  });

  test("psjr_call_texts_are_cut_and_marked", () => {
    const long = `${"a".repeat(CALL_TEXT_LIMIT)}é-tail`;
    const head = cutCallText(long, CALL_TEXT_LIMIT, "head");
    expect(head.truncated).toBe(true);
    expect(head.text.startsWith("aaa")).toBe(true);
    const tail = cutCallText(long, CALL_TEXT_LIMIT, "tail");
    expect(tail.truncated).toBe(true);
    expect(tail.text.endsWith("é-tail")).toBe(true);
    expect(new TextEncoder().encode(tail.text).length).toBeLessThanOrEqual(CALL_TEXT_LIMIT);
    expect(cutCallText("short", CALL_TEXT_LIMIT, "tail")).toEqual({ text: "short" });
    const big = callBody({
      id: BODY,
      tool: "t",
      name: "n",
      input: "i".repeat(CALL_BODY_LIMIT),
      output: "o".repeat(CALL_BODY_LIMIT),
    });
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(encodeCallBody(big))).toBeLessThanOrEqual(CALL_BODY_LIMIT + 1024);
  });

  test("psjr_new_fields_are_optional_and_an_older_reader_skips_them", () => {
    const text = readFileSync(join(fixtures, "v2/events-calls-sdk.jsonl"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    const read = decodeEvents(text);
    if (!read.ok) throw new Error("golden");
    // without the new keys every call event is still a valid event of version 2: an older build's codec, which
    // drops unknown keys, reads them as the calls it knew
    const calls = new Set(["tool.started", "tool.completed", "message.completed"]);
    for (const event of read.events) {
      if (!calls.has(event.type)) continue;
      const { parent, input, output, body, truncated, ...old } = event as Record<string, unknown>;
      expect([parent, input, output, body, truncated].some((v) => v !== undefined)).toBe(true);
      expect(decodeEvent(old).ok).toBe(true);
    }
    // a type a reader does not know is skipped, not fatal: what an older build does with a subagent's lines
    const unknown = decodeEvent({
      v: SESSION_EVENT_VERSION,
      id: BODY,
      seq: 1,
      ts: 1,
      type: "subagent.renamed",
      turn: 1,
    });
    expect(unknown).toMatchObject({ ok: false, code: "SKIP" });
    expect(SESSION_EVENT_VERSION).toBe(2);
    // the input is text: an object is refused on write
    const started = read.events.find((e) => e.type === "tool.started") as SessionEvent;
    expect(() => encodeEvent({ ...started, input: { a: 1 } } as never)).toThrow();
    // the body of an event is the id of a body
    const completed = read.events.find((e) => e.type === "tool.completed") as SessionEvent;
    expect(() => encodeEvent({ ...completed, body: "../x" } as never)).toThrow();
    // the tail of a session reads the subagent's lines
    const lines = read.events.map(eventText).filter((l) => l !== undefined);
    expect(lines).toContain("[subagent] List directory entries started");
    expect(lines).toContain("[subagent] 1 entry.");
    expect(lines).toContain("[subagent] completed: 1 entry.");
  });

  test("psjr_a_secret_named_inside_a_string_of_the_input_is_redacted", () => {
    const command = callInputText({ command: `curl -d '{"api_key":"abcd1234xyzq"}' https://x` });
    expect(command).not.toContain("abcd1234xyzq");
    const content = callInputText({ file_path: "a.json", content: '{"password": "hunter2222"}' });
    expect(content).not.toContain("hunter2222");
  });

  test("psjr_a_value_named_by_a_secret_name_is_masked", () => {
    const env = callInputText({ env: [{ name: "DB_PASSWORD", value: "hunter2222" }] });
    expect(env).not.toContain("hunter2222");
    expect(callInputText({ env: [{ name: "PATH", value: "/usr/bin" }] })).toContain("/usr/bin");
  });

  test("psjr_a_token_in_a_calls_answer_is_masked_plain_or_escaped", () => {
    const plain = maskSecretText('{"ok":true,"claim_token":"c_abcdef","attempt":1}');
    expect(plain).not.toContain("c_abcdef");
    expect(plain).toContain('"attempt":1');
    const escaped = maskSecretText('{"text":"{\\"claim_token\\":\\"c_abcdef\\"}"}');
    expect(escaped).not.toContain("c_abcdef");
    expect(maskSecretText('{"node":{"slug":"impl"}}')).toBe('{"node":{"slug":"impl"}}');
  });
});
