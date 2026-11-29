import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  accountKeyFor,
  applyAccountRollup,
  foldAccountSnapshot,
  mergeBlockedAccount,
  sumAccountRollups,
  summarizeAccounts,
  type AccountRollup,
  type AccountRollupInput,
  type BlockActionKind,
  type BlockedAccount,
  type BlockedStatus,
  type RemoteAccountSnapshot,
} from "../../packages/storage/blocked-merge";

const RUNS = { numRuns: 1000, seed: 20261129 };

const kindArb = fc.constantFrom<BlockActionKind>("block", "mute", "unblock");
const statusArb = fc.constantFrom<BlockedStatus>("active", "unblocked");
const handleArb = fc.constantFrom("foo", "Foo", "bar");

const rollupInputArb: fc.Arbitrary<AccountRollupInput> = fc
  .record({
    handle: handleArb,
    xUserId: fc.option(fc.constantFrom("1", "2"), { nil: undefined }),
    kind: kindArb,
    at: fc.integer({ min: 0, max: 20 }),
  })
  .map(({ xUserId, ...rest }) =>
    xUserId === undefined ? { ...rest, idUnknown: true } : { ...rest, xUserId, idUnknown: false },
  );

const rollupArb: fc.Arbitrary<AccountRollup> = fc
  .record({
    handle: handleArb,
    idUnknown: fc.boolean(),
    first: fc.integer({ min: 0, max: 50 }),
    span: fc.integer({ min: 0, max: 50 }),
    blockCount: fc.nat(20),
    muteCount: fc.nat(20),
    status: statusArb,
  })
  .map(({ first, span, ...rest }) => ({
    ...rest,
    firstActionAt: first,
    lastActionAt: first + span,
  }));

const localAccountArb: fc.Arbitrary<BlockedAccount> = fc
  .tuple(rollupArb, fc.option(fc.constantFrom("1", "2"), { nil: undefined }))
  .map(([rollup, xUserId]) => ({
    ...rollup,
    ...(xUserId === undefined ? { idUnknown: true } : { xUserId, idUnknown: rollup.idUnknown }),
    key: xUserId ?? "@foo",
    actions: [],
  }));

const remoteArb: fc.Arbitrary<RemoteAccountSnapshot> = fc
  .tuple(rollupArb, fc.constantFrom("1", "2", "@foo"))
  .map(([rollup, xUserId]) => ({
    xUserId,
    handle: rollup.handle,
    idUnknown: xUserId.startsWith("@"),
    firstActionAt: rollup.firstActionAt,
    lastActionAt: rollup.lastActionAt,
    blockCount: rollup.blockCount,
    muteCount: rollup.muteCount,
    status: rollup.status,
  }));

function foldActions(inputs: AccountRollupInput[]): AccountRollup | undefined {
  let rollup: AccountRollup | undefined;
  for (const input of inputs) rollup = applyAccountRollup(rollup, input);
  return rollup;
}

function rollupOf(account: BlockedAccount): AccountRollup {
  const { key: _key, actions: _actions, ...rollup } = account;
  return rollup;
}

describe("applyAccountRollup, the +1 operator", () => {
  test("firstActionAt <= lastActionAt and both equal the min and max action time", () => {
    fc.assert(
      fc.property(fc.array(rollupInputArb, { minLength: 1, maxLength: 12 }), (inputs) => {
        const rollup = foldActions(inputs);
        const times = inputs.map((input) => input.at);
        expect(rollup?.firstActionAt).toBe(Math.min(...times));
        expect(rollup?.lastActionAt).toBe(Math.max(...times));
      }),
      RUNS,
    );
  });

  test("counts equal the number of block and mute actions, in any order", () => {
    fc.assert(
      fc.property(fc.array(rollupInputArb, { minLength: 1, maxLength: 12 }), (inputs) => {
        const rollup = foldActions(inputs);
        expect(rollup?.blockCount).toBe(inputs.filter((input) => input.kind === "block").length);
        expect(rollup?.muteCount).toBe(inputs.filter((input) => input.kind === "mute").length);
      }),
      RUNS,
    );
  });

  test("a known xUserId never regresses and idUnknown only ever clears", () => {
    fc.assert(
      fc.property(fc.array(rollupInputArb, { minLength: 1, maxLength: 12 }), (inputs) => {
        let rollup: AccountRollup | undefined;
        for (const input of inputs) {
          const next = applyAccountRollup(rollup, input);
          if (rollup?.xUserId !== undefined) expect(next.xUserId).toBeDefined();
          if (rollup && !rollup.idUnknown) expect(next.idUnknown).toBe(false);
          rollup = next;
        }
        expect(rollup?.idUnknown).toBe(inputs.every((input) => input.idUnknown));
      }),
      RUNS,
    );
  });

  test.failing("status follows the latest action by time, whatever order actions arrive in", () => {
    const inputs: AccountRollupInput[] = [
      { handle: "foo", idUnknown: true, kind: "unblock", at: 1 },
      { handle: "foo", idUnknown: true, kind: "block", at: 0 },
    ];
    expect(foldActions(inputs)?.status).toBe("unblocked");
  });

  test.failing("status follows the latest action by time, seeded property", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(rollupInputArb, {
            minLength: 1,
            maxLength: 8,
            selector: (input) => input.at,
          })
          .chain((inputs) =>
            fc.tuple(
              fc.constant(inputs),
              fc.shuffledSubarray(inputs, { minLength: inputs.length, maxLength: inputs.length }),
            ),
          ),
        ([inputs, arrival]) => {
          const latest = inputs.reduce((a, b) => (b.at > a.at ? b : a));
          expect(foldActions(arrival)?.status).toBe(
            latest.kind === "unblock" ? "unblocked" : "active",
          );
        },
      ),
      RUNS,
    );
  });

  test("status follows the latest action by time when actions arrive in time order", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(rollupInputArb, {
          minLength: 1,
          maxLength: 12,
          selector: (input) => input.at,
        }),
        (inputs) => {
          const ordered = inputs.toSorted((a, b) => a.at - b.at);
          const latest = ordered[ordered.length - 1];
          expect(foldActions(ordered)?.status).toBe(
            latest?.kind === "unblock" ? "unblocked" : "active",
          );
        },
      ),
      RUNS,
    );
  });
});

