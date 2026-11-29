import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { createWhitelistStore } from "../../packages/storage/whitelist-store.ts";
import { resetTestEnvironment } from "../setup.ts";
import { readFlushed, runInterleaved } from "./harness.ts";

const handleArb = fc.stringMatching(/^u_[a-z0-9_]{0,9}$/);

describe("whitelist-store properties", () => {
  test("f47be65 a sync context's markWhitelistSynced never drops a change another context queued meanwhile", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(handleArb, { minLength: 2, maxLength: 9 }),
        fc.nat({ max: 8 }),
        fc.array(fc.nat({ max: 12 }), { minLength: 9, maxLength: 9 }),
        fc.nat({ max: 12 }),
        async (handles, split, delays, markDelay) => {
          resetTestEnvironment();
          const cut = 1 + (split % (handles.length - 1));
          const before = handles.slice(0, cut);
          const during = handles.slice(cut);
          const content = createWhitelistStore();
          const sync = createWhitelistStore();
          for (const handle of before) {
            expect(await content.addToWhitelist(handle)).toBe("added");
          }
          const pushed = (await sync.pendingWhitelistOutbox()).map((item) => item.actionId);
          expect(pushed).toHaveLength(before.length);

          const steps = [
            ...during.map((handle, index) => ({
              delay: delays[index] ?? 0,
              start: () => content.addToWhitelist(handle),
            })),
            { delay: markDelay, start: () => sync.markWhitelistSynced(pushed) },
          ];
          await runInterleaved(steps);

          const left = await readFlushed(() => sync.pendingWhitelistOutbox());
          expect(left.map((item) => item.handle).toSorted()).toEqual(during.toSorted());
        },
      ),
      { numRuns: 80 },
    );
  });
});
