import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  createActionQueue,
  MAX_QUEUE_ATTEMPTS,
  type EnqueueActionInput,
  type QueuedAction,
} from "../../packages/storage/action-queue";
import {
  storageFake,
  type StorageGetCallback,
  type StorageGetKeys,
  type StorageItems,
} from "../setup";

const RUNS = { numRuns: 1000, seed: 20261129 };

const inputArb: fc.Arbitrary<EnqueueActionInput> = fc.record({
  kind: fc.constantFrom<"block" | "mute">("block", "mute"),
  handle: fc.constantFrom("foo", "Foo", "bar", "baz"),
  source: fc.constantFrom<"reply-bar" | "auto">("reply-bar", "auto"),
});

type QueueOp =
  | { op: "enqueue"; items: EnqueueActionInput[] }
  | { op: "done"; pick: number }
  | { op: "fail"; pick: number; backoff: number }
  | { op: "tick"; by: number };

const opArb: fc.Arbitrary<QueueOp> = fc.oneof(
  fc.record({
    op: fc.constant("enqueue" as const),
    items: fc.array(inputArb, { minLength: 1, maxLength: 4 }),
  }),
  fc.record({ op: fc.constant("done" as const), pick: fc.nat(10) }),
  fc.record({
    op: fc.constant("fail" as const),
    pick: fc.nat(10),
    backoff: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({ op: fc.constant("tick" as const), by: fc.integer({ min: 0, max: 5 }) }),
);

function makeQueue() {
  let clock = 0;
  const queue = createActionQueue({ now: () => clock });
  return { queue, advance: (by: number) => (clock += by), now: () => clock };
}

const local = chrome.storage.local;
const fakeGet = local.get;

afterEach(() => {
  Object.assign(local, { get: fakeGet });
});

function sortKeysOnWholeAreaReads() {
  Object.assign(local, {
    get: (keys: StorageGetKeys, callback: StorageGetCallback) =>
      storageFake.get(keys, (items?: StorageItems) => {
        if (keys !== null || items === undefined) {
          callback(items);
          return;
        }
        const sorted: StorageItems = {};
        for (const key of Object.keys(items).toSorted()) sorted[key] = items[key];
        callback(sorted);
      }),
  });
}

describe("ActionQueue", () => {
  test("pending items are unique per kind and case-insensitive handle, failed is absorbing, attempts never drop", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 12 }), async (ops) => {
        storageFake.reset();
        const { queue, advance } = makeQueue();
        const seen = new Map<string, QueuedAction>();
        for (const op of ops) {
          const items = await queue.list();
          if (op.op === "enqueue") await queue.enqueue(op.items);
          else if (op.op === "tick") advance(op.by);
          else {
            const target = items[op.pick % Math.max(1, items.length)];
            if (!target) continue;
            if (op.op === "done") await queue.markDone(target.id);
            else await queue.markAttemptFailed(target.id, "e", 0, op.backoff);
          }
          for (const item of await queue.list()) {
            const prior = seen.get(item.id);
            const requeued =
              op.op === "enqueue" &&
              !items.some((before) => before.id === item.id && before.state === "pending");
            if (prior && !requeued) {
              expect(item.attempts).toBeGreaterThanOrEqual(prior.attempts);
              if (prior.state === "failed") expect(item.state).toBe("failed");
            }
            expect(item.state === "failed").toBe(item.attempts >= MAX_QUEUE_ATTEMPTS);
            seen.set(item.id, item);
          }
          const pendingKeys = (await queue.list())
            .filter((item) => item.state === "pending")
            .map((item) => `${item.kind}:${item.handle.toLowerCase()}`);
          expect(new Set(pendingKeys).size).toBe(pendingKeys.length);
        }
      }),
      RUNS,
    );
  });

  test("nextDue returns the earliest-queued pending item that is due, and nothing else", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { maxLength: 12 }),
        fc.integer({ min: 0, max: 20 }),
        async (ops, at) => {
          storageFake.reset();
          const { queue, advance } = makeQueue();
          for (const op of ops) {
            const items = await queue.list();
            if (op.op === "enqueue") await queue.enqueue(op.items);
            else if (op.op === "tick") advance(op.by);
            else {
              const target = items[op.pick % Math.max(1, items.length)];
              if (!target) continue;
              if (op.op === "done") await queue.markDone(target.id);
              else await queue.markAttemptFailed(target.id, "e", 0, op.backoff);
            }
          }
          const due = (await queue.list()).filter(
            (item) => item.state === "pending" && item.notBefore <= at,
          );
          const next = await queue.nextDue(at);
          if (due.length === 0) expect(next).toBeUndefined();
          else {
            expect(next?.state).toBe("pending");
            expect(next?.notBefore).toBeLessThanOrEqual(at);
            expect(next?.queuedAt).toBe(Math.min(...due.map((item) => item.queuedAt)));
          }
        },
      ),
      RUNS,
    );
  });

  test("items from one enqueue drain in the order they were given", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(inputArb, {
          minLength: 1,
          maxLength: 6,
          selector: (i) => `${i.kind}:${i.handle.toLowerCase()}`,
        }),
        async (inputs) => {
          storageFake.reset();
          const { queue } = makeQueue();
          await queue.enqueue(inputs);
          const drained: string[] = [];
          for (let next = await queue.nextDue(); next; next = await queue.nextDue()) {
            drained.push(`${next.kind}:${next.handle}`);
            await queue.markDone(next.id);
          }
          expect(drained).toEqual(inputs.map((i) => `${i.kind}:${i.handle}`));
        },
      ),
      RUNS,
    );
  });

  test.failing(
    "one enqueue drains in the order given when storage returns keys sorted",
    async () => {
      storageFake.reset();
      sortKeysOnWholeAreaReads();
      const queue = createActionQueue({ now: () => 0 });
      await queue.enqueue([
        { kind: "block", handle: "zed", source: "reply-bar" },
        { kind: "block", handle: "amy", source: "reply-bar" },
      ]);
      expect((await queue.nextDue())?.handle).toBe("zed");
    },
  );

  test.failing(
    "one enqueue drains in the order given when storage returns keys sorted, seeded property",
    async () => {
      sortKeysOnWholeAreaReads();
      await fc.assert(
        fc.asyncProperty(
          fc.uniqueArray(fc.stringMatching(/^[a-z]{1,3}$/), { minLength: 1, maxLength: 4 }),
          async (handles) => {
            storageFake.reset();
            const queue = createActionQueue({ now: () => 0 });
            await queue.enqueue(
              handles.map((handle) => ({ kind: "block", handle, source: "reply-bar" })),
            );
            const drained: string[] = [];
            for (let next = await queue.nextDue(); next; next = await queue.nextDue()) {
              drained.push(next.handle);
              await queue.markDone(next.id);
            }
            expect(drained).toEqual(handles);
          },
        ),
        RUNS,
      );
    },
  );
});
