import { beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { ANIMATE_MS, type LiveNumberClock } from "../../entrypoints/lib/live-number.ts";
import { renderPopup } from "../../entrypoints/popup/main.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

type Change = Record<string, { newValue?: unknown }>;
type Listener = (changes: Change, area: string) => void;

function createClock(): { clock: LiveNumberClock; settle: () => void } {
  let frames: FrameRequestCallback[] = [];
  const timeouts = new Map<number, () => void>();
  let nextId = 0;
  let now = 0;
  const clock: LiveNumberClock = {
    requestFrame: (callback) => {
      frames.push(callback);
      nextId += 1;
      return nextId;
    },
    cancelFrame: () => {},
    setTimeout: (callback) => {
      nextId += 1;
      timeouts.set(nextId, callback);
      return nextId;
    },
    clearTimeout: (id) => {
      timeouts.delete(id);
    },
  };
  return {
    clock,
    settle() {
      for (let round = 0; round < 50 && (timeouts.size > 0 || frames.length > 0); round++) {
        const due = [...timeouts.values()];
        timeouts.clear();
        for (const run of due) run();
        const current = frames;
        frames = [];
        now += ANIMATE_MS;
        for (const frame of current) frame(now);
      }
    },
  };
}

const eventArb = fc.oneof(
  fc.record({
    kind: fc.constant("whitelist" as const),
    area: fc.constantFrom("local", "local", "sync"),
    size: fc.option(fc.nat({ max: 40 }), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant("other" as const),
    area: fc.constantFrom("local", "sync"),
    size: fc.constant(undefined),
  }),
);

function handles(size: number): string[] {
  return Array.from({ length: size }, (_, index) => `friend_${index}`);
}

describe("popup properties", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("6ba1be7 while the popup is open, the whitelist card always shows the latest local whitelist size", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat({ max: 30 }),
        fc.array(eventArb, { minLength: 1, maxLength: 8 }),
        async (initial, events) => {
          resetTestEnvironment();
          storageFake.data["whitelist"] = handles(initial);
          const listeners: Listener[] = [];
          const storage: Record<string, unknown> = chrome.storage;
          const originalOnChanged = storage["onChanged"];
          storage["onChanged"] = {
            addListener: (listener: Listener) => listeners.push(listener),
            removeListener: () => {},
          };
          try {
            const { clock, settle } = createClock();
            await renderPopup(document.body, {
              clock,
              probeConfigured: async () => false,
              loadAdapter: async () => {
                throw new Error("the popup must not load the cloud adapter here");
              },
            });
            settle();

            let expected = initial;
            for (const event of events) {
              const change: Change =
                event.kind === "whitelist"
                  ? {
                      whitelist: event.size === undefined ? {} : { newValue: handles(event.size) },
                    }
                  : { settings: { newValue: {} } };
              for (const listener of listeners) listener(change, event.area);
              if (event.kind === "whitelist" && event.area === "local") {
                expected = event.size ?? 0;
              }
            }
            settle();

            const values = Array.from(document.querySelectorAll(".xb-stat-value")).map(
              (node) => node.textContent ?? "",
            );
            expect(values[2]).toBe(String(expected));
          } finally {
            storage["onChanged"] = originalOnChanged;
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
