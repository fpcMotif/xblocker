// Convex cloud backup adapter.
//
// This module is the ONLY place that knows about Convex. It runs in the popup (an
// extension page), never in the content script, so all cross-origin traffic to
// *.convex.cloud stays out of x.com's context.
//
// There is NO authentication: this is a single-user personal backup. The Convex
// functions (convex/blocked.ts) scope every row to one fixed owner, so the extension
// just talks to the deployment directly. Keep the deployment URL private to you — the
// functions are reachable by anyone who knows it.
//
// Configuration (build-time env, e.g. a .env file WXT/Vite picks up):
//   VITE_CONVEX_URL — your deployment URL, e.g. https://your-app-123.convex.cloud

import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

import {
  decodeCompactBlockedPull,
  encodeCompactBlockedPush,
  outboxItemToRecordArgs,
  outboxToRecordBatches,
  type CompactBlockedPullPayload,
  type CompactBlockedPushPayload,
  type RecordActionArgs,
} from "../cloud-wire";
import {
  decodeCompactWhitelistPull,
  encodeCompactWhitelistPush,
  whitelistOutboxToBatches,
  type CompactWhitelistPullPayload,
  type CompactWhitelistPushPayload,
  type WhitelistUpsertArgs,
} from "../whitelist-wire";
import type { OutboxItem, RemoteAccount } from "../../storage/blocked-store";
import type { RemoteWhitelistEntry, WhitelistOutboxItem } from "../../storage/whitelist-store";
import { isCloudConfigured, readConvexUrl } from "./cloud-config";
import type { CloudAdapter, PullDeltaResult } from "../sync-engine";

// The build-time configuration (URL read + configured check) lives in cloud-config,
// which imports no Convex code — re-exported here so this module's consumers can keep
// one import site while probes reach the chunk-free module directly.
export { isCloudConfigured };

// The Convex `listBlocked` query returns exactly the shape the local store's mergeRemote
// consumes, so re-export the single definition rather than maintaining a twin here.
export type { RemoteAccount };

// Reference Convex functions by name so this bundle does not depend on the generated
// `convex/_generated/api`, which only exists after `npx convex dev`.
const recordActionRef = makeFunctionReference<"mutation", RecordActionArgs, null>(
  "blocked:recordAction",
);
const recordActionsRef = makeFunctionReference<"mutation", { actions: RecordActionArgs[] }, null>(
  "blocked:recordActions",
);
const recordActionsCompactRef = makeFunctionReference<
  "mutation",
  { payload: CompactBlockedPushPayload },
  null
>("blocked:recordActionsCompact");
const listBlockedRef = makeFunctionReference<"query", Record<string, never>, RemoteAccount[]>(
  "blocked:listBlocked",
);
const listBlockedDeltaRef = makeFunctionReference<
  "query",
  { since?: number },
  CompactBlockedPullPayload
>("blocked:listBlockedDelta");
const clearOwnerRef = makeFunctionReference<"mutation", Record<string, never>, null>(
  "blocked:clearOwner",
);
const upsertWhitelistEntriesRef = makeFunctionReference<
  "mutation",
  { entries: WhitelistUpsertArgs[] },
  null
>("whitelist:upsertWhitelistEntries");
const upsertWhitelistCompactRef = makeFunctionReference<
  "mutation",
  { payload: CompactWhitelistPushPayload },
  null
>("whitelist:upsertWhitelistCompact");
const listWhitelistRef = makeFunctionReference<
  "query",
  Record<string, never>,
  RemoteWhitelistEntry[]
>("whitelist:listWhitelist");
const listWhitelistDeltaRef = makeFunctionReference<
  "query",
  { since?: number },
  CompactWhitelistPullPayload
>("whitelist:listWhitelistDelta");

let httpClient: { url: string; client: ConvexHttpClient } | undefined;
function client(): ConvexHttpClient {
  const url = readConvexUrl();
  if (!url) {
    throw new Error("Convex deployment URL is not configured (set VITE_CONVEX_URL).");
  }
  // Keyed by URL, not first-seen: tests delete/restore VITE_CONVEX_URL, and a client
  // built against a previous value must not keep talking to the old deployment.
  if (httpClient?.url !== url) {
    httpClient = { url, client: new ConvexHttpClient(url) };
  }
  return httpClient.client;
}

/** Items per batched `recordActions` call. Well under Convex's per-mutation read/write
 *  limits (each item costs one index read plus at most three writes). */
const PUSH_BATCH_SIZE = 50;

// A deployment that predates the batched mutation rejects it with a "could not find
// public function" error; that is the only error worth degrading on.
function isMissingFunctionError(error: unknown): boolean {
  return error instanceof Error && /could not find.*function/i.test(error.message);
}

/** Push queued local actions to Convex; returns the action ids that were accepted.
 *  Batches of PUSH_BATCH_SIZE go through one `recordActions` round-trip each (pushing
 *  item-by-item made sync latency scale linearly with the outbox: ~300ms per action).
 *  Falls back to per-item `recordAction` when the deployment lacks the batched
 *  mutation. The OutboxItem -> args mapping lives in cloud-wire
 *  (`outboxToRecordBatches`) so it is unit-tested; this is the thin live-Convex I/O
 *  wrapper around it. */
