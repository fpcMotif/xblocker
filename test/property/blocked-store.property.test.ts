import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { createBlockedStore } from "../../packages/storage/blocked-store.ts";
import { resetTestEnvironment } from "../setup.ts";
import { readFlushed, runInterleaved } from "./harness.ts";

const handleArb = fc.constantFrom("alice", "bob", "carol", "dave");
const kindArb = fc.constantFrom<"block" | "mute">("block", "mute");
const recordArb = fc.record({
  handle: handleArb,
  kind: kindArb,
  withId: fc.boolean(),
  delay: fc.nat({ max: 12 }),
});

function xUserIdFor(handle: string): string {
  return `${handle.length}${handle.charCodeAt(0)}`;
}

describe("blocked-store properties", () => {
  test("d3cc0da concurrent record() calls in one context never lose an update", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(recordArb, { minLength: 1, maxLength: 10 }), async (records) => {
        resetTestEnvironment();
        const store = createBlockedStore();
        const steps = records.map((entry) => ({
          delay: entry.delay,
          start: () =>
            store.record({
              handle: entry.handle,
              kind: entry.kind,
              source: "reply-bar",
              xUserId: xUserIdFor(entry.handle),
            }),
        }));
        await runInterleaved(steps);

        const reader = createBlockedStore();
        const accounts = await readFlushed(() => reader.list());
        const pending = await readFlushed(() => reader.pending());
        for (const handle of new Set(records.map((entry) => entry.handle))) {
          const mine = records.filter((entry) => entry.handle === handle);
          const account = accounts.find((candidate) => candidate.handle === handle);
          expect(account?.blockCount).toBe(mine.filter((entry) => entry.kind === "block").length);
          expect(account?.muteCount).toBe(mine.filter((entry) => entry.kind === "mute").length);
          expect(account?.actions).toHaveLength(mine.length);
        }
        expect(pending).toHaveLength(records.length);
      }),
      { numRuns: 60 },
    );
  });

  test("f47be65 a sync context's markSynced never drops an action another context queued meanwhile", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(recordArb, { minLength: 1, maxLength: 4 }),
        fc.array(recordArb, { minLength: 1, maxLength: 6 }),
        fc.nat({ max: 12 }),
        async (before, during, markDelay) => {
          resetTestEnvironment();
          const content = createBlockedStore();
          const sync = createBlockedStore();
          for (const entry of before) {
            await content.record({
              handle: entry.handle,
              kind: entry.kind,
              source: "reply-bar",
              ...(entry.withId ? { xUserId: xUserIdFor(entry.handle) } : undefined),
            });
          }
          const pushed = (await sync.pending()).map((item) => item.action.actionId);
          expect(pushed).toHaveLength(before.length);

          const recorded: string[] = [];
          const steps = [
            ...during.map((entry) => ({
              delay: entry.delay,
              start: async () => {
                const account = await content.record({
                  handle: entry.handle,
                  kind: entry.kind,
                  source: "reply-bar",
                  ...(entry.withId ? { xUserId: xUserIdFor(entry.handle) } : undefined),
                });
                const last = account.actions.at(-1);
                if (last) recorded.push(last.actionId);
              },
            })),
            { delay: markDelay, start: () => sync.markSynced(pushed) },
          ];
          await runInterleaved(steps);

          const left = await readFlushed(() => sync.pending());
          expect(left.map((item) => item.action.actionId).toSorted()).toEqual(recorded.toSorted());
        },
      ),
      { numRuns: 80 },
    );
  });
});
