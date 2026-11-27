import { beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";

import { CloudSyncService } from "../../entrypoints/lib/cloud-sync-service.ts";
import { CLOUD_BACKUP_KEY, storageSet } from "../../packages/storage/chrome-storage.ts";
import { type CloudAdapter, SYNC_META_KEY } from "../../packages/sync/sync-engine.ts";
import { resetTestEnvironment } from "../setup.ts";

describe("CloudSyncService", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("CS-01 probes configuration, reads display state per collection, and runs manual sync", async () => {
    const adapter: CloudAdapter = {
      isConfigured: () => true,
      push: async () => [],
      pull: async () => [],
      clear: async () => {},
    };

    const layer = CloudSyncService.makeLayer({
      probeConfigured: async () => true,
      loadAdapter: async () => adapter,
      clearCloud: async () => {},
      now: () => 50_000,
    });

    await storageSet({
      [CLOUD_BACKUP_KEY]: true,
      [SYNC_META_KEY]: { lastSyncAt: 49_000 },
    });

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const cloud = yield* CloudSyncService;
        const configured = yield* cloud.isBuildConfigured;
        const blockedDisplay = yield* cloud.readDisplayState("blocked");
        const whitelistDisplay = yield* cloud.readDisplayState("whitelist");
        const manual = yield* cloud.runManual;
        const inflightAfter = yield* cloud.isInFlight;
        return { configured, blockedDisplay, whitelistDisplay, manual, inflightAfter };
      }).pipe(Effect.provide(layer)),
    );

    expect(outcome.configured).toBe(true);
    expect(outcome.blockedDisplay.enabled).toBe(true);
    expect(outcome.blockedDisplay.meta).toEqual({ lastSyncAt: 49_000 });
    expect(outcome.blockedDisplay.pendingCount).toBe(0);
    expect(outcome.whitelistDisplay.enabled).toBe(true);
    expect(outcome.whitelistDisplay.meta).toEqual({});
    expect(outcome.manual?.state).toBe("idle");
    expect(outcome.inflightAfter).toBe(false);
  });

  test("CS-02 runs auto sync hook and wipes cloud data cleanly", async () => {
    let cleared = false;
    let started = false;

    const adapter: CloudAdapter = {
      isConfigured: () => true,
      push: async () => [],
      pull: async () => [],
    };

    const layer = CloudSyncService.makeLayer({
      probeConfigured: async () => true,
      loadAdapter: async () => adapter,
      clearCloud: async () => {
        cleared = true;
      },
      now: () => 100_000,
    });

    await storageSet({ [CLOUD_BACKUP_KEY]: true });

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const cloud = yield* CloudSyncService;
        const auto = yield* cloud.runAutoOnOpen(true, {
          onSyncStart: () => {
            started = true;
          },
        });
        const wiped = yield* cloud.wipeCloud;
        const afterWipe = yield* cloud.readDisplayState();
        return { auto, wiped, afterWipe };
      }).pipe(Effect.provide(layer)),
    );

    expect(started).toBe(true);
    expect(cleared).toBe(true);
    expect(outcome.auto.state).toBe("idle");
    expect(outcome.wiped).toEqual({ pendingCount: 0 });
    expect(outcome.afterWipe.enabled).toBe(false);
  });

  test("CS-03 surfaces rejected sync and wipe operations in the Effect error channel", async () => {
    const layer = CloudSyncService.makeLayer({
      probeConfigured: async () => true,
      loadAdapter: async () => {
        throw new Error("adapter down");
      },
      clearCloud: () =>
        new Promise<void>((_resolve, reject) => {
          const fail: (reason: unknown) => void = reject;
          fail("wipe exploded");
        }),
      now: () => 200_000,
    });

    await storageSet({ [CLOUD_BACKUP_KEY]: true });

    const manualExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const cloud = yield* CloudSyncService;
        return yield* cloud.runManual;
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(manualExit)).toBe(true);

    const wipeExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const cloud = yield* CloudSyncService;
        return yield* cloud.wipeCloud;
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(wipeExit)).toBe(true);
  });

  test("CS-04 exposes default static CloudSyncService.layer", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const cloud = yield* CloudSyncService;
        return yield* cloud.isInFlight;
      }).pipe(Effect.provide(CloudSyncService.layer)),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toBe(false);
    }
  });
});
