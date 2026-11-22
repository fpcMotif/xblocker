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
  outboxItemToRecordArgs,
  outboxToRecordBatches,
  type RecordActionArgs,
} from "../cloud-wire";
import { whitelistOutboxToBatches, type WhitelistUpsertArgs } from "../whitelist-wire";
import type { OutboxItem, RemoteAccount } from "../../storage/blocked-store";
import type { RemoteWhitelistEntry, WhitelistOutboxItem } from "../../storage/whitelist-store";
import { isCloudConfigured, readConvexUrl } from "./cloud-config";
import type { CloudAdapter } from "../sync-engine";

// The build-time configuration (URL read + configured check) lives in cloud-config,
// which imports no Convex code — re-exported here so this module's consumers can keep
// one import site while probes reach the chunk-free module directly.
export { isCloudConfigured };

// The Convex `listBlockedPage` query returns, page by page, exactly the shape the local store's mergeRemote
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
type BlockedPage = { page: RemoteAccount[]; isDone: boolean; continueCursor: string };
const listBlockedPageRef = makeFunctionReference<
  "query",
  { paginationOpts: { numItems: number; cursor: string | null } },
  BlockedPage
>("blocked:listBlockedPage");
const clearOwnerRef = makeFunctionReference<"mutation", Record<string, never>, boolean>(
  "blocked:clearOwner",
);

/** Accounts per pull page. Convex caps a returned array at 8,192 items. */
const PULL_PAGE_SIZE = 1000;
const upsertWhitelistEntriesRef = makeFunctionReference<
  "mutation",
  { entries: WhitelistUpsertArgs[] },
  null
>("whitelist:upsertWhitelistEntries");
const listWhitelistRef = makeFunctionReference<
  "query",
  Record<string, never>,
  RemoteWhitelistEntry[]
>("whitelist:listWhitelist");
type WhitelistPage = { page: RemoteWhitelistEntry[]; isDone: boolean; continueCursor: string };
const listWhitelistPageRef = makeFunctionReference<
  "query",
  { paginationOpts: { numItems: number; cursor: string | null } },
  WhitelistPage
>("whitelist:listWhitelistPage");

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
export async function pushOutbox(
  items: OutboxItem[],
  onAccepted?: (actionIds: string[]) => Promise<void>,
): Promise<string[]> {
  const synced: string[] = [];
  let batchUnsupported = false;
  for (const batch of outboxToRecordBatches(items, PUSH_BATCH_SIZE)) {
    if (!batchUnsupported) {
      try {
        await client().mutation(recordActionsRef, { actions: batch.args });
        await onAccepted?.(batch.actionIds);
        synced.push(...batch.actionIds);
        continue;
      } catch (error) {
        if (!isMissingFunctionError(error)) throw error;
        batchUnsupported = true;
      }
    }
    for (const item of batch.items) {
      await client().mutation(recordActionRef, outboxItemToRecordArgs(item));
      await onAccepted?.([item.action.actionId]);
      synced.push(item.action.actionId);
    }
  }
  return synced;
}

/** Pull all blocked accounts from Convex, one page at a time. */
export async function pullBlocked(): Promise<RemoteAccount[]> {
  const accounts: RemoteAccount[] = [];
  let cursor: string | null = null;
  for (;;) {
    const result: BlockedPage = await client().query(listBlockedPageRef, {
      paginationOpts: { numItems: PULL_PAGE_SIZE, cursor },
    });
    accounts.push(...result.page);
    if (result.isDone) {
      return accounts;
    }
    cursor = result.continueCursor;
  }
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
  while (!(await client().mutation(clearOwnerRef, {}))) {
    // Each call deletes one batch; repeat until the server reports nothing left.
  }
}

/** This adapter, wired to `sync-engine.ts`'s `CloudAdapter` seam: the blocked
 *  collection's default `loadAdapter` lazily imports this module and uses
 *  `convexAdapter`. */
export const convexAdapter = {
  isConfigured: isCloudConfigured,
  push: pushOutbox,
  pull: pullBlocked,
  clear: clearCloud,
} satisfies CloudAdapter;

/** Push queued whitelist changes to Convex; returns the action ids that were accepted.
 *  Batches of PUSH_BATCH_SIZE go through one `upsertWhitelistEntries` round-trip each,
 *  so a large import never pays a per-handle write. The whitelist table is new with
 *  its batched mutation, so there is no legacy per-item fallback to mirror here. The
 *  WhitelistOutboxItem -> args mapping lives in whitelist-wire (`whitelistOutboxToBatches`)
 *  so it is unit-tested; this is the thin live-Convex I/O wrapper around it. */
export async function pushWhitelistOutbox(
  items: WhitelistOutboxItem[],
  onAccepted?: (actionIds: string[]) => Promise<void>,
): Promise<string[]> {
  const synced: string[] = [];
  for (const batch of whitelistOutboxToBatches(items, PUSH_BATCH_SIZE)) {
    await client().mutation(upsertWhitelistEntriesRef, { entries: batch.args });
    await onAccepted?.(batch.actionIds);
    synced.push(...batch.actionIds);
  }
  return synced;
}

/** Pull all whitelist entries (both statuses) from Convex. */
export async function pullWhitelist(): Promise<RemoteWhitelistEntry[]> {
  const entries: RemoteWhitelistEntry[] = [];
  let cursor: string | null = null;
  for (;;) {
    let result: WhitelistPage;
    if (cursor === null) {
      try {
        result = await client().query(listWhitelistPageRef, {
          paginationOpts: { numItems: PULL_PAGE_SIZE, cursor },
        });
      } catch (error) {
        if (!isMissingFunctionError(error)) throw error;
        return client().query(listWhitelistRef, {});
      }
    } else {
      result = await client().query(listWhitelistPageRef, {
        paginationOpts: { numItems: PULL_PAGE_SIZE, cursor },
      });
    }
    entries.push(...result.page);
    if (result.isDone) {
      return entries;
    }
    cursor = result.continueCursor;
  }
}

/** The whitelist collection's adapter. No `clear`: "Wipe cloud data" stays
 *  blocklist-only by spec, so the whitelist transport has nothing to wipe. */
export const whitelistConvexAdapter = {
  isConfigured: isCloudConfigured,
  push: pushWhitelistOutbox,
  pull: pullWhitelist,
} satisfies CloudAdapter<WhitelistOutboxItem, RemoteWhitelistEntry>;
