import { Context, Effect, Layer } from "effect";

import {
  type AutoSyncResult,
  type CloudSyncDeps,
  createCloudSyncSession,
  type ManualSyncResult,
} from "../../packages/sync/cloud-session";
import {
  blockedCollection,
  readCloudDisplayState,
  type SyncMeta,
  whitelistCollection,
} from "../../packages/sync/sync-engine";
import { tryAsync } from "./try-async";

export type CloudCollection = "blocked" | "whitelist";

export interface CloudSyncServiceShape {
  readonly isBuildConfigured: Effect.Effect<boolean>;
  readonly isInFlight: Effect.Effect<boolean>;
  readonly runManual: Effect.Effect<ManualSyncResult | null, Error>;
  runAutoOnOpen(
    backupEnabled: boolean,
    hooks?: { onSyncStart?: () => void },
  ): Effect.Effect<AutoSyncResult, Error>;
  readonly wipeCloud: Effect.Effect<{ pendingCount: number }, Error>;
  readDisplayState(
    collection?: CloudCollection,
  ): Effect.Effect<{ enabled: boolean; meta: SyncMeta; pendingCount: number }, Error>;
}

export function createCloudSyncService(deps?: CloudSyncDeps): CloudSyncServiceShape {
  const session = createCloudSyncSession(deps);
  return {
    isBuildConfigured: Effect.promise(() => session.isBuildConfigured()),
    isInFlight: Effect.sync(() => session.isInFlight()),
    runManual: tryAsync(() => session.runManual()),
    runAutoOnOpen: (backupEnabled, hooks) =>
      tryAsync(() => session.runAutoOnOpen(backupEnabled, hooks)),
    wipeCloud: tryAsync(() => session.wipeCloud()),
    readDisplayState: (collection = "blocked") =>
      tryAsync(() =>
        readCloudDisplayState(collection === "whitelist" ? whitelistCollection : blockedCollection),
      ),
  };
}

export class CloudSyncService extends Context.Service<CloudSyncService, CloudSyncServiceShape>()(
  "xblocker/CloudSyncService",
) {
  static makeLayer(deps?: CloudSyncDeps): Layer.Layer<CloudSyncService> {
    return Layer.succeed(CloudSyncService, createCloudSyncService(deps));
  }

  static readonly layer: Layer.Layer<CloudSyncService> = CloudSyncService.makeLayer();
}
