import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Option, Scope, Stream } from "effect";

import { StorageService } from "../../entrypoints/lib/storage-service.ts";
import { blockedStore } from "../../packages/storage/blocked-store.ts";
import {
  CLOUD_BACKUP_KEY,
  DOCK_POSITION_KEY,
  SETTINGS_KEY,
  storageSet,
  WHITELIST_KEY,
} from "../../packages/storage/chrome-storage.ts";
import { DEFAULT_SETTINGS } from "../../packages/storage/settings.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

function installFakeOnChanged() {
  type ChangeListener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => void;
  const listeners: ChangeListener[] = [];
  Object.defineProperty(chrome.storage, "onChanged", {
    configurable: true,
    value: {
      addListener: (listener: ChangeListener) => {
        listeners.push(listener);
      },
      removeListener: (listener: ChangeListener) => {
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
      },
    },
  });
  return {
    listeners,
    fire(changes: Record<string, chrome.storage.StorageChange>, areaName: string) {
      for (const listener of listeners) {
        listener(changes, areaName);
      }
    },
    uninstall() {
      Reflect.deleteProperty(chrome.storage, "onChanged");
    },
  };
}

const runWithStorage = <A, E>(effect: Effect.Effect<A, E, StorageService>) =>
  Effect.runPromise(Effect.provide(effect, StorageService.layer));

