// Catalog: CS-* (shared cloud-sync UI orchestration).
import { beforeEach, describe, expect, test } from "bun:test";

import type { OutboxItem, RemoteAccount } from "../../storage/blocked-store.ts";
import { createCloudSyncSession, formatSyncAge, mapSyncOutcomeToState } from "../cloud-session.ts";
import { SYNC_META_KEY, SYNC_STALE_MS, type CloudAdapter } from "../sync-engine.ts";
import { resetTestEnvironment, storageFake } from "../../../test/setup.ts";

function pendingItem(actionId: string): OutboxItem {
  return {
    accountKey: "1",
    xUserId: "1",
    handle: "spammer",
    idUnknown: false,
    action: { actionId, kind: "block", at: 1, source: "reply-bar" },
  };
}

function makeAdapter(
  overrides: {
    configured?: boolean;
    push?: (items: OutboxItem[]) => Promise<string[]>;
    pull?: () => Promise<RemoteAccount[]>;
  } = {},
) {
  const calls = { isConfigured: 0, push: 0, pull: 0 };
  const adapter: CloudAdapter = {
    isConfigured() {
      calls.isConfigured += 1;
      return overrides.configured ?? true;
    },
    async push(items) {
      calls.push += 1;
      return overrides.push?.(items) ?? items.map((item) => item.action.actionId);
    },
    async pull() {
      calls.pull += 1;
      return overrides.pull?.() ?? [];
    },
    async clear() {},
  };
  return { adapter, calls };
}

function forbiddenLoader(): Promise<CloudAdapter> {
  throw new Error("loadAdapter must not run");
}

async function waitUntil(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (check()) return;
    await Promise.resolve();
  }
  throw new Error("condition did not settle");
}

async function flushStorageMicrotasks(): Promise<void> {
  for (let round = 0; round < 40; round += 1) {
    storageFake.flush();
    await Promise.resolve();
  }
}

/** A pull override that defers only the FIRST collection's pull — the second
 *  collection's pull resolves immediately, so a test controlling "the sync is stuck
 *  mid-pull" doesn't wedge on the whitelist's follow-up pull. */
function deferredFirstPull(resolve: { current?: (rows: RemoteAccount[]) => void }) {
  let pullCalls = 0;
  return (): Promise<RemoteAccount[]> => {
    pullCalls += 1;
    if (pullCalls > 1) return Promise.resolve([]);
    return new Promise((res) => {
      resolve.current = res;
    });
  };
}

beforeEach(() => {
  resetTestEnvironment();
});

describe("formatSyncAge", () => {
  test("CS-01 formats the shared coarse age strings", () => {
    const now = 10 * 24 * 60 * 60_000;
    expect(formatSyncAge({}, now)).toBe("Never synced.");
    expect(formatSyncAge({ lastSyncAt: now - 10_000 }, now)).toBe("Synced just now.");
    expect(formatSyncAge({ lastSyncAt: now - 5 * 60_000 }, now)).toBe("Synced 5m ago.");
    expect(formatSyncAge({ lastSyncAt: now - 3 * 60 * 60_000 }, now)).toBe("Synced 3h ago.");
    expect(formatSyncAge({ lastSyncAt: now - 2 * 24 * 60 * 60_000 }, now)).toBe("Synced 2d ago.");
    expect(formatSyncAge({ lastSyncAt: now + 60_000 }, now)).toBe("Synced just now.");
  });
});

describe("mapSyncOutcomeToState", () => {
  test("CS-02 maps unconfigured, synced, and skipped outcomes", () => {
    expect(mapSyncOutcomeToState({ status: "unconfigured" }, {}, 0)).toEqual({
      state: "unconfigured",
      detail: "",
    });
    expect(
      mapSyncOutcomeToState({ status: "synced", pushed: 1, pulled: 0, at: 1000 }, {}, 1000),
    ).toEqual({ state: "idle", detail: "Synced just now." });
    expect(mapSyncOutcomeToState({ status: "skipped" }, { lastSyncAt: 0 }, 5 * 60_000)).toEqual({
      state: "idle",
      detail: "Synced 5m ago.",
    });
  });
});

