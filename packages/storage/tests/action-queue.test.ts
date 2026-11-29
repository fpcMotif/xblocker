import { beforeEach, describe, expect, test } from "bun:test";

import {
  ACTION_QUEUE_PREFIX,
  actionQueueItemKey,
  createActionQueue,
  MAX_QUEUE_ATTEMPTS,
} from "../action-queue.ts";
import { settleMicrotasks } from "../../../test/helpers/timers.ts";
import { resetTestEnvironment, storageFake } from "../../../test/setup.ts";

describe("createActionQueue", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("AQ-01 enqueue writes one key per item in a single storage.set and skips empty input", async () => {
    const clock = 1000;
    const queue = createActionQueue({
      now: () => clock,
    });

    expect(await queue.enqueue([])).toEqual([]);
    expect(storageFake.setCalls).toHaveLength(0);

    const created = await queue.enqueue([
      { kind: "block", handle: "spammer1", source: "reply-bar" },
      { kind: "mute", handle: "spammer2", source: "auto" },
    ]);

    expect(created).toEqual([
      {
        id: "block:spammer1",
        kind: "block",
        handle: "spammer1",
        source: "reply-bar",
        queuedAt: 1000,
        attempts: 0,
        notBefore: 1000,
        state: "pending",
      },
      {
        id: "mute:spammer2",
        kind: "mute",
        handle: "spammer2",
        source: "auto",
        queuedAt: 1001,
        attempts: 0,
        notBefore: 1000,
        state: "pending",
      },
    ]);
    expect(storageFake.setCalls).toHaveLength(1);
    expect(Object.keys(storageFake.setCalls[0]!).toSorted()).toEqual([
      actionQueueItemKey("block:spammer1"),
      actionQueueItemKey("mute:spammer2"),
    ]);
  });

  test("AQ-02 enqueue skips duplicate pending handle+kind across existing items and within a batch", async () => {
    const queue = createActionQueue({
      now: () => 500,
    });

    await queue.enqueue([{ kind: "block", handle: "Alice", source: "reply-bar" }]);

    const second = await queue.enqueue([
      { kind: "block", handle: "alice", source: "auto" },
      { kind: "mute", handle: "alice", source: "reply-bar" },
      { kind: "mute", handle: "ALICE", source: "auto" },
    ]);

    expect(second).toHaveLength(1);
    expect(second[0]?.kind).toBe("mute");

    const skippedOnly = await queue.enqueue([{ kind: "block", handle: "alice", source: "auto" }]);
    expect(skippedOnly).toEqual([]);
  });

  test("AQ-03 nextDue returns the first-enqueued pending item whose notBefore <= now, else undefined", async () => {
    let clock = 100;
    const queue = createActionQueue({
      now: () => clock,
    });

    expect(await queue.nextDue()).toBeUndefined();

    clock = 300;
    await queue.enqueue([{ kind: "block", handle: "newer", source: "reply-bar" }]);
    clock = 100;
    await queue.enqueue([{ kind: "block", handle: "older", source: "reply-bar" }]);

    expect((await queue.nextDue(50))?.handle).toBeUndefined();
    expect((await queue.nextDue(100))?.handle).toBe("older");
    expect((await queue.nextDue(400))?.handle).toBe("newer");
  });

  test("AQ-04 markDone removes the item key from storage", async () => {
    const queue = createActionQueue({
      now: () => 100,
    });

    await queue.enqueue([{ kind: "block", handle: "spammer", source: "reply-bar" }]);
    expect(actionQueueItemKey("block:spammer") in storageFake.data).toBe(true);

    await queue.markDone("block:spammer");
    expect(actionQueueItemKey("block:spammer") in storageFake.data).toBe(false);
    expect(await queue.list()).toEqual([]);
  });

  test("AQ-05 markAttemptFailed backs off while below MAX_QUEUE_ATTEMPTS and marks failed at 3", async () => {
    const queue = createActionQueue({
      now: () => 100,
    });

    expect(MAX_QUEUE_ATTEMPTS).toBe(3);
    expect(await queue.markAttemptFailed("missing", "nope", 200, 500)).toBeUndefined();

    await queue.enqueue([{ kind: "block", handle: "flaky", source: "reply-bar" }]);

    const fail1 = await queue.markAttemptFailed("block:flaky", "http 500", 200, 500);
    expect(fail1).toMatchObject({
      attempts: 1,
      notBefore: 700,
      state: "pending",
      lastError: "http 500",
    });
    expect(await queue.nextDue(699)).toBeUndefined();
    expect((await queue.nextDue(700))?.id).toBe("block:flaky");

    const fail2 = await queue.markAttemptFailed("block:flaky", "http 429", 700, 4000);
    expect(fail2).toMatchObject({
      attempts: 2,
      notBefore: 4700,
      state: "pending",
      lastError: "http 429",
    });

    const fail3 = await queue.markAttemptFailed("block:flaky", "http 429", 4700, 8000);
    expect(fail3).toMatchObject({
      attempts: 3,
      notBefore: 12700,
      state: "failed",
      lastError: "http 429",
    });
    expect(await queue.nextDue(20000)).toBeUndefined();
  });

  test("AQ-06 list returns valid items sorted by queuedAt and ignores malformed entries", async () => {
    storageFake.data[`${ACTION_QUEUE_PREFIX}bad-null`] = null;
    storageFake.data[`${ACTION_QUEUE_PREFIX}bad-shape`] = { id: "x", kind: "invalid" };
    storageFake.data[`${ACTION_QUEUE_PREFIX}bad-error`] = {
      id: "x",
      kind: "block",
      handle: "a",
      source: "auto",
      queuedAt: 1,
      attempts: 0,
      notBefore: 1,
      state: "pending",
      lastError: 123,
    };
    storageFake.data[actionQueueItemKey("later")] = {
      id: "later",
      kind: "block",
      handle: "second",
      source: "reply-bar",
      queuedAt: 200,
      attempts: 0,
      notBefore: 200,
      state: "pending",
    };
    storageFake.data[actionQueueItemKey("earlier")] = {
      id: "earlier",
      kind: "mute",
      handle: "first",
      source: "auto",
      queuedAt: 100,
      attempts: 0,
      notBefore: 100,
      state: "pending",
    };

    const queue = createActionQueue();
    const list = await queue.list();
    expect(list.map((item) => item.id)).toEqual(["earlier", "later"]);
    expect((await queue.nextDue(300))?.id).toBe("earlier");
  });

  test("AQ-07 failed storage reads reject rather than looking empty", async () => {
    const queue = createActionQueue();

    storageFake.failNextGet = true;
    await expect(queue.list()).rejects.toThrow(/chrome\.storage\.local read failed/);

    storageFake.failNextGet = true;
    await expect(queue.nextDue()).rejects.toThrow(/chrome\.storage\.local read failed/);

    storageFake.failNextGet = true;
    await expect(
      queue.enqueue([{ kind: "block", handle: "a", source: "reply-bar" }]),
    ).rejects.toThrow(/chrome\.storage\.local read failed/);

    storageFake.failNextGet = true;
    await expect(queue.markAttemptFailed("q-1", "err", 1, 1)).rejects.toThrow(
      /chrome\.storage\.local read failed/,
    );
  });

  test("AQ-08 serializes concurrent mutations", async () => {
    const queue = createActionQueue();
    const getBefore = storageFake.getCalls.length;
    storageFake.useManualDispatch();
    try {
      const first = queue.enqueue([{ kind: "block", handle: "one", source: "reply-bar" }]);
      const second = queue.enqueue([{ kind: "block", handle: "two", source: "reply-bar" }]);
      await settleMicrotasks();
      expect(storageFake.getCalls.slice(getBefore)).toHaveLength(1);
      while (storageFake.pendingCount() > 0) {
        storageFake.flush();
        await settleMicrotasks();
      }
      expect(await first).toHaveLength(1);
      expect(await second).toHaveLength(1);
    } finally {
      while (storageFake.pendingCount() > 0) {
        storageFake.flush();
        await settleMicrotasks();
      }
      storageFake.reset();
    }
  });

  test("AQ-09 two tabs enqueueing one handle at once leave one pending item", async () => {
    const tab1 = createActionQueue();
    const tab2 = createActionQueue();

    await Promise.all([
      tab1.enqueue([{ kind: "block", handle: "spammer", source: "reply-bar" }]),
      tab2.enqueue([{ kind: "block", handle: "Spammer", source: "auto" }]),
    ]);

    const keys = Object.keys(storageFake.data).filter((key) => key.startsWith(ACTION_QUEUE_PREFIX));
    expect(keys).toEqual([actionQueueItemKey("block:spammer")]);
  });

  test("AQ-10 enqueue replaces a failed item with a fresh pending one", async () => {
    let clock = 100;
    const queue = createActionQueue({ now: () => clock });
    await queue.enqueue([{ kind: "mute", handle: "flaky", source: "reply-bar" }]);
    for (let attempt = 0; attempt < MAX_QUEUE_ATTEMPTS; attempt++) {
      await queue.markAttemptFailed("mute:flaky", "http 500", clock, 0);
    }
    expect((await queue.list())[0]?.state).toBe("failed");

    clock = 900;
    const retried = await queue.enqueue([{ kind: "mute", handle: "Flaky", source: "auto" }]);

    expect(retried).toHaveLength(1);
    expect(await queue.list()).toEqual([
      {
        id: "mute:flaky",
        kind: "mute",
        handle: "Flaky",
        source: "auto",
        queuedAt: 900,
        attempts: 0,
        notBefore: 900,
        state: "pending",
      },
    ]);
  });
});
