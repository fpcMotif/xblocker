import { Html } from "@effect/ui/html";
import { Effect, Layer, Option, Queue, Stream } from "effect";

import {
  CloudSyncService,
  type CloudSyncServiceShape,
} from "../../entrypoints/lib/cloud-sync-service.ts";
import {
  type DockPosition,
  StorageService,
  type StorageServiceShape,
} from "../../entrypoints/lib/storage-service.ts";
import {
  OptionsAppClockService,
  type OptionsAppClockShape,
} from "../../entrypoints/options/app.ts";
import type { BlockedAccount, BlockedStats } from "../../packages/storage/blocked-merge.ts";
import type { OutboxItem } from "../../packages/storage/blocked-store.ts";
import { DEFAULT_SETTINGS, type Settings } from "../../packages/storage/settings.ts";
import type {
  WhitelistAddResult,
  WhitelistBatchResult,
} from "../../packages/storage/whitelist-store.ts";

export interface FakeStorageOptions {
  initialSettings?: Settings;
  initialCloudEnabled?: boolean;
  initialDockPosition?: DockPosition | null;
  initialWhitelist?: ReadonlyArray<string>;
  initialStats?: BlockedStats;
  accounts?: ReadonlyArray<BlockedAccount>;
  pendingOutbox?: ReadonlyArray<OutboxItem>;
  onAddToWhitelist?: (username: string) => WhitelistAddResult;
  onAddManyToWhitelist?: (usernames: string[]) => WhitelistBatchResult;
  listBlockedAccounts?: Effect.Effect<BlockedAccount[], Error>;
  pendingBlockedOutbox?: Effect.Effect<OutboxItem[], Error>;
}

export function makeFakeStorageService(options: FakeStorageOptions = {}) {
  let settings: Settings = { ...(options.initialSettings ?? DEFAULT_SETTINGS) };
  let cloudEnabled = options.initialCloudEnabled ?? false;
  let dockPosition: DockPosition | null = options.initialDockPosition ?? null;
  let whitelist: string[] = [...(options.initialWhitelist ?? [])];
  let stats: BlockedStats = {
    accounts: 0,
    blocked: 0,
    muted: 0,
    ...options.initialStats,
  };
  let accounts: BlockedAccount[] = [...(options.accounts ?? [])];
  let pendingOutbox: OutboxItem[] = [...(options.pendingOutbox ?? [])];

  const writtenSettings: Settings[] = [];
  const writtenCloudEnabled: boolean[] = [];
  const writtenDockPositions: DockPosition[] = [];
  const settingsListeners = new Set<(value: Settings) => void>();
  const statsListeners = new Set<(value: BlockedStats) => void>();
  const whitelistCountListeners = new Set<(value: number) => void>();

  function callbackStream<A>(listeners: Set<(value: A) => void>): Stream.Stream<A> {
    return Stream.callback<A>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const emit = (value: A) => {
            Queue.offerUnsafe(queue, value);
          };
          listeners.add(emit);
          return () => {
            listeners.delete(emit);
          };
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    );
  }

  const service: StorageServiceShape = {
    readSettings: Effect.sync(() => ({ ...settings })),
    writeSettings: (next) =>
      Effect.sync(() => {
        settings = { ...next };
        writtenSettings.push(settings);
      }),
    readCloudBackupEnabled: Effect.sync(() => cloudEnabled),
    writeCloudBackupEnabled: (enabled) =>
      Effect.sync(() => {
        cloudEnabled = enabled;
        writtenCloudEnabled.push(enabled);
      }),
    readDockPosition: Effect.sync(() => Option.fromNullishOr(dockPosition)),
    writeDockPosition: (position) =>
      Effect.sync(() => {
        dockPosition = position;
        writtenDockPositions.push(position);
      }),
    getWhitelist: Effect.sync(() => [...whitelist]),
    addToWhitelist: (username) =>
      Effect.sync(() => {
        if (options.onAddToWhitelist) {
          return options.onAddToWhitelist(username);
        }
        const normalized = username.trim().replace(/^@/, "").toLowerCase();
        if (!/^[a-z0-9_]{1,15}$/.test(normalized)) {
          return "invalid" as const;
        }
        if (whitelist.includes(normalized)) {
          return "exists" as const;
        }
        whitelist = [normalized, ...whitelist];
        for (const listener of whitelistCountListeners) {
          listener(whitelist.length);
        }
        return "added" as const;
      }),
    addManyToWhitelist: (usernames) =>
      Effect.sync(() => {
        if (options.onAddManyToWhitelist) {
          return options.onAddManyToWhitelist(usernames);
        }
        let added = 0;
        let skipped = 0;
        for (const candidate of usernames) {
          if (whitelist.includes(candidate)) {
            skipped++;
          } else {
            whitelist.push(candidate);
            added++;
          }
        }
        return { added, skipped, invalid: 0 };
      }),
    removeFromWhitelist: (username) =>
      Effect.sync(() => {
        whitelist = whitelist.filter((entry) => entry !== username);
        for (const listener of whitelistCountListeners) {
          listener(whitelist.length);
        }
      }),
    getBlockedStats: Effect.sync(() => ({ ...stats })),
    listBlockedAccounts: options.listBlockedAccounts ?? Effect.sync(() => [...accounts]),
    pendingBlockedOutbox: options.pendingBlockedOutbox ?? Effect.sync(() => [...pendingOutbox]),
    watchSettings: callbackStream(settingsListeners),
    watchBlockedStats: callbackStream(statsListeners),
    watchWhitelistCount: callbackStream(whitelistCountListeners),
  };

  return {
    service,
    layer: Layer.succeed(StorageService, service),
    state: {
      get settings() {
        return settings;
      },
      get cloudEnabled() {
        return cloudEnabled;
      },
      get whitelist() {
        return whitelist;
      },
      writtenSettings,
      writtenCloudEnabled,
      writtenDockPositions,
      setAccounts(next: ReadonlyArray<BlockedAccount>) {
        accounts = [...next];
      },
      setPendingOutbox(next: ReadonlyArray<OutboxItem>) {
        pendingOutbox = [...next];
      },
      setStats(next: BlockedStats) {
        stats = next;
      },
    },
    settingsListenerCount: () => settingsListeners.size,
    emitSettings(next: Settings) {
      settings = { ...next };
      for (const listener of settingsListeners) {
        listener(settings);
      }
    },
    emitBlockedStats(next: BlockedStats) {
      stats = { ...next };
      for (const listener of statsListeners) {
        listener(stats);
      }
    },
    emitWhitelistCount(count: number) {
      for (const listener of whitelistCountListeners) {
        listener(count);
      }
    },
  };
}

