// Catalog: CW-* (pure Convex wire-format mapping: OutboxItem -> recordAction args).
//
// Relocated verbatim from test/blocked-store.test.ts (see docs/adr/0003) now that the
// mapping itself lives in a pure packages/sync/cloud-wire.ts with no chrome.* dependency.
import { describe, expect, test } from "bun:test";

import {
  decodeCompactBlockedPull,
  decodeCompactBlockedPush,
  encodeCompactBlockedPull,
  encodeCompactBlockedPush,
  outboxItemToRecordArgs,
  outboxToRecordBatches,
  type RecordActionArgs,
} from "../cloud-wire.ts";
import type { OutboxItem, RemoteAccount } from "../../storage/blocked-store.ts";

describe("outboxItemToRecordArgs (cloud key mapping)", () => {
  const baseAction = { actionId: "a1", kind: "block", at: 5, source: "reply-bar" } as const;

  test("CW-01 keys by the numeric id and omits aliasKey when id-first", () => {
    const item: OutboxItem = {
      accountKey: "1",
      xUserId: "1",
      handle: "spammer",
      idUnknown: false,
      action: baseAction,
    };
    const args = outboxItemToRecordArgs(item);
    expect(args.xUserId).toBe("1");
    expect(args.aliasKey).toBeUndefined();
    expect(args.idUnknown).toBe(false);
    expect(args.clientActionId).toBe("a1");
  });

  test("CW-02 keys by @handle and omits aliasKey when the id is still unknown", () => {
    const item: OutboxItem = {
      accountKey: "@ghost",
      handle: "ghost",
      idUnknown: true,
      action: baseAction,
    };
    const args = outboxItemToRecordArgs(item);
    expect(args.xUserId).toBe("@ghost");
    expect(args.aliasKey).toBeUndefined();
    expect(args.idUnknown).toBe(true);
  });

  test("CW-03 sends aliasKey once an id is learned for a handle-first account", () => {
    const item: OutboxItem = {
      accountKey: "@ghost",
      xUserId: "1",
      handle: "ghost",
      idUnknown: false,
      action: baseAction,
    };
    const args = outboxItemToRecordArgs(item);
    expect(args.xUserId).toBe("1");
    expect(args.aliasKey).toBe("@ghost");
  });

  test("CW-04 passes through which of your accounts performed the action", () => {
    const item: OutboxItem = {
      accountKey: "1",
      xUserId: "1",
      handle: "spammer",
      idUnknown: false,
      action: { ...baseAction, fromAccount: "alt1" },
    };
    const args = outboxItemToRecordArgs(item);
    expect(args.fromAccount).toBe("alt1");
  });
});

describe("outboxToRecordBatches (batched cloud push mapping)", () => {
  const item = (actionId: string): OutboxItem => ({
    accountKey: actionId,
    xUserId: actionId,
    handle: `user_${actionId}`,
    idUnknown: false,
    action: { actionId, kind: "block", at: 1, source: "reply-bar" },
  });

  test("CW-05 splits the outbox into chunks of at most `size`, preserving order", () => {
    const items = [item("a"), item("b"), item("c"), item("d"), item("e")];
    const batches = outboxToRecordBatches(items, 2);

    expect(batches.map((batch) => batch.items.length)).toEqual([2, 2, 1]);
    expect(batches.map((batch) => batch.actionIds)).toEqual([["a", "b"], ["c", "d"], ["e"]]);
    // Each chunk's args are exactly the per-item mapping, in order.
    expect(batches[0]!.args).toEqual([
      outboxItemToRecordArgs(items[0]!),
      outboxItemToRecordArgs(items[1]!),
    ]);
    expect(batches.flatMap((batch) => batch.items)).toEqual(items);
  });

  test("CW-06 an empty outbox maps to no batches", () => {
    expect(outboxToRecordBatches([], 50)).toEqual([]);
  });

  test("CW-07 a degenerate chunk size clamps to 1 instead of looping forever", () => {
    const items = [item("a"), item("b")];
    expect(outboxToRecordBatches(items, 0).map((batch) => batch.actionIds)).toEqual([["a"], ["b"]]);
    expect(outboxToRecordBatches(items, -3)).toHaveLength(2);
    expect(outboxToRecordBatches(items, 1.9)).toHaveLength(2); // fraction truncates to 1
  });
});

