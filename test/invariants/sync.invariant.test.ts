import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { accountKeyFor, type BlockActionKind } from "../../packages/storage/blocked-merge";
import {
  blockedStore,
  createBlockedStore,
  type OutboxItem,
  type RemoteAccount,
} from "../../packages/storage/blocked-store";
import { CLOUD_BACKUP_KEY } from "../../packages/storage/chrome-storage";
import type { WhitelistOutboxItem } from "../../packages/storage/whitelist-merge";
import { createCloudSyncSession } from "../../packages/sync/cloud-session";
import { outboxItemToRecordArgs, outboxToRecordBatches } from "../../packages/sync/cloud-wire";
import {
  getSyncMeta,
  runCloudSync,
  shouldAutoSync,
  type CloudAdapter,
  type SyncedCollection,
} from "../../packages/sync/sync-engine";
import { whitelistOutboxToBatches } from "../../packages/sync/whitelist-wire";
import { storageFake } from "../setup";

const RUNS = { numRuns: 1000, seed: 20261129 };

const outboxItemArb: fc.Arbitrary<OutboxItem> = fc
  .record({
    accountKey: fc.constantFrom("1", "@foo"),
    xUserId: fc.option(fc.constant("1"), { nil: undefined }),
    actionId: fc.uuid(),
    at: fc.nat(100),
  })
  .map(({ accountKey, xUserId, actionId, at }) => ({
    accountKey,
    ...(xUserId === undefined ? undefined : { xUserId }),
    handle: "foo",
    idUnknown: xUserId === undefined,
    action: { actionId, kind: "block" as const, at, source: "popup" as const },
  }));

const whitelistItemArb: fc.Arbitrary<WhitelistOutboxItem> = fc.record({
  handle: fc.constantFrom("a", "B"),
  status: fc.constantFrom<"active" | "removed">("active", "removed"),
  at: fc.nat(100),
  actionId: fc.uuid(),
});

describe("push batching", () => {
  test("record batches partition the outbox in order, each at most size long", () => {
    fc.assert(
      fc.property(
        fc.array(outboxItemArb, { maxLength: 30 }),
        fc.double({ min: 1, max: 40, noNaN: true }),
        (items, size) => {
          const batches = outboxToRecordBatches(items, size);
          expect(batches.flatMap((batch) => batch.items)).toEqual(items);
          expect(batches.flatMap((batch) => batch.actionIds)).toEqual(
            items.map((item) => item.action.actionId),
          );
          for (const batch of batches) {
            expect(batch.items.length).toBeGreaterThan(0);
            expect(batch.items.length).toBeLessThanOrEqual(Math.max(1, Math.trunc(size)));
            expect(batch.args.length).toBe(batch.items.length);
          }
        },
      ),
      RUNS,
    );
  });

  test("whitelist batches coalesce by handle and bound args per batch by size", () => {
    fc.assert(
      fc.property(
        fc.array(whitelistItemArb, { maxLength: 30 }),
        fc.integer({ min: -5, max: 40 }),
        (items, size) => {
          const batches = whitelistOutboxToBatches(items, size);
          const allItems = batches.flatMap((batch) => batch.items);
          expect(allItems.length).toBe(items.length);
          expect(new Set(allItems)).toEqual(new Set(items));
          const allArgs = batches.flatMap((batch) => batch.args);
          const distinctHandles = new Set(items.map((item) => item.handle.toLowerCase()));
          expect(allArgs.length).toBe(distinctHandles.size);
          for (const batch of batches) {
            expect(batch.args.length).toBeGreaterThan(0);
            expect(batch.args.length).toBeLessThanOrEqual(Math.max(1, Math.trunc(size)));
            for (const arg of batch.args) expect(arg.handle).toBe(arg.handle.toLowerCase());
          }
        },
      ),
      RUNS,
    );
  });

  test.failing("record batches keep every item when the size is not a number", () => {
    const item: OutboxItem = {
      accountKey: "1",
      xUserId: "1",
      handle: "foo",
      idUnknown: false,
      action: { actionId: "a", kind: "block", at: 0, source: "popup" },
    };
    expect(outboxToRecordBatches([item], Number.NaN).flatMap((batch) => batch.items)).toEqual([
      item,
    ]);
  });

  test.failing("record batches keep every item for any size, seeded property", () => {
    fc.assert(
      fc.property(fc.array(outboxItemArb, { maxLength: 5 }), fc.double(), (items, size) => {
        expect(outboxToRecordBatches(items, size).flatMap((batch) => batch.items)).toEqual(items);
      }),
      RUNS,
    );
  });
});