describe("sumAccountRollups, the SUM operator", () => {
  test("counts and time bounds are commutative", () => {
    fc.assert(
      fc.property(rollupArb, rollupArb, (a, b) => {
        const ab = sumAccountRollups(a, b);
        const ba = sumAccountRollups(b, a);
        expect([
          ab.blockCount,
          ab.muteCount,
          ab.firstActionAt,
          ab.lastActionAt,
          ab.idUnknown,
        ]).toEqual([ba.blockCount, ba.muteCount, ba.firstActionAt, ba.lastActionAt, ba.idUnknown]);
      }),
      RUNS,
    );
  });

  test("is associative", () => {
    fc.assert(
      fc.property(rollupArb, rollupArb, rollupArb, (a, b, c) => {
        expect(sumAccountRollups(sumAccountRollups(a, b), c)).toEqual(
          sumAccountRollups(a, sumAccountRollups(b, c)),
        );
      }),
      RUNS,
    );
  });

  test("keeps firstActionAt <= lastActionAt and never lowers a count", () => {
    fc.assert(
      fc.property(rollupArb, rollupArb, (a, b) => {
        const sum = sumAccountRollups(a, b);
        expect(sum.firstActionAt).toBeLessThanOrEqual(sum.lastActionAt);
        expect(sum.blockCount).toBeGreaterThanOrEqual(Math.max(a.blockCount, b.blockCount));
        expect(sum.muteCount).toBeGreaterThanOrEqual(Math.max(a.muteCount, b.muteCount));
      }),
      RUNS,
    );
  });
});

describe("foldAccountSnapshot, the max operator", () => {
  test("is idempotent", () => {
    fc.assert(
      fc.property(localAccountArb, remoteArb, (local, row) => {
        const once = foldAccountSnapshot(local, row);
        expect(foldAccountSnapshot(once, row)).toEqual(once);
      }),
      RUNS,
    );
  });

  test("never lowers a count, never widens past either side, keeps the time order", () => {
    fc.assert(
      fc.property(localAccountArb, remoteArb, (local, row) => {
        const next = foldAccountSnapshot(local, row);
        expect(next.blockCount).toBe(Math.max(local.blockCount, row.blockCount));
        expect(next.muteCount).toBe(Math.max(local.muteCount, row.muteCount));
        expect(next.firstActionAt).toBeLessThanOrEqual(next.lastActionAt);
        expect(next.key).toBe(local.key);
        expect(next.actions).toBe(local.actions);
      }),
      RUNS,
    );
  });

  test("never adopts a remote @handle pseudo-id as xUserId", () => {
    fc.assert(
      fc.property(localAccountArb, remoteArb, (local, row) => {
        expect(foldAccountSnapshot(local, row).xUserId?.startsWith("@") ?? false).toBe(false);
      }),
      RUNS,
    );
  });

  test("folding two remote rows commutes on counts and time bounds", () => {
    fc.assert(
      fc.property(localAccountArb, remoteArb, remoteArb, (local, r1, r2) => {
        const a = foldAccountSnapshot(foldAccountSnapshot(local, r1), r2);
        const b = foldAccountSnapshot(foldAccountSnapshot(local, r2), r1);
        expect([a.blockCount, a.muteCount, a.firstActionAt, a.lastActionAt, a.idUnknown]).toEqual([
          b.blockCount,
          b.muteCount,
          b.firstActionAt,
          b.lastActionAt,
          b.idUnknown,
        ]);
      }),
      RUNS,
    );
  });

  test.failing("folding two remote rows commutes on status", () => {
    const local: BlockedAccount = {
      key: "1",
      handle: "foo",
      idUnknown: false,
      xUserId: "1",
      firstActionAt: 0,
      lastActionAt: 0,
      blockCount: 0,
      muteCount: 0,
      status: "active",
      actions: [],
    };
    const r1: RemoteAccountSnapshot = {
      xUserId: "1",
      handle: "foo",
      idUnknown: false,
      firstActionAt: 1,
      lastActionAt: 1,
      blockCount: 0,
      muteCount: 0,
      status: "active",
    };
    const r2: RemoteAccountSnapshot = { ...r1, status: "unblocked" };
    expect(foldAccountSnapshot(foldAccountSnapshot(local, r1), r2).status).toBe(
      foldAccountSnapshot(foldAccountSnapshot(local, r2), r1).status,
    );
  });

  test.failing("folding two remote rows commutes on handle and status, seeded property", () => {
    const local: BlockedAccount = {
      key: "1",
      handle: "foo",
      idUnknown: false,
      xUserId: "1",
      firstActionAt: 0,
      lastActionAt: 0,
      blockCount: 0,
      muteCount: 0,
      status: "active",
      actions: [],
    };
    const rowArb = remoteArb.map((row) => ({ ...row, xUserId: "1", idUnknown: false }));
    fc.assert(
      fc.property(rowArb, rowArb, (r1, r2) => {
        const a = foldAccountSnapshot(foldAccountSnapshot(local, r1), r2);
        const b = foldAccountSnapshot(foldAccountSnapshot(local, r2), r1);
        expect([a.handle, a.status]).toEqual([b.handle, b.status]);
      }),
      RUNS,
    );
  });
});

