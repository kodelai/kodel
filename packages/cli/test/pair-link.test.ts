/**
 * A `#pair=<code>` link opened in a tab that already shows the page changes only its hash: the top of the page follows
 * the hash, so the pairing screen shows without a reload.
 */
import { describe, expect, test } from "bun:test";
import { pairCodeOf, pairLinkOf } from "../../ui/src/pair-link";

describe("the pairing link", () => {
  test("e2e_pair_link_reads_the_code_of_the_hash_it_is_given", () => {
    expect(pairCodeOf("#pair=AbC_12-x")).toBe("AbC_12-x");
    expect(pairCodeOf("#/runs")).toBeUndefined();
    expect(pairCodeOf("")).toBeUndefined();
    expect(pairCodeOf("#pair=")).toBeUndefined();
  });
});

describe("the link a paired device hands to another one", () => {
  test("emjt_pair_link_is_the_node_address_with_the_code", () => {
    expect(pairLinkOf("http://127.0.0.1:4401", "AbC_12")).toBe(
      "http://127.0.0.1:4401/#pair=AbC_12",
    );
    expect(pairLinkOf("https://box.example:8443/#/node/devices", "x1")).toBe(
      "https://box.example:8443/#pair=x1",
    );
    // the desktop app's own page is no web address: the code is shown alone
    expect(pairLinkOf("tauri://localhost", "x1")).toBeUndefined();
    expect(pairLinkOf(undefined, "x1")).toBeUndefined();
  });
});
