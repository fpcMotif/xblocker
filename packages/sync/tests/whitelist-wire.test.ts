// Catalog: WW-* (pure Convex wire-format mapping for the whitelist mirror:
// WhitelistOutboxItem -> upsertWhitelistEntries args). Mirrors cloud-wire.test.ts (CW-*).
import { describe, expect, test } from "bun:test";

import {
  decodeCompactWhitelistPull,
  decodeCompactWhitelistPush,
  encodeCompactWhitelistPull,
  encodeCompactWhitelistPush,
  outboxItemToUpsertArgs,
  whitelistOutboxToBatches,
  type WhitelistUpsertArgs,
} from "../whitelist-wire.ts";
import type { RemoteWhitelistEntry, WhitelistOutboxItem } from "../../storage/whitelist-store.ts";

describe("outboxItemToUpsertArgs", () => {
  test("WW-01 maps an active queue entry to upsert args", () => {
    const item: WhitelistOutboxItem = { handle: "alice", status: "active", at: 5, actionId: "a1" };
    expect(outboxItemToUpsertArgs(item)).toEqual({
      handle: "alice",
      status: "active",
      updatedAt: 5,
      clientActionId: "a1",
    });
  });

  test("WW-02 maps a removal as a status flip, never a delete", () => {
    const item: WhitelistOutboxItem = { handle: "bob", status: "removed", at: 9, actionId: "a2" };
    const args = outboxItemToUpsertArgs(item);
    expect(args.status).toBe("removed");
    expect(args.updatedAt).toBe(9);
  });

  test("WW-03 lowercases the handle: the cloud row key is case-insensitive like X", () => {
    const item: WhitelistOutboxItem = { handle: "Alice", status: "active", at: 5, actionId: "a3" };
    expect(outboxItemToUpsertArgs(item).handle).toBe("alice");
  });
});

describe("whitelistOutboxToBatches", () => {
  const item = (actionId: string): WhitelistOutboxItem => ({
    handle: `user_${actionId}`,
    status: "active",
    at: 1,
    actionId,
  });

  test("WW-04 splits the outbox into chunks of at most `size`, preserving order", () => {
    const items = [item("a"), item("b"), item("c"), item("d"), item("e")];
    const batches = whitelistOutboxToBatches(items, 2);

    expect(batches.map((batch) => batch.items.length)).toEqual([2, 2, 1]);
    expect(batches.map((batch) => batch.actionIds)).toEqual([["a", "b"], ["c", "d"], ["e"]]);
    // Each chunk's args are exactly the per-item mapping, in order.
    expect(batches[0]!.args).toEqual([
      outboxItemToUpsertArgs(items[0]!),
      outboxItemToUpsertArgs(items[1]!),
    ]);
    expect(batches.flatMap((batch) => batch.items)).toEqual(items);
  });

  test("WW-05 an empty outbox maps to no batches", () => {
    expect(whitelistOutboxToBatches([], 50)).toEqual([]);
  });

  test("WW-06 a degenerate chunk size clamps to 1 instead of looping forever", () => {
    const items = [item("a"), item("b")];
    expect(whitelistOutboxToBatches(items, 0).map((batch) => batch.actionIds)).toEqual([
      ["a"],
      ["b"],
    ]);
    expect(whitelistOutboxToBatches(items, -3)).toHaveLength(2);
    expect(whitelistOutboxToBatches(items, 1.9)).toHaveLength(2); // fraction truncates to 1
  });

  test("WW-07 coalesces mixed-case duplicate handles keeping highest at and first-seen order", () => {
    const items: WhitelistOutboxItem[] = [
      { handle: "Alice", status: "active", at: 10, actionId: "a1" },
      { handle: "bob", status: "active", at: 15, actionId: "b1" },
      { handle: "alice", status: "removed", at: 20, actionId: "a2" },
    ];
    const batches = whitelistOutboxToBatches(items, 10);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.args).toEqual([
      { handle: "alice", status: "removed", updatedAt: 20, clientActionId: "a2" },
      { handle: "bob", status: "active", updatedAt: 15, clientActionId: "b1" },
    ]);
    expect(batches[0]!.actionIds).toEqual(["a1", "a2", "b1"]);
    expect(batches[0]!.items).toEqual([items[0]!, items[2]!, items[1]!]);
  });

  test("WW-08 keeps newer earlier item when older duplicate follows", () => {
    const items: WhitelistOutboxItem[] = [
      { handle: "Alice", status: "removed", at: 30, actionId: "a1" },
      { handle: "ALICE", status: "active", at: 20, actionId: "a2" },
    ];
    const batches = whitelistOutboxToBatches(items, 10);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.args).toEqual([
      { handle: "alice", status: "removed", updatedAt: 30, clientActionId: "a1" },
    ]);
    expect(batches[0]!.actionIds).toEqual(["a1", "a2"]);
    expect(batches[0]!.items).toEqual(items);
  });

  test("WW-09 breaks tie timestamps in favor of the later item", () => {
    const items: WhitelistOutboxItem[] = [
      { handle: "alice", status: "active", at: 25, actionId: "a1" },
      { handle: "ALICE", status: "removed", at: 25, actionId: "a2" },
    ];
    const batches = whitelistOutboxToBatches(items, 10);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.args).toEqual([
      { handle: "alice", status: "removed", updatedAt: 25, clientActionId: "a2" },
    ]);
    expect(batches[0]!.actionIds).toEqual(["a1", "a2"]);
  });

  test("WW-10 coalesces handles before slicing into chunks", () => {
    const items: WhitelistOutboxItem[] = [
      { handle: "alice", status: "active", at: 10, actionId: "a1" },
      { handle: "bob", status: "active", at: 15, actionId: "b1" },
      { handle: "ALICE", status: "removed", at: 20, actionId: "a2" },
      { handle: "carol", status: "active", at: 25, actionId: "c1" },
    ];
    const batches = whitelistOutboxToBatches(items, 2);
    expect(batches).toHaveLength(2);
    expect(batches[0]!.args).toEqual([
      { handle: "alice", status: "removed", updatedAt: 20, clientActionId: "a2" },
      { handle: "bob", status: "active", updatedAt: 15, clientActionId: "b1" },
    ]);
    expect(batches[0]!.actionIds).toEqual(["a1", "a2", "b1"]);
    expect(batches[0]!.items).toEqual([items[0]!, items[2]!, items[1]!]);
    expect(batches[1]!.args).toEqual([
      { handle: "carol", status: "active", updatedAt: 25, clientActionId: "c1" },
    ]);
    expect(batches[1]!.actionIds).toEqual(["c1"]);
    expect(batches[1]!.items).toEqual([items[3]!]);
  });
});

