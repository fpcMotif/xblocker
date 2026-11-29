import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  applyWhitelistUpsert,
  reconcileWhitelist,
  type RemoteWhitelistEntry,
  type WhitelistEntryRollup,
  type WhitelistOutboxItem,
  type WhitelistUpsertInput,
} from "../../packages/storage/whitelist-merge";

const RUNS = { numRuns: 1000, seed: 20261129 };

const statusArb = fc.constantFrom<"active" | "removed">("active", "removed");
const lowerHandleArb = fc.constantFrom("a", "b", "c", "d");
const casedHandleArb = fc.constantFrom("a", "A", "b", "B", "c", "d");

const upsertArb: fc.Arbitrary<WhitelistUpsertInput> = fc.record({
  handle: fc.constant("a"),
  status: statusArb,
  updatedAt: fc.integer({ min: 0, max: 30 }),
  clientActionId: fc.string({ minLength: 1, maxLength: 4 }),
});

function foldUpserts(inputs: WhitelistUpsertInput[]): WhitelistEntryRollup | undefined {
  let row: WhitelistEntryRollup | undefined;
  for (const input of inputs) row = applyWhitelistUpsert(row, input) ?? row;
  return row;
}

const remoteArb: fc.Arbitrary<RemoteWhitelistEntry[]> = fc.uniqueArray(
  fc.record({
    handle: lowerHandleArb,
    status: statusArb,
    updatedAt: fc.integer({ min: 0, max: 30 }),
  }),
  { maxLength: 4, selector: (row) => row.handle },
);

const uniqueLocalArb: fc.Arbitrary<string[]> = fc.uniqueArray(casedHandleArb, {
  maxLength: 5,
  selector: (handle) => handle.toLowerCase(),
});

const pendingArb: fc.Arbitrary<WhitelistOutboxItem[]> = fc.array(
  fc.record({
    handle: casedHandleArb,
    status: statusArb,
    at: fc.integer({ min: 0, max: 30 }),
    actionId: fc.uuid(),
  }),
  { maxLength: 4 },
);

describe("applyWhitelistUpsert, the cloud last-write-wins fold", () => {
  test("a replay of the action that wrote the row is a no-op", () => {
    fc.assert(
      fc.property(fc.option(upsertArb, { nil: undefined }), upsertArb, (prior, input) => {
        const row = foldUpserts(prior ? [prior, input] : [input]);
        expect(applyWhitelistUpsert(row, input)).toBeUndefined();
      }),
      RUNS,
    );
  });

  test("with distinct timestamps, any arrival order converges on the newest decision", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(upsertArb, { minLength: 1, maxLength: 6, selector: (u) => u.updatedAt })
          .chain((inputs) =>
            fc.tuple(
              fc.constant(inputs),
              fc.shuffledSubarray(inputs, { minLength: inputs.length, maxLength: inputs.length }),
            ),
          ),
        ([inputs, shuffled]) => {
          const newest = inputs.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
          const row = foldUpserts(shuffled);
          expect(row?.status).toBe(newest.status);
          expect(row?.updatedAt).toBe(newest.updatedAt);
        },
      ),
      RUNS,
    );
  });

  test("updatedAt on the row never decreases", () => {
    fc.assert(
      fc.property(fc.array(upsertArb, { minLength: 1, maxLength: 10 }), (inputs) => {
        let row: WhitelistEntryRollup | undefined;
        for (const input of inputs) {
          const next = applyWhitelistUpsert(row, input) ?? row;
          if (row && next) expect(next.updatedAt).toBeGreaterThanOrEqual(row.updatedAt);
          row = next;
        }
      }),
      RUNS,
    );
  });

  test.failing("a retried push is a no-op even after another device wrote the row", () => {
    const first: WhitelistUpsertInput = {
      handle: "a",
      status: "active",
      updatedAt: 0,
      clientActionId: "x",
    };
    const second: WhitelistUpsertInput = {
      handle: "a",
      status: "removed",
      updatedAt: 0,
      clientActionId: "y",
    };
    const settled = foldUpserts([first, second]);
    expect(foldUpserts([first, second, first])).toEqual(settled);
  });

  test.failing("a retried push is a no-op, seeded property", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(upsertArb, {
          minLength: 1,
          maxLength: 5,
          selector: (u) => u.clientActionId,
        }),
        fc.nat(4),
        (inputs, pick) => {
          const replay = inputs[pick % inputs.length];
          if (!replay) return;
          expect(foldUpserts([...inputs, replay])).toEqual(foldUpserts(inputs));
        },
      ),
      RUNS,
    );
  });
});

describe("reconcileWhitelist, the client pull merge", () => {
  test("is idempotent", () => {
    fc.assert(
      fc.property(uniqueLocalArb, remoteArb, pendingArb, (local, remote, pending) => {
        const once = reconcileWhitelist(local, remote, pending);
        expect(reconcileWhitelist(once, remote, pending)).toEqual(once);
      }),
      RUNS,
    );
  });

  test("keeps the list free of case-insensitive duplicates", () => {
    fc.assert(
      fc.property(uniqueLocalArb, remoteArb, pendingArb, (local, remote, pending) => {
        const next = reconcileWhitelist(local, remote, pending);
        expect(new Set(next.map((h) => h.toLowerCase())).size).toBe(next.length);
      }),
      RUNS,
    );
  });

  test("with nothing pending, each remote handle's membership equals its row status", () => {
    fc.assert(
      fc.property(uniqueLocalArb, remoteArb, (local, remote) => {
        const next = new Set(reconcileWhitelist(local, remote, []).map((h) => h.toLowerCase()));
        for (const row of remote) expect(next.has(row.handle)).toBe(row.status === "active");
      }),
      RUNS,
    );
  });

  test("a pending change at or after the row's time keeps the local membership", () => {
    fc.assert(
      fc.property(uniqueLocalArb, remoteArb, pendingArb, (local, remote, pending) => {
        const before = new Set(local.map((h) => h.toLowerCase()));
        const after = new Set(
          reconcileWhitelist(local, remote, pending).map((h) => h.toLowerCase()),
        );
        for (const row of remote) {
          const latest = Math.max(
            ...pending.filter((p) => p.handle.toLowerCase() === row.handle).map((p) => p.at),
          );
          if (latest >= row.updatedAt) expect(after.has(row.handle)).toBe(before.has(row.handle));
        }
      }),
      RUNS,
    );
  });

  test("never touches a handle that no remote row names", () => {
    fc.assert(
      fc.property(uniqueLocalArb, remoteArb, pendingArb, (local, remote, pending) => {
        const named = new Set(remote.map((row) => row.handle));
        const next = reconcileWhitelist(local, remote, pending);
        expect(next.filter((h) => !named.has(h.toLowerCase()))).toEqual(
          local.filter((h) => !named.has(h.toLowerCase())),
        );
      }),
      RUNS,
    );
  });

  test.failing("a removed row drops every case variant of the handle", () => {
    const next = reconcileWhitelist(
      ["a", "a"],
      [{ handle: "a", status: "removed", updatedAt: 0 }],
      [],
    );
    expect(next.map((h) => h.toLowerCase())).not.toContain("a");
  });

  test.failing("a removed row drops every case variant, seeded property", () => {
    fc.assert(
      fc.property(fc.array(casedHandleArb, { maxLength: 5 }), (local) => {
        const next = reconcileWhitelist(
          local,
          [{ handle: "a", status: "removed", updatedAt: 0 }],
          [],
        );
        expect(next.map((h) => h.toLowerCase())).not.toContain("a");
      }),
      RUNS,
    );
  });
});