describe("runManual", () => {
  test("CS-03 runs unconditionally, drains the outbox, and stamps sync meta", async () => {
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    const { adapter, calls } = makeAdapter();
    const session = createCloudSyncSession({
      loadAdapter: async () => adapter,
      now: () => 12345,
    });

    expect(await session.runManual()).toEqual({
      outcome: { status: "synced", pushed: 1, pulled: 0, at: 12345 },
      state: "idle",
      detail: "Synced just now.",
    });
    // One manual sync drives BOTH collections through the injected adapter.
    expect(calls).toEqual({ isConfigured: 2, push: 1, pull: 2 });
    expect(storageFake.data["blockedOutbox"]).toEqual([]);
    expect(storageFake.data[SYNC_META_KEY]).toEqual({ lastSyncAt: 12345 });
    expect(storageFake.data["whitelistSyncMeta"]).toEqual({ lastSyncAt: 12345 });
  });

  test("CS-04 reports an unconfigured adapter without touching meta", async () => {
    const { adapter, calls } = makeAdapter({ configured: false });
    const session = createCloudSyncSession({ loadAdapter: async () => adapter });

    expect(await session.runManual()).toEqual({
      outcome: { status: "unconfigured" },
      state: "unconfigured",
      detail: "",
    });
    expect(calls).toEqual({ isConfigured: 1, push: 0, pull: 0 });
    expect(storageFake.data[SYNC_META_KEY]).toBeUndefined();
  });

  test("CS-05 errors propagate and release the guard", async () => {
    const { adapter } = makeAdapter({
      pull: async () => {
        throw new Error("pull boom");
      },
    });
    const session = createCloudSyncSession({ loadAdapter: async () => adapter });

    const run = session.runManual();
    await expect(run).rejects.toThrow("pull boom");
    await run.catch(() => undefined);
    expect(session.isInFlight()).toBe(false);
  });

  test("CS-06 ignores a second manual sync while the first is pending", async () => {
    const release: { current?: (rows: RemoteAccount[]) => void } = {};
    const { adapter, calls } = makeAdapter({ pull: deferredFirstPull(release) });
    const session = createCloudSyncSession({
      loadAdapter: async () => adapter,
      now: () => 7,
    });

    const first = session.runManual();
    expect(session.isInFlight()).toBe(true);
    expect(await session.runManual()).toBeNull();

    await waitUntil(() => release.current !== undefined);
    release.current?.([]);
    expect((await first)?.outcome).toEqual({
      status: "synced",
      pushed: 0,
      pulled: 0,
      at: 7,
    });
    expect(session.isInFlight()).toBe(false);
    expect(calls.pull).toBe(2); // one pull per synced collection
  });
});