describe("StorageService", () => {
  let fakeOnChanged: ReturnType<typeof installFakeOnChanged> | null = null;

  beforeEach(() => {
    resetTestEnvironment();
  });

  afterEach(() => {
    fakeOnChanged?.uninstall();
    fakeOnChanged = null;
  });

  test("SS-01 reads normalized settings and persists writes", async () => {
    storageFake.data[SETTINGS_KEY] = {
      protectWhitelist: false,
      maxReplies: 999,
      stray: "ignored",
    };

    const read = await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        return yield* storage.readSettings;
      }),
    );

    expect(read).toEqual({
      ...DEFAULT_SETTINGS,
      protectWhitelist: false,
      maxReplies: 200,
    });

    const updated = { ...DEFAULT_SETTINGS, keyboardMode: true, maxReplies: 25 };
    await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        yield* storage.writeSettings(updated);
      }),
    );

    expect(storageFake.data[SETTINGS_KEY]).toEqual(updated);
  });

  test("SS-02 reads and writes cloudBackup strictly as boolean", async () => {
    storageFake.data[CLOUD_BACKUP_KEY] = "truthy-string";

    const before = await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        return yield* storage.readCloudBackupEnabled;
      }),
    );
    expect(before).toBe(false);

    const after = await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        yield* storage.writeCloudBackupEnabled(true);
        return yield* storage.readCloudBackupEnabled;
      }),
    );
    expect(after).toBe(true);
    expect(storageFake.data[CLOUD_BACKUP_KEY]).toBe(true);
  });

  test("SS-03 validates and persists dockPosition", async () => {
    storageFake.data[DOCK_POSITION_KEY] = { x: "bad", y: 20 };

    const invalid = await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        return yield* storage.readDockPosition;
      }),
    );
    expect(Option.isNone(invalid)).toBe(true);

    const saved = await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        yield* storage.writeDockPosition({ x: 42, y: 120 });
        return yield* storage.readDockPosition;
      }),
    );
    expect(saved).toEqual(Option.some({ x: 42, y: 120 }));
  });

  test("SS-04 manages whitelist entries via package root store", async () => {
    const result = await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        const single = yield* storage.addToWhitelist("@Alice");
        const batch = yield* storage.addManyToWhitelist(["@Bob", "alice", "invalid!"]);
        const list = yield* storage.getWhitelist;
        yield* storage.removeFromWhitelist("Bob");
        const afterRemove = yield* storage.getWhitelist;
        return { single, batch, list, afterRemove };
      }),
    );

    expect(result.single).toBe("added");
    expect(result.batch).toEqual({ added: 1, skipped: 1, invalid: 1 });
    expect(result.list).toEqual(["Alice", "Bob"]);
    expect(result.afterRemove).toEqual(["Alice"]);
  });

  test("SS-05 exposes blocked stats, list, and pending outbox with error propagation", async () => {
    await blockedStore.record({
      handle: "spammer",
      kind: "block",
      source: "reply-bar",
      xUserId: "u1",
      at: 1000,
    });

    const summary = await runWithStorage(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        const stats = yield* storage.getBlockedStats;
        const accounts = yield* storage.listBlockedAccounts;
        const pending = yield* storage.pendingBlockedOutbox;
        return { stats, accounts, pending };
      }),
    );

    expect(summary.stats).toEqual({ accounts: 1, blocked: 1, muted: 0 });
    expect(summary.accounts).toHaveLength(1);
    expect(summary.accounts[0]?.handle).toBe("spammer");
    expect(summary.pending).toHaveLength(1);

    storageFake.failWholeAreaReads = true;
    const listExit = await Effect.runPromiseExit(
      Effect.provide(
        Effect.gen(function* () {
          const storage = yield* StorageService;
          return yield* storage.listBlockedAccounts;
        }),
        StorageService.layer,
      ),
    );
    expect(Exit.isFailure(listExit)).toBe(true);

    const pendingExit = await Effect.runPromiseExit(
      Effect.provide(
        Effect.gen(function* () {
          const storage = yield* StorageService;
          return yield* storage.pendingBlockedOutbox;
        }),
        StorageService.layer,
      ),
    );
    expect(Exit.isFailure(pendingExit)).toBe(true);
  });

  test("SS-06 watchSettings is inert without onChanged and unsubscribes on scope exit", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const storage = yield* StorageService;
          const fiber = yield* Stream.runDrain(storage.watchSettings).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
        }),
      ).pipe(Effect.provide(StorageService.layer)),
    );

    fakeOnChanged = installFakeOnChanged();
    const seen: boolean[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        const scope = yield* Scope.make();

        const fiber = yield* storage.watchSettings.pipe(
          Stream.tap((settings) =>
            Effect.sync(() => {
              seen.push(settings.keyboardMode);
            }),
          ),
          Stream.take(1),
          Stream.runCollect,
          Scope.provide(scope),
          Effect.forkChild,
        );

        yield* Effect.yieldNow;
        expect(fakeOnChanged?.listeners).toHaveLength(1);

        fakeOnChanged?.fire({ [SETTINGS_KEY]: { newValue: { keyboardMode: true } } }, "sync");
        fakeOnChanged?.fire({ unrelated: { newValue: true } }, "local");
        fakeOnChanged?.fire({ [SETTINGS_KEY]: { newValue: { keyboardMode: true } } }, "local");

        const collected = yield* Fiber.join(fiber);
        expect(collected).toHaveLength(1);
        yield* Scope.close(scope, Exit.void);
        expect(fakeOnChanged?.listeners).toHaveLength(0);
      }).pipe(Effect.provide(StorageService.layer)),
    );

    expect(seen).toEqual([true]);
  });

  test("SS-07 watchBlockedStats and watchWhitelistCount stream changes and clean up listeners", async () => {
    fakeOnChanged = installFakeOnChanged();
    await storageSet({ [WHITELIST_KEY]: [] });

    await Effect.runPromise(
      Effect.gen(function* () {
        const storage = yield* StorageService;
        const scope = yield* Scope.make();

        const statsFiber = yield* storage.watchBlockedStats.pipe(
          Stream.take(1),
          Stream.runCollect,
          Scope.provide(scope),
          Effect.forkChild,
        );
        const wlFiber = yield* storage.watchWhitelistCount.pipe(
          Stream.take(1),
          Stream.runCollect,
          Scope.provide(scope),
          Effect.forkChild,
        );

        yield* Effect.yieldNow;
        expect(fakeOnChanged?.listeners).toHaveLength(2);

        fakeOnChanged?.fire(
          {
            blockedStats: { newValue: { accounts: 2, blocked: 1, muted: 1 } },
            [WHITELIST_KEY]: { newValue: ["alice", "bob", "carol"] },
          },
          "local",
        );

        const statsResult = yield* Fiber.join(statsFiber);
        const wlResult = yield* Fiber.join(wlFiber);

        expect(statsResult).toEqual([{ accounts: 2, blocked: 1, muted: 1 }]);
        expect(wlResult).toEqual([3]);

        yield* Scope.close(scope, Exit.void);
        expect(fakeOnChanged?.listeners).toHaveLength(0);
      }).pipe(Effect.provide(StorageService.layer)),
    );
  });
});
