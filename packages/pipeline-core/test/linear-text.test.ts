import { describe, expect, test } from "bun:test";
import { limitOf } from "../src/serve/engine-limit";
import { withoutTrailing } from "../src/trailing";

/** Every text of up to `length` characters over `alphabet`. */
function* texts(alphabet: string, length: number): Generator<string> {
  yield "";
  if (length === 0) return;
  for (const rest of texts(alphabet, length - 1)) for (const c of alphabet) yield c + rest;
}

const LONG = 200_000;
/** Far under what the square of `LONG` takes (half a minute), far over what one pass does. */
const QUICK_MS = 2_000;

describe("text from outside is read in one pass", () => {
  test("linear_without_trailing_is_the_expression_it_replaced", () => {
    for (const text of texts("/.x", 6)) {
      expect(withoutTrailing(text, "/")).toBe(text.replace(/\/+$/, ""));
      expect(withoutTrailing(text, ". ")).toBe(text.replace(/[. ]+$/, ""));
    }
  });

  test("linear_a_long_run_in_the_middle_costs_nothing", () => {
    const began = performance.now();
    expect(withoutTrailing(`${"/".repeat(LONG)}x`, "/")).toHaveLength(LONG + 1);
    limitOf(`usage limit reached, try again in${" ".repeat(LONG)}x`, 0);
    limitOf(`usage limit reached ${"0".repeat(LONG)}`, 0);
    expect(performance.now() - began).toBeLessThan(QUICK_MS);
  });

  test("linear_the_time_of_a_limit_is_read_as_before", () => {
    const until = (text: string) => limitOf(`usage limit reached, try again in ${text}`, 0)?.until;
    const both = until("1h 30m");
    expect(both).toBeGreaterThan(0);
    for (const said of ["1h30m", "1 hour, 30 minutes", "1 hour and 30 minutes", "1.5 hours"]) {
      expect(until(said), said).toBe(both as number);
    }
  });
});
