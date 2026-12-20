/**
 * The run's pull request card after the second GitHub e2e: a conflict with its base and how its review stands, carried
 * from the code host to the card. The review is counts and names only: the text of a comment never reaches the card.
 */
import { describe, expect, test } from "bun:test";
import { type PullRequest, readPullRequest } from "../src";
import { liveCard, type PullRequestCard } from "../src/plugins";

const SHA = "a".repeat(40);
const PR: PullRequest = {
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  head_sha: SHA,
  head_ref: "kodel/r-1",
  base_ref: "main",
  draft: false,
  state: "open",
  mergeable: false,
};
const CARD: PullRequestCard = {
  repo: "acme/app",
  host: "github.com",
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  state: "open",
  ci: { state: "unknown", total: 0, failing: [], pending: 0 },
  live: false,
};

describe("the pull request card's conflicts and review", () => {
  test("pr_card_a_live_card_says_whether_the_pull_request_merges", () => {
    expect(liveCard(CARD, PR, undefined).mergeable).toBe(false);
    expect(liveCard(CARD, { ...PR, mergeable: null }, undefined).mergeable).toBeNull();
    expect(liveCard(CARD, { ...PR, mergeable: true }, undefined).mergeable).toBe(true);
    // A card the host was not asked for says nothing of it.
    expect(CARD.mergeable).toBeUndefined();
  });

  test("pr_card_the_review_summary_is_read_as_counts_names_and_a_link", () => {
    const read = readPullRequest({
      ...PR,
      reviews: {
        unresolved: 2,
        threads: 5,
        changes_requested_by: ["ann", "bob"],
        url: "https://github.com/acme/app/pull/7/files",
        body: "a comment's text is not part of it",
      },
    });
    expect(read.reviews).toEqual({
      unresolved: 2,
      threads: 5,
      changes_requested_by: ["ann", "bob"],
      url: "https://github.com/acme/app/pull/7/files",
    });
    const card = liveCard(CARD, read, undefined);
    expect(card.reviews).toEqual(read.reviews as never);
    // A later answer without it drops it.
    expect(liveCard(card, PR, undefined).reviews).toBeUndefined();
  });

  test("pr_card_a_review_summary_that_does_not_read_is_left_out_not_the_pull_request", () => {
    const read = readPullRequest({
      ...PR,
      reviews: {
        unresolved: -1,
        threads: 1.5,
        changes_requested_by: ["ok-name", "<script>", "", 7, "x".repeat(101)],
        url: "javascript:alert(1)",
      },
    });
    expect(read.reviews).toEqual({ changes_requested_by: ["ok-name"] });
    expect(readPullRequest({ ...PR, reviews: "many" }).reviews).toBeUndefined();
    expect(readPullRequest({ ...PR, reviews: { unresolved: "2" } }).reviews).toBeUndefined();
    const many = readPullRequest({
      ...PR,
      reviews: { changes_requested_by: Array.from({ length: 30 }, (_, i) => `u${i}`) },
    });
    expect(many.reviews?.changes_requested_by).toHaveLength(20);
  });
});
