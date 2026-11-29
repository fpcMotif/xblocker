import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { summarizeAccounts, type BlockActionKind } from "../../packages/storage/blocked-merge";
import { createBlockedStore, type RemoteAccount } from "../../packages/storage/blocked-store";
import { storageFake } from "../setup";

const RUNS = { numRuns: 1000, seed: 20261129 };

const PEOPLE = [
  { handle: "foo", xUserId: "1" },
  { handle: "bar", xUserId: "2" },
] as const;

type RecordOp = {
  op: "record";
  person: 0 | 1;
  withId: boolean;
  kind: BlockActionKind;
  at: number;
  casing: "lower" | "upper";
};
type MergeOp = { op: "merge"; rows: RemoteAccount[] };
type StoreOp = RecordOp | MergeOp;

const recordOpArb: fc.Arbitrary<RecordOp> = fc.record({
  op: fc.constant("record" as const),
  person: fc.constantFrom<0 | 1>(0, 1),
  withId: fc.boolean(),
  kind: fc.constantFrom<BlockActionKind>("block", "mute", "unblock"),
  at: fc.integer({ min: 0, max: 30 }),
  casing: fc.constantFrom<"lower" | "upper">("lower", "upper"),
});

const remoteRowArb: fc.Arbitrary<RemoteAccount> = fc
  .record({
    person: fc.constantFrom<0 | 1>(0, 1),
    idKnown: fc.boolean(),
    first: fc.integer({ min: 0, max: 30 }),
    span: fc.integer({ min: 0, max: 30 }),
    blockCount: fc.nat(5),
    muteCount: fc.nat(5),
    status: fc.constantFrom<"active" | "unblocked">("active", "unblocked"),
  })
  .map(({ person, idKnown, first, span, ...rest }) => {
    const who = PEOPLE[person];
    return {
      xUserId: idKnown ? who.xUserId : `@${who.handle}`,
      handle: who.handle,
      idUnknown: !idKnown,
      firstActionAt: first,
      lastActionAt: first + span,
      ...rest,
    };
  });

const mergeOpArb: fc.Arbitrary<MergeOp> = fc.record({
  op: fc.constant("merge" as const),
  rows: fc.array(remoteRowArb, { minLength: 1, maxLength: 3 }),
});

const opsArb = fc.array(fc.oneof(recordOpArb, mergeOpArb), { minLength: 1, maxLength: 8 });

function recordInput(op: RecordOp) {
  const who = PEOPLE[op.person];
  return {
    handle: op.casing === "upper" ? who.handle.toUpperCase() : who.handle,
    kind: op.kind,
    source: "popup" as const,
    at: op.at,
    ...(op.withId ? { xUserId: who.xUserId } : undefined),
  };
}

async function run(ops: StoreOp[]) {
  storageFake.reset();
  const store = createBlockedStore();
  const actionIds: string[] = [];
  for (const op of ops) {
    if (op.op === "record") {
      const account = await store.record(recordInput(op));
      const last = account.actions[account.actions.length - 1];
      if (last) actionIds.push(last.actionId);
    } else {
      await store.mergeRemote(op.rows);
    }
  }
  return { store, actionIds };
}

