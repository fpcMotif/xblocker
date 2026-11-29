import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { QuickBlock } from "../../entrypoints/content/quick-block.ts";
import { resetTestEnvironment, setDocumentCookie } from "../setup.ts";

const BLOCK_TERMS = ["block", "封鎖", "封锁", "屏蔽"];
const MUTE_TERMS = ["mute", "靜音", "静音"];
const ALL_TERMS = [...BLOCK_TERMS, ...MUTE_TERMS];

function containsTerm(text: string): boolean {
  const lower = text.toLowerCase();
  return ALL_TERMS.some((term) => lower.includes(term));
}

const noiseArb = fc.string({ maxLength: 12 }).filter((text) => !containsTerm(text));

function randomCase(term: string, flips: boolean[]): string {
  return Array.from(term, (char, index) => (flips[index] ? char.toUpperCase() : char)).join("");
}

const actionLabelArb = fc
  .record({
    term: fc.constantFrom(...ALL_TERMS),
    flips: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
    before: noiseArb,
    after: noiseArb,
    where: fc.constantFrom<"text" | "aria">("text", "aria"),
  })
  .map((parts) => ({
    where: parts.where,
    label: `${parts.before}${randomCase(parts.term, parts.flips)}${parts.after}`,
  }))
  .filter((item) => !/^\s*(un|解除|取消)/iu.test(item.label));

type Menu = { testid?: string; role?: string; label?: string; aria?: string };

function clickElement(menu: Menu): void {
  const item = document.createElement("div");
  if (menu.testid) item.setAttribute("data-testid", menu.testid);
  if (menu.role) item.setAttribute("role", menu.role);
  if (menu.aria !== undefined) item.setAttribute("aria-label", menu.aria);
  const inner = document.createElement("span");
  inner.textContent = menu.label ?? "";
  item.append(inner);
  document.body.append(item);
  inner.click();
}

function buildConfirmSheet(): () => number {
  const dialog = document.createElement("div");
  dialog.setAttribute("data-testid", "confirmationSheetDialog");
  const confirm = document.createElement("button");
  confirm.setAttribute("data-testid", "confirmationSheetConfirm");
  let count = 0;
  confirm.addEventListener("click", () => {
    count += 1;
  });
  dialog.append(confirm);
  document.body.append(dialog);
  return () => count;
}

const unrelatedClickArb: fc.Arbitrary<Menu> = fc.oneof(
  fc.record({
    testid: fc.constantFrom(
      "confirmationSheetCancel",
      "deleteTweet",
      "unfollow",
      "logout",
      "caret",
      "reply",
      "like",
    ),
  }),
  fc.record({ role: fc.constant("menuitem"), label: noiseArb }),
  fc.record({ label: noiseArb }),
);

describe("quick-block properties", () => {
  let qb: QuickBlock | null = null;

  beforeEach(() => {
    resetTestEnvironment();
    setDocumentCookie("ct0=csrf-token");
  });

  afterEach(() => {
    qb?.destroy();
    qb = null;
  });

  function mountAutoConfirm(): QuickBlock {
    qb?.destroy();
    resetTestEnvironment();
    qb = new QuickBlock({ mode: "auto-confirm", now: () => 0 });
    qb.mount();
    return qb;
  }

  test("53e4c26 a Block/Mute menu item with no testid arms auto-confirm by its localized label, in any case", () => {
    fc.assert(
      fc.property(actionLabelArb, (item) => {
        const quick = mountAutoConfirm();
        clickElement(
          item.where === "text"
            ? { role: "menuitem", label: item.label }
            : { role: "menuitem", aria: item.label },
        );
        const clicks = buildConfirmSheet();
        quick.scan();
        expect(clicks()).toBe(1);
      }),
      { numRuns: 300 },
    );
  });

  test("53e4c26 a menu item whose label names neither action never arms auto-confirm", () => {
    fc.assert(
      fc.property(noiseArb, noiseArb, (label, aria) => {
        const quick = mountAutoConfirm();
        clickElement({ role: "menuitem", label, aria });
        const clicks = buildConfirmSheet();
        quick.scan();
        expect(clicks()).toBe(0);
      }),
      { numRuns: 300 },
    );
  });

  test("bbf63ec any unrelated click after arming disarms, so a later foreign sheet is never auto-confirmed", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("block", "mute"),
        fc.array(unrelatedClickArb, { minLength: 1, maxLength: 4 }),
        (kind, unrelated) => {
          const quick = mountAutoConfirm();
          clickElement({ testid: kind });
          for (const click of unrelated) clickElement(click);
          const clicks = buildConfirmSheet();
          quick.scan();
          expect(clicks()).toBe(0);
        },
      ),
      { numRuns: 300 },
    );
  });
});