describe("runAutoOnOpen", () => {
  test("CS-07 fresh meta and no pending work skip before loading the adapter", async () => {
    storageFake.data[SYNC_META_KEY] = { lastSyncAt: 1000 };
    storageFake.data["whitelistSyncMeta"] = { lastSyncAt: 1000 };
    const session = createCloudSyncSession({
      loadAdapter: forbiddenLoader,
      now: () => 1000,
    });

    expect(await session.runAutoOnOpen(true)).toEqual({
      outcome: { status: "skipped" },
      state: "idle",
      detail: "Synced just now.",
    });
  });

  test("CS-08 the configured probe stays separate from the auto gate", async () => {
    storageFake.data[SYNC_META_KEY] = { lastSyncAt: 1000 };
    storageFake.data["whitelistSyncMeta"] = { lastSyncAt: 1000 };
    let probeCalls = 0;
    const session = createCloudSyncSession({
      loadAdapter: forbiddenLoader,
      probeConfigured: async () => {
        probeCalls += 1;
        return true;
      },
      now: () => 1000,
    });

    expect(await session.isBuildConfigured()).toBe(true);
    expect((await session.runAutoOnOpen(true)).outcome).toEqual({ status: "skipped" });
    expect(probeCalls).toBe(1);
  });

  test("CS-09 pending work proceeds through the gate", async () => {
    storageFake.data[SYNC_META_KEY] = { lastSyncAt: 1000 };
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    const { adapter, calls } = makeAdapter();
    let loadCalls = 0;
    let startCalls = 0;
    const session = createCloudSyncSession({
      loadAdapter: async () => {
        loadCalls += 1;
        return adapter;
      },
      now: () => 1000,
    });

    expect(
      await session.runAutoOnOpen(true, {
        onSyncStart: () => {
          startCalls += 1;
        },
      }),
    ).toEqual({
      outcome: { status: "synced", pushed: 1, pulled: 0, at: 1000 },
      state: "idle",
      detail: "Synced just now.",
    });
    expect(loadCalls).toBe(2); // one adapter load per synced collection
    expect(startCalls).toBe(1); // but the busy hook fires once for the whole run
    expect(calls.push).toBe(1);
    expect(calls.pull).toBe(2);
  });

  test("CS-10 stale meta proceeds without a push", async () => {
    storageFake.data[SYNC_META_KEY] = { lastSyncAt: 1000 };
    storageFake.data["whitelistSyncMeta"] = { lastSyncAt: 1000 };
    const { adapter, calls } = makeAdapter();
    const staleNow = 1000 + SYNC_STALE_MS + 1;
    const session = createCloudSyncSession({
      loadAdapter: async () => adapter,
      now: () => staleNow,
    });

    const result = await session.runAutoOnOpen(true);

    expect(result.outcome).toEqual({
      status: "synced",
      pushed: 0,
      pulled: 0,
      at: staleNow,
    });
    expect(calls.push).toBe(0);
    expect(calls.pull).toBe(2);
  });

  test("CS-11 disabled backup skips without loading the adapter", async () => {
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    const session = createCloudSyncSession({
      loadAdapter: forbiddenLoader,
      now: () => 1000,
    });

    expect(await session.runAutoOnOpen(false)).toEqual({
      outcome: { status: "skipped" },
      state: "idle",
      detail: "Never synced.",
    });
  });

  test("CS-12 failures map to error and release the guard", async () => {
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    const { adapter } = makeAdapter({
      pull: async () => {
        throw new Error("open boom");
      },
    });
    const session = createCloudSyncSession({ loadAdapter: async () => adapter });

    expect(await session.runAutoOnOpen(true)).toEqual({ state: "error", detail: "" });
    expect(session.isInFlight()).toBe(false);
  });

  test("CS-13 a manual sync already in flight blocks the auto pass", async () => {
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    const release: { current?: (rows: RemoteAccount[]) => void } = {};
    const { adapter, calls } = makeAdapter({ pull: deferredFirstPull(release) });
    let loadCalls = 0;
    const session = createCloudSyncSession({
      loadAdapter: async () => {
        loadCalls += 1;
        return adapter;
      },
      now: () => 7,
    });

    const manual = session.runManual();

    expect(await session.runAutoOnOpen(true)).toEqual({
      state: "syncing",
      detail: "",
    });
    expect(loadCalls).toBe(1);

    await waitUntil(() => release.current !== undefined);
    release.current?.([]);
    await manual;
    expect(calls.pull).toBe(2); // the manual run pulled both collections
  });

  test("CS-14 a manual sync started during auto preflight supersedes the auto pass", async () => {
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    storageFake.useManualDispatch();
    let resolveManualPull: ((rows: RemoteAccount[]) => void) | undefined;
    let pullAttempts = 0;
    const { adapter, calls } = makeAdapter({
      pull: () => {
        pullAttempts += 1;
        if (pullAttempts > 1) return Promise.resolve([]);
        return new Promise((resolve) => {
          resolveManualPull = resolve;
        });
      },
    });
    let loadCalls = 0;
    const session = createCloudSyncSession({
      loadAdapter: async () => {
        loadCalls += 1;
        return adapter;
      },
    });

    const auto = session.runAutoOnOpen(true);
    const manual = session.runManual();
    await flushStorageMicrotasks();
    const loadCallsBeforeRelease = loadCalls;
    resolveManualPull?.([]);

    await flushStorageMicrotasks();
    const [autoResult] = await Promise.all([auto, manual]);

    expect(autoResult).toEqual({ state: "syncing", detail: "" });
    expect(loadCallsBeforeRelease).toBe(1);
    expect(calls.pull).toBe(2); // the surviving manual run pulled both collections
    expect(session.isInFlight()).toBe(false);
  });
});

