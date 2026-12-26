/**
 * Feedback to the kodel developers in the window (`docs/feedback.md`): what the panel accepts and counts, and the card
 * of an agent's draft, whose buttons are the only thing that sends it.
 */
import { installMiniDom, type MiniElement } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, describe, expect, test } from "bun:test";
import type { FeedbackListView, NodeClient } from "@kodel-ai/node-client";
import { h, render } from "preact";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import {
  FEEDBACK_WINDOW_EVENT,
  FeedbackDraftCard,
  FeedbackPanel,
} from "../../../packages/ui/src/feedback.tsx";
import {
  addFeedbackFiles,
  feedbackCount,
  statusWords,
} from "../../../packages/ui/src/feedback-model.ts";

const DRAFT = {
  id: "fd_0123456789ab",
  type: "bug" as const,
  message: "Approve stays grey",
  by: { role: "manager" as const },
  created_at: "2026-12-26T10:00:00.000Z",
};
const REQUEST = {
  id: "fr_0123456789ab",
  type: "feature" as const,
  title: "A darker theme",
  status: "in_progress",
  unread: 1,
  sent_at: "2026-12-25T10:00:00.000Z",
};

/** Long enough for Preact to run the effects of a render, which it does after a frame. */
const settle = () => new Promise((r) => setTimeout(r, 80));
const root = () => body as unknown as Element;
const button = (words: string): MiniElement | undefined =>
  body.all((e) => e.localName === "button" && e.textContent === words)[0];

function fake(list: Partial<FeedbackListView> = {}, refuse?: string) {
  const calls: unknown[][] = [];
  const state: FeedbackListView = {
    drafts: [DRAFT],
    requests: [],
    sends: ["kodel 0.1.0", "macOS 15"],
    reached: true,
    ...list,
  };
  const api = {
    feedback: async () => ({ ...state }),
    sendFeedback: async (input: unknown) => {
      calls.push(["send", input]);
      if (refuse !== undefined) throw new Error(refuse);
      state.drafts = [];
      return REQUEST;
    },
    discardFeedbackDraft: async (id: string) => {
      calls.push(["discard", id]);
      state.drafts = [];
      return { removed: true };
    },
  };
  return { api: api as unknown as NodeClient, calls };
}

const card = (api: NodeClient) => {
  const show = {
    uri: "ui://kodel/feedback-draft",
    snapshot: { ...DRAFT, by: "manager" },
  };
  render(
    h(
      ClientContext.Provider,
      { value: api },
      h(FeedbackDraftCard, { show, data: {} } as unknown as Parameters<
        typeof FeedbackDraftCard
      >[0]),
    ),
    root(),
  );
};

afterEach(() => render(null, root()));

