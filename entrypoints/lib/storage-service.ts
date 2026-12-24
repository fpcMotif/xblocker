import { Context, Effect, Layer, Option, Queue, Schema, Stream } from "effect";

import type { BlockedAccount, BlockedStats } from "../../packages/storage/blocked-merge";
import { blockedStore, type OutboxItem } from "../../packages/storage/blocked-store";
import {
  CLOUD_BACKUP_KEY,
  DOCK_POSITION_KEY,
  SETTINGS_KEY,
  storageGet,
  storageSet,
} from "../../packages/storage/chrome-storage";
import { normalizeSettings, readSettings, type Settings } from "../../packages/storage/settings";
import {
  getWhitelist,
  onWhitelistCountChange,
  whitelistStore,
  type WhitelistAddResult,
  type WhitelistBatchResult,
} from "../../packages/storage/whitelist-store";
import type { Point } from "../content/position";
import { tryAsync } from "./try-async";

export type { WhitelistAddResult };

export const SettingsSchema = Schema.Struct({
  protectWhitelist: Schema.Boolean,
  protectThreadAuthor: Schema.Boolean,
  protectResearchLinks: Schema.Boolean,
  confirmDestructiveActions: Schema.Boolean,
  keyboardMode: Schema.Boolean,
  maxReplies: Schema.Number,
  autoBlockSpam: Schema.Boolean,
});

export type DockPosition = Point;

export function isDockPosition(value: unknown): value is DockPosition {
  return (
    typeof value === "object" &&
    value !== null &&
    "x" in value &&
    "y" in value &&
    typeof value.x === "number" &&
    typeof value.y === "number"
  );
}

function streamFromSubscription<A>(
  subscribe: (emit: (value: A) => void) => () => void,
): Stream.Stream<A> {
  return Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => subscribe((value) => Queue.offerUnsafe(queue, value))),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  );
}

function makeWatchSettingsStream(): Stream.Stream<Settings> {
  return Stream.callback<Settings>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onChanged = chrome.storage?.onChanged;
        if (!onChanged || typeof onChanged.addListener !== "function") {
          return undefined;
        }
        const listener = (
          changes: globalThis.Record<string, chrome.storage.StorageChange>,
          areaName: string,
        ) => {
          const change = changes[SETTINGS_KEY];
          if (areaName !== "local" || !change) return;
          Queue.offerUnsafe(queue, normalizeSettings(change.newValue));
        };
        onChanged.addListener(listener);
        return () => onChanged.removeListener(listener);
      }),
      (unsubscribe) =>
        Effect.sync(() => {
          if (unsubscribe) unsubscribe();
        }),
    ),
  );
}

export interface StorageServiceShape {
  readonly readSettings: Effect.Effect<Settings>;
  writeSettings(settings: Settings): Effect.Effect<void>;
  readonly readCloudBackupEnabled: Effect.Effect<boolean>;
  writeCloudBackupEnabled(enabled: boolean): Effect.Effect<void>;
  readonly readDockPosition: Effect.Effect<Option.Option<DockPosition>>;
  writeDockPosition(position: DockPosition): Effect.Effect<void>;
  readonly getWhitelist: Effect.Effect<string[]>;
  addToWhitelist(username: string): Effect.Effect<WhitelistAddResult>;
  addManyToWhitelist(usernames: string[]): Effect.Effect<WhitelistBatchResult>;
  removeFromWhitelist(username: string): Effect.Effect<void>;
  readonly getBlockedStats: Effect.Effect<BlockedStats>;
  readonly listBlockedAccounts: Effect.Effect<BlockedAccount[], Error>;
  readonly pendingBlockedOutbox: Effect.Effect<OutboxItem[], Error>;
  readonly watchSettings: Stream.Stream<Settings>;
  readonly watchBlockedStats: Stream.Stream<BlockedStats>;
  readonly watchWhitelistCount: Stream.Stream<number>;
}

const liveStorageService: StorageServiceShape = {
  readSettings: Effect.promise(() => readSettings()),
  writeSettings: (settings) => Effect.promise(() => storageSet({ [SETTINGS_KEY]: settings })),
  readCloudBackupEnabled: Effect.promise(
    async () => (await storageGet<boolean>(CLOUD_BACKUP_KEY)) === true,
  ),
  writeCloudBackupEnabled: (enabled) =>
    Effect.promise(() => storageSet({ [CLOUD_BACKUP_KEY]: enabled })),
  readDockPosition: Effect.promise(async () => {
    const position = await storageGet<unknown>(DOCK_POSITION_KEY);
    return isDockPosition(position) ? Option.some(position) : Option.none();
  }),
  writeDockPosition: (position) =>
    Effect.promise(() => storageSet({ [DOCK_POSITION_KEY]: position })),
  getWhitelist: Effect.promise(() => getWhitelist()),
  addToWhitelist: (username) => Effect.promise(() => whitelistStore.addToWhitelist(username)),
  addManyToWhitelist: (usernames) =>
    Effect.promise(() => whitelistStore.addManyToWhitelist(usernames)),
  removeFromWhitelist: (username) =>
    Effect.promise(() => whitelistStore.removeFromWhitelist(username)),
  getBlockedStats: Effect.promise(() => blockedStore.stats()),
  listBlockedAccounts: tryAsync(() => blockedStore.list()),
  pendingBlockedOutbox: tryAsync(() => blockedStore.pending()),
  watchSettings: makeWatchSettingsStream(),
  watchBlockedStats: streamFromSubscription((emit) => blockedStore.onChange(emit)),
  watchWhitelistCount: streamFromSubscription((emit) => onWhitelistCountChange(emit)),
};

export class StorageService extends Context.Service<StorageService, StorageServiceShape>()(
  "xblocker/StorageService",
) {
  static readonly layer: Layer.Layer<StorageService> = Layer.succeed(
    StorageService,
    liveStorageService,
  );
}