describe("compact blocked wire codecs", () => {
  test("CW-08 encodes and decodes empty blocked push payloads", () => {
    const encoded = encodeCompactBlockedPush([]);
    expect(encoded).toEqual({ b: 0, a: [] });
    expect(decodeCompactBlockedPush(encoded)).toEqual([]);
  });

  test("CW-09 round-trips all kind and source variants with min-timestamp delta", () => {
    const actions: RecordActionArgs[] = [
      {
        xUserId: "101",
        handle: "u_block_reply",
        idUnknown: false,
        kind: "block",
        at: 1_700_000_005_000,
        source: "reply-bar",
        clientActionId: "c1",
      },
      {
        xUserId: "102",
        handle: "u_mute_popup",
        idUnknown: false,
        kind: "mute",
        at: 1_700_000_001_000,
        source: "popup",
        clientActionId: "c2",
      },
      {
        xUserId: "103",
        handle: "u_unblock_import",
        idUnknown: false,
        kind: "unblock",
        at: 1_700_000_002_000,
        source: "import",
        clientActionId: "c3",
      },
      {
        xUserId: "104",
        handle: "u_block_bg",
        idUnknown: true,
        kind: "block",
        at: 1_700_000_003_000,
        source: "background",
        clientActionId: "c4",
      },
      {
        xUserId: "105",
        handle: "u_mute_auto",
        idUnknown: false,
        kind: "mute",
        at: 1_700_000_004_000,
        source: "auto",
        clientActionId: "c5",
      },
    ];

    const encoded = encodeCompactBlockedPush(actions);
    expect(encoded).toEqual({
      b: 1_700_000_001_000,
      a: [
        ["101", "u_block_reply", 0, 4_000, 0, "c1", 0],
        ["102", "u_mute_popup", 1, 0, 1, "c2", 0],
        ["103", "u_unblock_import", 2, 1_000, 2, "c3", 0],
        ["104", "u_block_bg", 0, 2_000, 3, "c4", 1],
        ["105", "u_mute_auto", 1, 3_000, 4, "c5", 0],
      ],
    });
    expect(decodeCompactBlockedPush(encoded)).toEqual(actions);
  });

  test("CW-10 round-trips idUnknown booleans and all fromAccount/aliasKey combinations", () => {
    const actions: RecordActionArgs[] = [
      {
        xUserId: "1",
        handle: "neither",
        idUnknown: false,
        kind: "block",
        at: 100,
        source: "reply-bar",
        clientActionId: "id-none",
      },
      {
        xUserId: "@only_from",
        handle: "only_from",
        idUnknown: true,
        kind: "mute",
        at: 110,
        source: "popup",
        clientActionId: "id-from",
        fromAccount: "alt1",
      },
      {
        xUserId: "3",
        handle: "only_alias",
        idUnknown: false,
        kind: "unblock",
        at: 120,
        source: "import",
        clientActionId: "id-alias",
        aliasKey: "@only_alias",
      },
      {
        xUserId: "4",
        handle: "both_opts",
        idUnknown: false,
        kind: "block",
        at: 130,
        source: "auto",
        clientActionId: "id-both",
        fromAccount: "alt2",
        aliasKey: "@both_opts",
      },
    ];

    const encoded = encodeCompactBlockedPush(actions);
    expect(encoded.a).toEqual([
      ["1", "neither", 0, 0, 0, "id-none", 0],
      ["@only_from", "only_from", 1, 10, 1, "id-from", 1, "alt1"],
      ["3", "only_alias", 2, 20, 2, "id-alias", 0, "", "@only_alias"],
      ["4", "both_opts", 0, 30, 4, "id-both", 0, "alt2", "@both_opts"],
    ]);

    const decoded = decodeCompactBlockedPush(encoded);
    expect(decoded).toEqual(actions);
    expect("fromAccount" in decoded[0]!).toBe(false);
    expect("aliasKey" in decoded[0]!).toBe(false);
    expect("aliasKey" in decoded[1]!).toBe(false);
    expect("fromAccount" in decoded[2]!).toBe(false);
  });

  test("CW-11 rejects unknown kind or source codes when decoding blocked push rows", () => {
    expect(() =>
      decodeCompactBlockedPush({
        b: 0,
        a: [["1", "bad_kind", 9, 0, 0, "c1", 0]],
      }),
    ).toThrow("Invalid compact kind code: 9");
    expect(() =>
      decodeCompactBlockedPush({
        b: 0,
        a: [["1", "bad_source", 0, 0, 9, "c2", 0]],
      }),
    ).toThrow("Invalid compact source code: 9");
  });

  test("CW-12 encodes and decodes empty blocked pull payloads", () => {
    const encoded = encodeCompactBlockedPull([], 42);
    expect(encoded).toEqual({ c: 42, b: 0, r: [] });
    expect(decodeCompactBlockedPull(encoded)).toEqual({ items: [], cursor: 42 });
  });

  test("CW-13 round-trips all idUnknown/status flag combinations and timestamps on pull", () => {
    const accounts: RemoteAccount[] = [
      {
        xUserId: "1",
        handle: "known_active",
        idUnknown: false,
        firstActionAt: 1_700_000_005_000,
        lastActionAt: 1_700_000_015_000,
        blockCount: 2,
        muteCount: 0,
        status: "active",
      },
      {
        xUserId: "@ghost",
        handle: "ghost",
        idUnknown: true,
        firstActionAt: 1_700_000_001_000,
        lastActionAt: 1_700_000_001_000,
        blockCount: 0,
        muteCount: 1,
        status: "active",
      },
      {
        xUserId: "2",
        handle: "known_unblocked",
        idUnknown: false,
        firstActionAt: 1_700_000_002_000,
        lastActionAt: 1_700_000_008_000,
        blockCount: 3,
        muteCount: 1,
        status: "unblocked",
      },
      {
        xUserId: "@phantom",
        handle: "phantom",
        idUnknown: true,
        firstActionAt: 1_700_000_003_000,
        lastActionAt: 1_700_000_004_000,
        blockCount: 1,
        muteCount: 2,
        status: "unblocked",
      },
    ];

    const encoded = encodeCompactBlockedPull(accounts, 1_700_000_020_000);
    expect(encoded).toEqual({
      c: 1_700_000_020_000,
      b: 1_700_000_001_000,
      r: [
        ["1", "known_active", 0, 4_000, 10_000, 2, 0],
        ["@ghost", "ghost", 1, 0, 0, 0, 1],
        ["2", "known_unblocked", 2, 1_000, 6_000, 3, 1],
        ["@phantom", "phantom", 3, 2_000, 1_000, 1, 2],
      ],
    });
    expect(decodeCompactBlockedPull(encoded)).toEqual({
      items: accounts,
      cursor: 1_700_000_020_000,
    });
  });

  test("CW-14 cuts serialized JSON wire bytes by over 50% on 50-item push and 200/1000-item pulls", () => {
    const encoder = new TextEncoder();
    const pushActions: RecordActionArgs[] = Array.from({ length: 50 }, (_, i) => ({
      xUserId: `10000000000000000${i}`,
      handle: `spammer_${i}`,
      idUnknown: i % 5 === 0,
      kind: i % 3 === 0 ? "block" : i % 3 === 1 ? "mute" : "unblock",
      at: 1_700_000_000_000 + i * 1_000,
      source: "reply-bar",
      clientActionId: `act-${i.toString().padStart(4, "0")}`,
    }));
    const compactPushBytes = encoder.encode(
      JSON.stringify(encodeCompactBlockedPush(pushActions)),
    ).length;
    const plainPushBytes = encoder.encode(JSON.stringify({ actions: pushActions })).length;
    expect(compactPushBytes).toBeLessThan(plainPushBytes * 0.5);

    for (const count of [200, 1000]) {
      const pullAccounts: RemoteAccount[] = Array.from({ length: count }, (_, i) => ({
        xUserId: `10000000000000000${i}`,
        handle: `spammer_${i}`,
        idUnknown: false,
        firstActionAt: 1_700_000_000_000 + i * 1_000,
        lastActionAt: 1_700_000_050_000 + i * 1_000,
        blockCount: 1,
        muteCount: i % 2,
        status: i % 4 === 0 ? "unblocked" : "active",
      }));
      const cursor = 1_700_001_000_000;
      const compactPullBytes = encoder.encode(
        JSON.stringify(encodeCompactBlockedPull(pullAccounts, cursor)),
      ).length;
      const plainPullBytes = encoder.encode(JSON.stringify({ items: pullAccounts, cursor })).length;
      expect(compactPullBytes).toBeLessThan(plainPullBytes * 0.5);
    }
  });
});