describe("feedback: the card of a draft", () => {
  test("fdbk_the_card_sends_the_draft_only_when_the_person_presses_send", async () => {
    const { api, calls } = fake();
    card(api);
    await settle();
    expect(calls).toEqual([]);
    expect(body.textContent).toContain("Approve stays grey");
    expect(body.textContent).toContain("kodel 0.1.0 · macOS 15");
    button("Send")?.fire("click");
    await settle();
    expect(calls).toEqual([["send", { type: "bug", message: DRAFT.message, draft: DRAFT.id }]]);
    expect(body.find("uc-done")?.textContent).toBe("Sent");
    expect(button("Send")).toBeUndefined();
  });

  test("fdbk_the_card_discards_and_says_so", async () => {
    const { api, calls } = fake();
    card(api);
    await settle();
    button("Discard")?.fire("click");
    await settle();
    expect(calls).toEqual([["discard", DRAFT.id]]);
    expect(body.find("uc-done")?.textContent).toBe("Discarded");
  });

  test("fdbk_a_failed_send_keeps_the_card_and_says_why", async () => {
    const { api } = fake({}, "Could not reach kodel.ai.");
    card(api);
    await settle();
    button("Send")?.fire("click");
    await settle();
    expect(body.find("fb-problem")?.textContent).toBe("Could not reach kodel.ai.");
    expect(button("Send")).toBeDefined();
  });

  test("fdbk_edit_opens_the_panel_and_sends_nothing", async () => {
    const { api, calls } = fake();
    let opened = 0;
    const real = window.dispatchEvent;
    window.dispatchEvent = (e: Event) => {
      if (e.type === FEEDBACK_WINDOW_EVENT) opened++;
      return true;
    };
    try {
      card(api);
      await settle();
      button("Edit")?.fire("click");
      await settle();
    } finally {
      window.dispatchEvent = real;
    }
    expect(opened).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe("feedback: the panel", () => {
  const panel = (api: NodeClient) =>
    render(h(ClientContext.Provider, { value: api }, h(FeedbackPanel, {})), root());

  test("fdbk_the_list_shows_drafts_new_replies_and_where_a_request_stands", async () => {
    const { api } = fake({ requests: [REQUEST], reached: false });
    panel(api);
    await settle();
    // The Edit of the test before asked for the form of the draft; the list is one step back.
    button("‹ Requests")?.fire("click");
    await settle();
    expect(body.find("fb-draft")?.textContent).toContain("Manager");
    expect(body.find("fb-row")?.textContent).toContain("In progress");
    expect(body.find("fb-row")?.textContent).toContain("New reply");
    expect(body.textContent).toContain("Could not reach kodel.ai.");
  });

  test("fdbk_words_not_sent_stay_with_what_they_were_written_for", async () => {
    const { api } = fake();
    panel(api);
    await settle();
    const area = () =>
      body.all((e) => e.localName === "textarea")[0] as MiniElement & { value: string };
    const back = async () => {
      button("‹ Requests")?.fire("click");
      await settle();
    };
    button("New request")?.fire("click");
    await settle();
    area().value = "a new idea";
    area().fire("input");
    await settle();
    await back();
    button("Edit")?.fire("click");
    await settle();
    expect(area().getAttribute("value")).toBe(DRAFT.message);
    await back();
    button("New request")?.fire("click");
    await settle();
    expect(area().getAttribute("value")).toBe("a new idea");
  });

  test("fdbk_the_form_is_held_while_a_message_is_on_its_way", async () => {
    const { api } = fake();
    let sent = 0;
    Object.assign(api, {
      sendFeedback: () => {
        sent++;
        return new Promise(() => undefined);
      },
    });
    panel(api);
    await settle();
    button("Edit")?.fire("click");
    await settle();
    button("Send")?.fire("click");
    await settle();
    expect(sent).toBe(1);
    const held = (words: string) => button(words)?.hasAttribute("disabled");
    expect(held("Sending…")).toBe(true);
    expect(held("‹ Requests")).toBe(true);
  });

  test("fdbk_an_empty_list_offers_the_first_request", async () => {
    const { api } = fake({ drafts: [] });
    panel(api);
    await settle();
    expect(body.find("fb-empty")).toBeDefined();
    button("New request")?.fire("click");
    await settle();
    expect(body.all((e) => e.localName === "textarea")).toHaveLength(1);
  });
});

describe("feedback: the words and the limits", () => {
  test("fdbk_the_count_is_drafts_and_requests_with_a_new_reply", () => {
    expect(feedbackCount({ drafts: [DRAFT], requests: [REQUEST, { ...REQUEST, unread: 0 }] })).toBe(
      2,
    );
  });

  test("fdbk_an_unknown_status_reads_as_sent", () => {
    expect(statusWords("wontfix").text).toBe("Declined");
    expect(statusWords("on_the_moon").text).toBe("Sent");
    expect(statusWords("constructor").text).toBe("Sent");
  });

  test("fdbk_files_are_limited_by_number_size_and_type", () => {
    const f = (name: string, size = 10) => ({ name, size });
    expect(addFeedbackFiles([], [f("a.PNG"), f("run.log")])).toEqual({
      files: [f("a.PNG"), f("run.log")],
    });
    expect(addFeedbackFiles([], [f("a.exe")])).toMatchObject({ files: [] });
    expect(addFeedbackFiles([], [f("a.png", 11 * 1024 * 1024)]).problem).toContain("10 MB");
    const five = Array.from({ length: 5 }, (_, i) => f(`${i}.txt`));
    expect(addFeedbackFiles(five, [f("6.txt")])).toEqual({ files: five, problem: "Up to 5 files" });
  });
});