export async function pushOutbox(items: OutboxItem[]): Promise<string[]> {
  const synced: string[] = [];
  let compactUnsupported = false;
  let batchUnsupported = false;
  for (const batch of outboxToRecordBatches(items, PUSH_BATCH_SIZE)) {
    if (!compactUnsupported) {
      try {
        await client().mutation(recordActionsCompactRef, {
          payload: encodeCompactBlockedPush(batch.args),
        });
        synced.push(...batch.actionIds);
        continue;
      } catch (error) {
        if (!isMissingFunctionError(error)) throw error;
        compactUnsupported = true;
      }
    }
    if (!batchUnsupported) {
      try {
        await client().mutation(recordActionsRef, { actions: batch.args });
        synced.push(...batch.actionIds);
        continue;
      } catch (error) {
        if (!isMissingFunctionError(error)) throw error;
        batchUnsupported = true;
      }
    }
    for (const item of batch.items) {
      await client().mutation(recordActionRef, outboxItemToRecordArgs(item));
      synced.push(item.action.actionId);
    }
  }
  return synced;
}

let blockedDeltaUnsupported = false;
let whitelistDeltaUnsupported = false;

/** Pull all blocked accounts from Convex. */
export async function pullBlocked(): Promise<RemoteAccount[]> {
  return client().query(listBlockedRef, {});
}

export async function pullBlockedDelta(since?: number): Promise<PullDeltaResult<RemoteAccount>> {
  if (!blockedDeltaUnsupported) {
    try {
      const payload = await client().query(
        listBlockedDeltaRef,
        since === undefined ? {} : { since },
      );
      return decodeCompactBlockedPull(payload);
    } catch (error) {
      if (!isMissingFunctionError(error)) throw error;
      blockedDeltaUnsupported = true;
    }
  }
  return { items: await pullBlocked(), cursor: undefined };
}

/** Delete every cloud row ("delete my cloud data"). Throws when the deployment URL is
 *  not configured, so the cloud-session's default wipe port can delegate straight here
 *  without re-implementing the guard. Like `pushOutbox`/`pullBlocked`, this is thin
 *  live-Convex I/O — which is why the configured check lives in this coverage-exempt
 *  module rather than in cloud-session, where its happy path needs a live client (or
 *  the process-global module mocks the session design removed) to be exercised. */
export async function clearCloud(): Promise<void> {
  if (!isCloudConfigured()) {
    throw new Error("Convex deployment URL is not configured (set VITE_CONVEX_URL).");
  }
  await client().mutation(clearOwnerRef, {});
}

/** This adapter, wired to `sync-engine.ts`'s `CloudAdapter` seam: the blocked
 *  collection's default `loadAdapter` lazily imports this module and uses
 *  `convexAdapter`. */
export const convexAdapter = {
  isConfigured: isCloudConfigured,
  push: pushOutbox,
  pull: pullBlocked,
  pullDelta: pullBlockedDelta,
  clear: clearCloud,
} satisfies CloudAdapter;

/** Push queued whitelist changes to Convex; returns the action ids that were accepted.
 *  Batches of PUSH_BATCH_SIZE go through one `upsertWhitelistEntries` round-trip each,
 *  so a large import never pays a per-handle write. The whitelist table is new with
 *  its batched mutation, so there is no legacy per-item fallback to mirror here. The
 *  WhitelistOutboxItem -> args mapping lives in whitelist-wire (`whitelistOutboxToBatches`)
 *  so it is unit-tested; this is the thin live-Convex I/O wrapper around it. */
export async function pushWhitelistOutbox(items: WhitelistOutboxItem[]): Promise<string[]> {
  const synced: string[] = [];
  let compactUnsupported = false;
  for (const batch of whitelistOutboxToBatches(items, PUSH_BATCH_SIZE)) {
    if (!compactUnsupported) {
      try {
        await client().mutation(upsertWhitelistCompactRef, {
          payload: encodeCompactWhitelistPush(batch.args),
        });
        synced.push(...batch.actionIds);
        continue;
      } catch (error) {
        if (!isMissingFunctionError(error)) throw error;
        compactUnsupported = true;
      }
    }
    await client().mutation(upsertWhitelistEntriesRef, { entries: batch.args });
    synced.push(...batch.actionIds);
  }
  return synced;
}

/** Pull all whitelist entries (both statuses) from Convex. */
export async function pullWhitelist(): Promise<RemoteWhitelistEntry[]> {
  return client().query(listWhitelistRef, {});
}

export async function pullWhitelistDelta(
  since?: number,
): Promise<PullDeltaResult<RemoteWhitelistEntry>> {
  if (!whitelistDeltaUnsupported) {
    try {
      const payload = await client().query(
        listWhitelistDeltaRef,
        since === undefined ? {} : { since },
      );
      return decodeCompactWhitelistPull(payload);
    } catch (error) {
      if (!isMissingFunctionError(error)) throw error;
      whitelistDeltaUnsupported = true;
    }
  }
  return { items: await pullWhitelist(), cursor: undefined };
}

/** The whitelist collection's adapter. No `clear`: "Wipe cloud data" stays
 *  blocklist-only by spec, so the whitelist transport has nothing to wipe. */
export const whitelistConvexAdapter = {
  isConfigured: isCloudConfigured,
  push: pushWhitelistOutbox,
  pull: pullWhitelist,
  pullDelta: pullWhitelistDelta,
} satisfies CloudAdapter<WhitelistOutboxItem, RemoteWhitelistEntry>;
