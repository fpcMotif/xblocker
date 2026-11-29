import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { DWELL_MS, ReplyRail } from "../../entrypoints/content/rail.ts";
import { appendDiscoverMoreSection, hooks, populateTweetPage } from "../helpers/content-hooks.ts";
import { settleMicrotasks } from "../helpers/timers.ts";
import { resetTestEnvironment, setWindowLocation, storageFake } from "../setup.ts";

const RAIL_SELECTOR = '[data-xb-surface="reply-rail"]';
const handleArb = fc.stringMatching(/^[A-Za-z0-9_]{1,15}$/);
const hostArb = fc.constantFrom("https://x.com", "https://www.x.com");

const statusUrlArb = fc
  .tuple(
    hostArb,
    handleArb,
    fc.bigInt({ min: 1n, max: 10n ** 19n }),
    fc.constantFrom("", "/photo/1", "/analytics", "?s=20"),
  )
  .map(([host, handle, id, suffix]) => ({
    url: `${host}/${handle}/status/${id}${suffix}`,
    status: true,
  }));

const otherUrlArb = fc
  .tuple(
    hostArb,
    handleArb,
    fc.constantFrom("", "/", "/with_replies", "/media", "/likes", "/followers", "?lang=en"),
  )
  .map(([host, handle, suffix]) => ({ url: `${host}/${handle}${suffix}`, status: false }));

const rootUrlArb = fc
  .tuple(
    hostArb,
    fc.constantFrom(
      "/home",
      "/explore",
      "/search?q=x",
      "/notifications",
      "/i/timeline",
      "/settings/account",
    ),
  )
  .map(([host, path]) => ({ url: `${host}${path}`, status: false }));

describe("rail properties", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("3337c22 the reply rail is mounted on status pages and on no other page", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(statusUrlArb, otherUrlArb, rootUrlArb), { minLength: 1, maxLength: 6 }),
        (visits) => {
          setWindowLocation("https://x.com/i/timeline");
          hooks.checkPageAndAddButton();
          for (const visit of visits) {
            setWindowLocation(visit.url);
            hooks.checkPageAndAddButton();
            expect(document.querySelectorAll(RAIL_SELECTOR).length).toBe(visit.status ? 1 : 0);
          }
          setWindowLocation("https://x.com/i/timeline");
          hooks.checkPageAndAddButton();
        },
      ),
      { numRuns: 200 },
    );
  });

  describe("mounted rail", () => {
    let rail: ReplyRail | null = null;

    afterEach(() => {
      rail?.destroy();
      rail = null;
    });

    test("40425be the bulk-button badge counts only genuine replies above Discover more, capped by maxReplies", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.nat({ max: 8 }),
          fc.option(fc.nat({ max: 6 }), { nil: undefined }),
          fc.integer({ min: 1, max: 10 }),
          fc.constantFrom("Discover more", "探索更多"),
          async (replyCount, recommendedCount, maxReplies, heading) => {
            rail?.destroy();
            resetTestEnvironment();
            storageFake.data["settings"] = { maxReplies };
            populateTweetPage(Array.from({ length: replyCount }, (_, index) => `reply_${index}`));
            if (recommendedCount !== undefined) {
              appendDiscoverMoreSection(
                Array.from({ length: recommendedCount }, (_, index) => `rec_${index}`),
                heading,
              );
            }
            rail = new ReplyRail();
            rail.mount();
            await settleMicrotasks();
            rail.refreshReplyCounts();
            await settleMicrotasks();

            const expected = Math.min(replyCount, maxReplies);
            for (const label of ["Block all replies", "Mute all replies"]) {
              const badge = rail.root.querySelector(`[aria-label="${label}"] .xb-count`);
              if (!(badge instanceof HTMLElement)) throw new Error(`${label} has no count chip`);
              expect(badge.textContent).toBe(expected === 0 ? "" : String(expected));
              expect(badge.hidden).toBe(expected === 0);
            }
          },
        ),
        { numRuns: 120 },
      );
    });

    test("2acbd53 one Escape closes one layer and hands rail focus to the puck", () => {
      fc.assert(
        fc.property(
          fc.constantFrom<"modal" | "rail" | "outside" | "none">(
            "modal",
            "rail",
            "outside",
            "none",
          ),
          fc.nat({ max: 3 }),
          fc.nat({ max: 20 }),
          (focusPlace, depth, pick) => {
            rail?.destroy();
            resetTestEnvironment();
            const instance = new ReplyRail();
            instance.mount();
            rail = instance;
            populateTweetPage(["alice"]);
            const reply = document.querySelectorAll('article[data-testid="tweet"]')[1];
            if (!reply) throw new Error("reply missing");
            const move = new MouseEvent("mousemove", { bubbles: true, clientX: 300, clientY: 400 });
            reply.dispatchEvent(move);
            instance.handleMouseMove(move);
            instance.step(100_000);
            instance.step(100_000 + DWELL_MS);
            expect(instance.getState().state).toBe("settled");

            let target: Element = document.body;
            if (focusPlace === "modal") {
              const backdrop = document.createElement("div");
              backdrop.className = "xb-modal-backdrop";
              let parent: HTMLElement = backdrop;
              for (let level = 0; level < depth; level++) {
                const child = document.createElement("div");
                parent.append(child);
                parent = child;
              }
              const input = document.createElement("input");
              parent.append(input);
              document.body.append(backdrop);
              input.focus();
              target = input;
            } else if (focusPlace === "rail") {
              const buttons = Array.from(
                instance.root.querySelectorAll<HTMLButtonElement>("button:not(.xb-puck)"),
              );
              const button = buttons[pick % buttons.length];
              if (!button) throw new Error("rail has no buttons");
              button.focus();
              target = button;
            } else if (focusPlace === "outside") {
              const outside = document.createElement("button");
              document.body.append(outside);
              outside.focus();
              target = outside;
            }
            const focusedBefore = document.activeElement;

            const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
            Object.defineProperty(event, "target", { value: target });
            instance.handleKeydown(event);

            const puck = instance.root.querySelector(".xb-puck");
            if (focusPlace === "modal") {
              expect(instance.getState().state).toBe("settled");
              expect(document.activeElement).toBe(focusedBefore);
            } else if (focusPlace === "rail") {
              expect(instance.getState().state).toBe("collapsed");
              expect(document.activeElement).toBe(puck);
            } else {
              expect(instance.getState().state).toBe("collapsed");
              expect(document.activeElement).toBe(focusedBefore);
            }
          },
        ),
        { numRuns: 120 },
      );
    });
  });
});