describe("mergeBlockedAccount", () => {
  test("keeps the existing key, appends exactly one action, and matches the +1 rollup", () => {
    let n = 0;
    const genId = () => `g${++n}`;
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            handle: handleArb,
            kind: kindArb,
            at: fc.integer({ min: 0, max: 20 }),
            xUserId: fc.option(fc.constantFrom("1", "2"), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        (inputs) => {
          let account: BlockedAccount | undefined;
          for (const { xUserId, ...rest } of inputs) {
            const input = {
              ...rest,
              source: "popup" as const,
              ...(xUserId === undefined ? undefined : { xUserId }),
            };
            const next = mergeBlockedAccount(account, input, 0, genId);
            if (account) expect(next.key).toBe(account.key);
            expect(next.actions.length).toBe((account?.actions.length ?? 0) + 1);
            expect(rollupOf(next)).toEqual(
              applyAccountRollup(account ? rollupOf(account) : undefined, {
                handle: rest.handle,
                idUnknown: xUserId === undefined,
                ...(xUserId === undefined ? undefined : { xUserId }),
                kind: rest.kind,
                at: rest.at,
              }),
            );
            account = next;
          }
        },
      ),
      RUNS,
    );
  });
});

describe("accountKeyFor", () => {
  test("is the xUserId when known, else @ plus the lower-cased handle", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_]{1,15}$/),
        fc.boolean(),
        fc.option(fc.stringMatching(/^[1-9][0-9]{0,18}$/), { nil: undefined }),
        (handle, withAt, xUserId) => {
          const raw = withAt ? `@${handle}` : handle;
          const key = accountKeyFor({ handle: raw, ...(xUserId ? { xUserId } : undefined) });
          expect(key).toBe(xUserId ?? `@${handle.toLowerCase()}`);
        },
      ),
      RUNS,
    );
  });

  test.failing("ignores whitespace around a handle like the @ prefix it strips", () => {
    expect(accountKeyFor({ handle: "\t@a" })).toBe(accountKeyFor({ handle: "a" }));
  });

  test.failing("ignores whitespace around a handle, seeded property", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,5}$/),
        fc.stringMatching(/^[ \t]{0,3}@?[ \t]{0,3}$/),
        fc.stringMatching(/^[ \t]{0,3}$/),
        (handle, before, after) => {
          expect(accountKeyFor({ handle: `${before}${handle}${after}` })).toBe(
            accountKeyFor({ handle }),
          );
        },
      ),
      RUNS,
    );
  });
});

describe("summarizeAccounts", () => {
  test("is additive over concatenation and bounded by the account count", () => {
    fc.assert(
      fc.property(
        fc.array(localAccountArb, { maxLength: 8 }),
        fc.array(localAccountArb, { maxLength: 8 }),
        (a, b) => {
          const sa = summarizeAccounts(a);
          const sb = summarizeAccounts(b);
          const sab = summarizeAccounts([...a, ...b]);
          expect(sab).toEqual({
            accounts: sa.accounts + sb.accounts,
            blocked: sa.blocked + sb.blocked,
            muted: sa.muted + sb.muted,
          });
          expect(sab.blocked).toBeLessThanOrEqual(sab.accounts);
          expect(sab.muted).toBeLessThanOrEqual(sab.accounts);
        },
      ),
      RUNS,
    );
  });
});