describe("compact whitelist wire codecs", () => {
  test("WW-11 encodes and decodes empty whitelist push payloads", () => {
    const encoded = encodeCompactWhitelistPush([]);
    expect(encoded).toEqual({ b: 0, e: [] });
    expect(decodeCompactWhitelistPush(encoded)).toEqual([]);
  });

  test("WW-12 round-trips active and removed whitelist push entries", () => {
    const entries: WhitelistUpsertArgs[] = [
      { handle: "alice", status: "active", updatedAt: 1_700_000_005_000, clientActionId: "a1" },
      { handle: "bob", status: "removed", updatedAt: 1_700_000_001_000, clientActionId: "a2" },
    ];
    const encoded = encodeCompactWhitelistPush(entries);
    expect(encoded).toEqual({
      b: 1_700_000_001_000,
      e: [
        ["alice", 1, 4_000, "a1"],
        ["bob", 0, 0, "a2"],
      ],
    });
    expect(decodeCompactWhitelistPush(encoded)).toEqual(entries);
  });

  test("WW-13 encodes and decodes empty whitelist pull payloads", () => {
    const encoded = encodeCompactWhitelistPull([], 99);
    expect(encoded).toEqual({ c: 99, b: 0, r: [] });
    expect(decodeCompactWhitelistPull(encoded)).toEqual({ items: [], cursor: 99 });
  });

  test("WW-14 round-trips active and removed whitelist pull entries with cursor", () => {
    const entries: RemoteWhitelistEntry[] = [
      { handle: "alice", status: "active", updatedAt: 1_700_000_010_000 },
      { handle: "bob", status: "removed", updatedAt: 1_700_000_002_500 },
    ];
    const encoded = encodeCompactWhitelistPull(entries, 1_700_000_010_000);
    expect(encoded).toEqual({
      c: 1_700_000_010_000,
      b: 1_700_000_002_500,
      r: [
        ["alice", 1, 7_500],
        ["bob", 0, 0],
      ],
    });
    expect(decodeCompactWhitelistPull(encoded)).toEqual({
      items: entries,
      cursor: 1_700_000_010_000,
    });
  });

  test("WW-15 cuts serialized JSON wire bytes by over 50% on 50-item push and 200/1000-item pulls", () => {
    const encoder = new TextEncoder();
    const pushEntries: WhitelistUpsertArgs[] = Array.from({ length: 50 }, (_, i) => ({
      handle: `trusted_user_${i}`,
      status: i % 2 === 0 ? "active" : "removed",
      updatedAt: 1_700_000_000_000 + i * 1_000,
      clientActionId: `wl-action-${i.toString().padStart(4, "0")}`,
    }));
    const compactPushBytes = encoder.encode(
      JSON.stringify(encodeCompactWhitelistPush(pushEntries)),
    ).length;
    const plainPushBytes = encoder.encode(JSON.stringify({ entries: pushEntries })).length;
    expect(compactPushBytes).toBeLessThan(plainPushBytes * 0.5);

    for (const count of [200, 1000]) {
      const pullEntries: RemoteWhitelistEntry[] = Array.from({ length: count }, (_, i) => ({
        handle: `trusted_user_${i}`,
        status: i % 3 === 0 ? "removed" : "active",
        updatedAt: 1_700_000_000_000 + i * 1_000,
      }));
      const cursor = 1_700_000_999_000;
      const compactPullBytes = encoder.encode(
        JSON.stringify(encodeCompactWhitelistPull(pullEntries, cursor)),
      ).length;
      const plainPullBytes = encoder.encode(JSON.stringify({ items: pullEntries, cursor })).length;
      expect(compactPullBytes).toBeLessThan(plainPullBytes * 0.5);
    }
  });
});
