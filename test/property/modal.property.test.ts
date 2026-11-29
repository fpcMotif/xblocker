import { beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { showWhitelistModal } from "../../entrypoints/content/modal.ts";
import { resetTestEnvironment } from "../setup.ts";

const RESERVED = [
  "explore",
  "home",
  "i",
  "intent",
  "messages",
  "notifications",
  "search",
  "settings",
  "share",
];

const invalidInputArb = fc.oneof(
  fc.constantFrom("", "   ", "@", "@@name"),
  fc.stringMatching(/^[A-Za-z0-9_]{16,24}$/),
  fc
    .tuple(
      fc.stringMatching(/^[A-Za-z0-9_]{0,6}$/),
      fc.constantFrom("-", ".", "!", "a b", "é", "/"),
    )
    .map(([head, bad]) => `${head}${bad}`),
  fc.constantFrom(...RESERVED).map((word) => `@${word.toUpperCase()}`),
);

const validInputArb = fc
  .tuple(
    fc.constantFrom("", "@"),
    fc.stringMatching(/^u[A-Za-z0-9_]{0,14}$/),
    fc.constantFrom("", " ", "  "),
  )
  .map(([at, name, pad]) => `${pad}${at}${name}${pad}`);

function open(): { input: HTMLInputElement; confirm: HTMLButtonElement } {
  showWhitelistModal();
  const input = document.querySelector<HTMLInputElement>("#xb-username-input");
  const confirm = document.querySelector<HTMLButtonElement>(".xb-modal-confirm");
  if (!input || !confirm) throw new Error("whitelist modal did not render");
  return { input, confirm };
}

function describedError(input: HTMLInputElement): HTMLElement | null {
  const id = input.getAttribute("aria-describedby");
  return id ? document.getElementById(id) : null;
}

describe("whitelist modal properties", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("73d0425 an invalid username shows an announced error, and the next edit hides it", () => {
    fc.assert(
      fc.property(invalidInputArb, fc.string({ maxLength: 8 }), (value, edit) => {
        resetTestEnvironment();
        const { input, confirm } = open();
        input.value = value;
        confirm.click();

        const error = describedError(input);
        expect(error?.getAttribute("role")).toBe("alert");
        expect(error?.hidden).toBe(false);
        expect((error?.textContent ?? "").length).toBeGreaterThan(0);
        expect(input.getAttribute("aria-invalid")).toBe("true");

        input.value = edit;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        expect(error?.hidden).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  test("73d0425 a valid username never shows the error", () => {
    fc.assert(
      fc.property(validInputArb, (value) => {
        resetTestEnvironment();
        const { input, confirm } = open();
        input.value = value;
        confirm.click();
        const error = describedError(input);
        expect(error === null || error.hidden).toBe(true);
        expect(input.hasAttribute("aria-invalid")).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});