describe("BlockedStore bookkeeping", () => {
  test("the stored stats always equal a fresh summary of the stored accounts", async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        const { store } = await run(ops);
        const stats = await store.stats();
        expect(stats).toEqual(summarizeAccounts(await store.list()));
      }),
      RUNS,
    );
  });

  test("every record queues exactly one outbox item, and markSynced drops exactly the named ids", async () => {
    await fc.assert(
      fc.asyncProperty(
        opsArb,
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        async (ops, keepMask) => {
          const { store, actionIds } = await run(ops);
          const pendingIds = (await store.pending()).map((item) => item.action.actionId);
          expect(pendingIds.toSorted()).toEqual(actionIds.toSorted());
          const synced = actionIds.filter((_, i) => !keepMask[i]);
          await store.markSynced(synced);
          const left = (await store.pending()).map((item) => item.action.actionId);
          expect(left.toSorted()).toEqual(actionIds.filter((_, i) => keepMask[i]).toSorted());
        },
      ),
      RUNS,
    );
  });

  test("pending() lists keyed items in action-time order", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(recordOpArb, { minLength: 1, maxLength: 8 }), async (ops) => {
        const { store } = await run(ops);
        const times = (await store.pending()).map((item) => item.action.at);
        expect(times).toEqual(times.toSorted((a, b) => a - b));
      }),
      RUNS,
    );
  });

  test("a pull never lowers any stored account's counts", async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, mergeOpArb, async (ops, pull) => {
        const { store } = await run(ops);
        const before = new Map((await store.list()).map((a) => [a.key, a]));
        await store.mergeRemote(pull.rows);
        for (const account of await store.list()) {
          const prior = before.get(account.key);
          if (!prior) continue;
          expect(account.blockCount).toBeGreaterThanOrEqual(prior.blockCount);
          expect(account.muteCount).toBeGreaterThanOrEqual(prior.muteCount);
          expect(account.firstActionAt).toBeLessThanOrEqual(account.lastActionAt);
        }
      }),
      RUNS,
    );
  });

  test("a pull applied twice leaves the same storage as one pull", async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, mergeOpArb, async (ops, pull) => {
        const { store } = await run(ops);
        await store.mergeRemote(pull.rows);
        const once = structuredClone(storageFake.data);
        await store.mergeRemote(pull.rows);
        expect(storageFake.data).toEqual(once);
      }),
      RUNS,
    );
  });

  test("no two stored accounts share a known xUserId", async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        const { store } = await run(ops);
        const ids = (await store.list()).flatMap((a) => (a.xUserId ? [a.xUserId] : []));
        expect(new Set(ids).size).toBe(ids.length);
      }),
      RUNS,
    );
  });
});

describe("BlockedStore one-record-per-account", () => {
  test("records that always carry the id keep one record per person", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(recordOpArb, { minLength: 1, maxLength: 8 }), async (ops) => {
        const { store } = await run(ops.map((op) => ({ ...op, withId: true })));
        const people = new Set(ops.map((op) => op.person));
        expect((await store.list()).length).toBe(people.size);
      }),
      RUNS,
    );
  });

  test("a handle-only record followed by id records keeps one record per person", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(recordOpArb, { minLength: 1, maxLength: 8 }), async (ops) => {
        const firstWithId = ops.findIndex((op) => op.withId);
        const ordered = ops.map((op, i) => ({
          ...op,
          withId: firstWithId !== -1 && i >= firstWithId,
        }));
        const { store } = await run(ordered);
        expect((await store.list()).length).toBe(new Set(ops.map((op) => op.person)).size);
      }),
      RUNS,
    );
  });

  test.failing("any mix of id and handle-only records keeps one record per person", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(recordOpArb, { minLength: 1, maxLength: 8 }), async (ops) => {
        const { store } = await run(ops);
        expect((await store.list()).length).toBe(new Set(ops.map((op) => op.person)).size);
      }),
      RUNS,
    );
  });

  test.failing("a handle-only block after a block with the id stays one record", async () => {
    const { store } = await run([
      { op: "record", person: 0, withId: true, kind: "block", at: 0, casing: "lower" },
      { op: "record", person: 0, withId: false, kind: "block", at: 0, casing: "lower" },
    ]);
    expect((await store.list()).length).toBe(1);
  });

  test.failing("a pull keeps one record per person, seeded property", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(recordOpArb, { maxLength: 4 }), mergeOpArb, async (ops, pull) => {
        const { store } = await run([...ops.map((op) => ({ ...op, withId: true })), pull]);
        const people = new Set([
          ...ops.map((op) => op.person),
          ...pull.rows.map((row) => (row.handle === "foo" ? 0 : 1)),
        ]);
        expect((await store.list()).length).toBe(people.size);
      }),
      RUNS,
    );
  });

  test.failing("a mute recorded by handle after a block with the id stays one record", async () => {
    const { store } = await run([
      { op: "record", person: 0, withId: true, kind: "block", at: 0, casing: "lower" },
      { op: "record", person: 0, withId: false, kind: "mute", at: 0, casing: "lower" },
    ]);
    expect((await store.list()).length).toBe(1);
  });

  test.failing("a pulled handle-keyed row for a person stored by id stays one record", async () => {
    const { store } = await run([
      { op: "record", person: 0, withId: true, kind: "block", at: 0, casing: "lower" },
      {
        op: "merge",
        rows: [
          {
            xUserId: "@foo",
            handle: "foo",
            idUnknown: true,
            firstActionAt: 0,
            lastActionAt: 0,
            blockCount: 0,
            muteCount: 0,
            status: "active",
          },
        ],
      },
    ]);
    expect((await store.list()).length).toBe(1);
  });
});