describe("wipeCloud", () => {
  test("CS-15 clears cloud, drains outbox, clears meta, and turns backup off", async () => {
    storageFake.data["cloudBackup"] = true;
    storageFake.data[SYNC_META_KEY] = { lastSyncAt: 12345 };
    storageFake.data["whitelistSyncMeta"] = { lastSyncAt: 12345 };
    storageFake.data["blockedOutbox"] = [pendingItem("a1"), pendingItem("a2")];
    // The wipe is blocklist-only by spec: queued whitelist changes and the whitelist's
    // sync meta must survive it.
    storageFake.data["whitelistOutbox"] = [
      { handle: "alice", status: "active", at: 1, actionId: "w1" },
    ];
    storageFake.data["blockedAccounts"] = {
      "1": { key: "1", handle: "spammer", status: "active" },
    };
    let clearCalls = 0;
    const session = createCloudSyncSession({
      clearCloud: async () => {
        clearCalls += 1;
      },
    });

    expect(await session.wipeCloud()).toEqual({ pendingCount: 0 });
    expect(clearCalls).toBe(1);
    expect(storageFake.data["blockedOutbox"]).toEqual([]);
    expect(storageFake.data[SYNC_META_KEY]).toEqual({});
    expect(storageFake.data["cloudBackup"]).toBe(false);
    expect(storageFake.data["blockedAccounts"]).toMatchObject({
      "1": { handle: "spammer" },
    });
    expect(storageFake.data["whitelistOutbox"]).toHaveLength(1);
    expect(storageFake.data["whitelistSyncMeta"]).toEqual({ lastSyncAt: 12345 });
  });

  test("CS-16 a clear failure stops before local side effects", async () => {
    storageFake.data["cloudBackup"] = true;
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    const session = createCloudSyncSession({
      clearCloud: async () => {
        throw new Error("wipe boom");
      },
    });

    const wipe = session.wipeCloud();
    await expect(wipe).rejects.toThrow("wipe boom");
    await wipe.catch(() => undefined);
    expect(storageFake.data["blockedOutbox"]).toHaveLength(1);
    expect(storageFake.data["cloudBackup"]).toBe(true);
  });

  test("CS-18 refuses while a sync is in flight, then the retry goes through", async () => {
    const release: { current?: (rows: RemoteAccount[]) => void } = {};
    const { adapter } = makeAdapter({ pull: deferredFirstPull(release) });
    let clearCalls = 0;
    const session = createCloudSyncSession({
      loadAdapter: async () => adapter,
      clearCloud: async () => {
        clearCalls += 1;
      },
    });

    const sync = session.runManual();
    const wipe = session.wipeCloud();
    await expect(wipe).rejects.toThrow(/in progress/);
    await wipe.catch(() => undefined);
    expect(clearCalls).toBe(0);
    expect(storageFake.data["cloudBackup"]).toBeUndefined();

    await waitUntil(() => release.current !== undefined);
    release.current?.([]);
    await sync;
    expect(await session.wipeCloud()).toEqual({ pendingCount: 0 });
    expect(clearCalls).toBe(1);
  });

  test("CS-19 holds the guard for the whole wipe, so syncs bow out until it settles", async () => {
    storageFake.data["cloudBackup"] = true;
    let resolveClear: (() => void) | undefined;
    const session = createCloudSyncSession({
      clearCloud: () =>
        new Promise((resolve) => {
          resolveClear = resolve;
        }),
    });

    const wipe = session.wipeCloud();
    expect(session.isInFlight()).toBe(true);
    expect(await session.runManual()).toBeNull();
    expect(await session.runAutoOnOpen(true)).toEqual({ state: "syncing", detail: "" });

    await waitUntil(() => resolveClear !== undefined);
    resolveClear?.();
    expect(await wipe).toEqual({ pendingCount: 0 });
    expect(session.isInFlight()).toBe(false);
  });

  test("CS-31 an open-time auto sync queued behind a wipe skips once backup is off", async () => {
    storageFake.data["cloudBackup"] = true;
    let releaseClear: (() => void) | undefined;
    const wiping = createCloudSyncSession({
      clearCloud: () =>
        new Promise<void>((resolve) => {
          releaseClear = resolve;
        }),
    });
    // The popup read `cloudBackup === true` at render time, before the wipe began.
    const popup = createCloudSyncSession({ loadAdapter: forbiddenLoader });

    const wipe = wiping.wipeCloud();
    const auto = popup.runAutoOnOpen(true);
    await waitUntil(() => releaseClear !== undefined);
    releaseClear?.();
    await wipe;

    expect((await auto).outcome).toEqual({ status: "skipped" });
  });

  test("CS-30 a wipe from another session waits out an in-flight push instead of racing it", async () => {
    // Each surface (popup, every options-pane mount, the background worker) owns its own
    // session, so the per-session guard cannot see this sync. Without a shared lock the
    // wipe clears the cloud while the push is still in flight, the push lands afterwards,
    // and the cloud the user just deleted is silently repopulated.
    storageFake.data["cloudBackup"] = true;
    storageFake.data["blockedOutbox"] = [pendingItem("a1")];
    const cloud = new Set<string>();
    const pushGate: { release?: () => void } = {};
    const { adapter } = makeAdapter({
      push: async (items) => {
        await new Promise<void>((resolve) => {
          pushGate.release = resolve;
        });
        for (const item of items) cloud.add(item.action.actionId);
        return items.map((item) => item.action.actionId);
      },
    });
    const syncing = createCloudSyncSession({ loadAdapter: async () => adapter });
    const wiping = createCloudSyncSession({
      clearCloud: async () => {
        cloud.clear();
      },
    });

    const sync = syncing.runManual();
    await waitUntil(() => pushGate.release !== undefined);
    const wipe = wiping.wipeCloud();
    await flushStorageMicrotasks();
    pushGate.release?.();
    await sync;
    await wipe;

    expect(cloud.size).toBe(0);
    expect(storageFake.data["cloudBackup"]).toBe(false);
  });

  test("CS-20 wipeCloud clears pullCursor from SYNC_META_KEY so the next sync performs a full pull", async () => {
    storageFake.data["cloudBackup"] = true;
    storageFake.data[SYNC_META_KEY] = { lastSyncAt: 1000, pullCursor: 900 };
    storageFake.data["whitelistSyncMeta"] = { lastSyncAt: 1000, pullCursor: 500 };
    const pullDeltaSince: Array<number | undefined> = [];
    const adapter: CloudAdapter = {
      isConfigured: () => true,
      async push() {
        return [];
      },
      async pull() {
        return [];
      },
      async pullDelta(since) {
        pullDeltaSince.push(since);
        return { items: [], cursor: 2000 };
      },
      async clear() {},
    };
    const session = createCloudSyncSession({
      loadAdapter: async () => adapter,
      clearCloud: async () => {},
      now: () => 2000,
    });

    await session.wipeCloud();

    expect(storageFake.data[SYNC_META_KEY]).toEqual({});
    expect(storageFake.data["whitelistSyncMeta"]).toEqual({ lastSyncAt: 1000, pullCursor: 500 });

    const manual = await session.runManual();
    expect(manual?.outcome).toEqual({ status: "synced", pushed: 0, pulled: 0, at: 2000 });
    expect(pullDeltaSince).toEqual([undefined, 500]);
    expect(storageFake.data[SYNC_META_KEY]).toEqual({ lastSyncAt: 2000, pullCursor: 2000 });
    expect(storageFake.data["whitelistSyncMeta"]).toEqual({ lastSyncAt: 2000, pullCursor: 2000 });
  });
});

describe("production defaults", () => {
  test("CS-17 lazy Convex ports short-circuit when unconfigured", async () => {
    const originalUrl = process.env["VITE_CONVEX_URL"];
    delete process.env["VITE_CONVEX_URL"];
    try {
      const session = createCloudSyncSession();
      expect(await session.isBuildConfigured()).toBe(false);
      expect(await session.runManual()).toEqual({
        outcome: { status: "unconfigured" },
        state: "unconfigured",
        detail: "",
      });

      storageFake.data["blockedOutbox"] = [pendingItem("a1")];
      const wipe = session.wipeCloud();
      await expect(wipe).rejects.toThrow(/not configured/);
      await wipe.catch(() => undefined);
      expect(storageFake.data["blockedOutbox"]).toHaveLength(1);
    } finally {
      if (originalUrl !== undefined) process.env["VITE_CONVEX_URL"] = originalUrl;
    }
  });
});