describe("record wire mapping", () => {
  test("the cloud key round-trips to the same key mergeRemote derives, and aliasKey appears only for a re-keyed account", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            withId: fc.boolean(),
            kind: fc.constantFrom<BlockActionKind>("block", "mute", "unblock"),
            casing: fc.constantFrom("foo", "FOO"),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        async (ops) => {
          storageFake.reset();
          const store = createBlockedStore();
          for (const op of ops) {
            await store.record({
              handle: op.casing,
              kind: op.kind,
              source: "popup",
              ...(op.withId ? { xUserId: "1" } : undefined),
            });
          }
          for (const item of await store.pending()) {
            const args = outboxItemToRecordArgs(item);
            const rowKey = accountKeyFor({
              ...(args.idUnknown ? undefined : { xUserId: args.xUserId }),
              handle: args.handle,
            });
            expect(args.idUnknown ? `@${args.handle.toLowerCase()}` : args.xUserId).toBe(rowKey);
            expect(args.aliasKey !== undefined).toBe(item.accountKey !== args.xUserId);
            if (args.aliasKey !== undefined) expect(args.aliasKey.startsWith("@")).toBe(true);
          }
        },
      ),
      RUNS,
    );
  });
});

describe("shouldAutoSync", () => {
  test("over a bounded domain: off when disabled, monotone in pending count and in elapsed time", () => {
    const stamps = [undefined, 0, 5, 10, 20];
    for (const enabled of [false, true]) {
      for (let pending = 0; pending <= 3; pending++) {
        for (const lastSyncAt of stamps) {
          for (let now = 0; now <= 25; now++) {
            for (let stale = 0; stale <= 6; stale++) {
              const meta = lastSyncAt === undefined ? {} : { lastSyncAt };
              const due = shouldAutoSync(enabled, pending, meta, now, stale);
              if (!enabled) expect(due).toBe(false);
              if (due) {
                expect(shouldAutoSync(enabled, pending + 1, meta, now, stale)).toBe(true);
                expect(shouldAutoSync(enabled, pending, meta, now + 1, stale)).toBe(true);
              }
              if (enabled && (pending > 0 || lastSyncAt === undefined)) expect(due).toBe(true);
            }
          }
        }
      }
    }
  });
});

describe("runCloudSync outbox bookkeeping", () => {
  test("afterwards the outbox holds exactly the items the cloud did not accept, and lastSyncAt is stamped only on success", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        fc.option(fc.nat(8), { nil: undefined }),
        fc.boolean(),
        async (withIds, acceptMask, throwAfter, partialCallbacks) => {
          storageFake.reset();
          const store = createBlockedStore();
          for (const [i, withId] of withIds.entries()) {
            await store.record({
              handle: `h${i}`,
              kind: "block",
              source: "popup",
              at: i,
              ...(withId ? { xUserId: `${i + 1}` } : undefined),
            });
          }
          const original = (await store.pending()).map((item) => item.action.actionId);
          const accepted = new Set<string>();
          const adapter: CloudAdapter = {
            isConfigured: () => true,
            async push(items, onAccepted) {
              const ids: string[] = [];
              for (const [i, item] of items.entries()) {
                if (throwAfter !== undefined && i >= throwAfter) throw new Error("network");
                if (!acceptMask[i]) continue;
                accepted.add(item.action.actionId);
                ids.push(item.action.actionId);
                if (partialCallbacks) await onAccepted?.([item.action.actionId]);
              }
              return ids;
            },
            pull: async (): Promise<RemoteAccount[]> => [],
          };
          const collection: SyncedCollection<OutboxItem, RemoteAccount> = {
            name: "blocked-test",
            metaKey: "testSyncMeta",
            store,
            loadAdapter: async () => adapter,
          };
          let threw = false;
          try {
            await runCloudSync(collection, () => 42);
          } catch {
            threw = true;
          }
          const left = (await store.pending()).map((item) => item.action.actionId);
          const expected =
            threw && !partialCallbacks ? original : original.filter((id) => !accepted.has(id));
          expect(left.toSorted()).toEqual(expected.toSorted());
          expect((await getSyncMeta("testSyncMeta")).lastSyncAt).toBe(threw ? undefined : 42);
        },
      ),
      RUNS,
    );
  });
});

describe("cloud wipe", () => {
  test("after a wipe the blocklist outbox is empty and backup is off", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 6 }), async (withIds) => {
        storageFake.reset();
        for (const [i, withId] of withIds.entries()) {
          await blockedStore.record({
            handle: `w${i}`,
            kind: "mute",
            source: "popup",
            ...(withId ? { xUserId: `${i + 100}` } : undefined),
          });
        }
        const session = createCloudSyncSession({ clearCloud: async () => {} });
        const result = await session.wipeCloud();
        expect(result.pendingCount).toBe(0);
        expect(await blockedStore.pending()).toEqual([]);
        expect(storageFake.data[CLOUD_BACKUP_KEY]).toBe(false);
      }),
      RUNS,
    );
  });
});