export function makeFakeCloudSyncService(overrides: Partial<CloudSyncServiceShape> = {}) {
  const calls = { manualSyncs: 0, autoSyncs: 0, wipes: 0 };

  const service: CloudSyncServiceShape = {
    isBuildConfigured: overrides.isBuildConfigured ?? Effect.succeed(true),
    isInFlight: overrides.isInFlight ?? Effect.succeed(false),
    runManual:
      overrides.runManual ??
      Effect.sync(() => {
        calls.manualSyncs++;
        return {
          state: "idle" as const,
          detail: "Synced just now.",
          outcome: { status: "synced" as const, pushed: 0, pulled: 0, at: 50_000 },
        };
      }),
    runAutoOnOpen:
      overrides.runAutoOnOpen ??
      (() =>
        Effect.sync(() => {
          calls.autoSyncs++;
          return { state: "idle" as const, detail: "Never synced." };
        })),
    wipeCloud:
      overrides.wipeCloud ??
      Effect.sync(() => {
        calls.wipes++;
        return { pendingCount: 0 };
      }),
    readDisplayState:
      overrides.readDisplayState ??
      (() =>
        Effect.succeed({
          enabled: false,
          meta: {},
          pendingCount: 0,
        })),
  };

  return {
    service,
    layer: Layer.succeed(CloudSyncService, service),
    calls,
  };
}

export function makeOptionsClockLayer(partial?: Partial<OptionsAppClockShape>) {
  return OptionsAppClockService.makeLayer(partial);
}

export function makeNoopHtmlHostLayer() {
  const focusCalls: number[] = [];
  return {
    focusCalls,
    layer: Layer.succeed(Html.Host, {
      focus: () => {
        focusCalls.push(focusCalls.length + 1);
      },
      blur: () => {},
      scrollIntoView: () => {},
      measure: () => ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      }),
      select: () => {},
      requestSubmit: () => false,
      showPicker: () => false,
    }),
  };
}
