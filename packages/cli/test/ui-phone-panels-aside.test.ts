/** A phone's panels put aside for the chat (‹ Chat): they stay open, and what opens from the centre shows them again. */
import { expect, test } from "bun:test";
import {
  closePanel,
  EMPTY,
  hidePanels,
  openFromMain,
  panelCount,
  panelsOf,
} from "@kodel-ai/ui/panels-model";

const room = 375;
const two = openFromMain(
  openFromMain(EMPTY, { kind: "workspace", id: "session:w1", project: "p" }, {}, room),
  { kind: "screen", id: "browser", project: "p" },
  {},
  room,
);

test("wsbr_panels_put_aside_stay_open_and_come_back_as_they_were", () => {
  const aside = hidePanels(two, true);
  expect(aside.hidden).toBe(true);
  expect(panelCount(aside)).toBe(panelCount(two));
  const back = hidePanels(aside, false);
  expect(back.hidden).toBeUndefined();
  expect(back.cols).toEqual(two.cols);
});

test("wsbr_what_opens_from_the_centre_shows_the_panels_put_aside", () => {
  const aside = hidePanels(two, true);
  const opened = openFromMain(
    aside,
    { kind: "workspace", id: "session:w1", project: "p" },
    {},
    room,
  );
  expect(opened.hidden).toBeUndefined();
  expect(panelCount(opened)).toBe(panelCount(two));
});

test("wsbr_no_panels_are_never_put_aside", () => {
  expect(hidePanels(EMPTY, true).hidden).toBeUndefined();
  const one = panelsOf(two)[0];
  if (one === undefined) throw new Error("no panel");
  expect(panelCount(closePanel(two, one.id))).toBe(panelCount(two) - 1);
});
