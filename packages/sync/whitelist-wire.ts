// Pure Convex wire-format mapping for the whitelist mirror: WhitelistOutboxItem ->
// the cloud `upsertWhitelistEntries` mutation arguments. No chrome.* and no Convex SDK
// imports here — this module is unit-tested in isolation, and convex-sync.ts (the only
// Convex-aware module) imports it as a thin dependency rather than owning the mapping
// itself. Mirrors cloud-wire.ts exactly; kept as a package-root entry point (like
// cloud-wire.ts) so tests may import it under the packages/ deep-module rule.

import type {
  RemoteWhitelistEntry,
  WhitelistEntryStatus,
  WhitelistOutboxItem,
} from "../storage/whitelist-merge";

/** Arguments for one entry of the Convex `upsertWhitelistEntries` mutation. Built by
 *  `outboxItemToUpsertArgs` (kept here, not in convex-sync.ts, so the pure mapping is
 *  unit-tested). */
export type WhitelistUpsertArgs = {
  // The cloud row is keyed by the LOWERCASED handle: X handles are case-insensitive,
  // so the local entry's display casing must never fork the cloud into two rows.
  handle: string;
  status: "active" | "removed";
  updatedAt: number;
  clientActionId: string;
};

/** Map a queued whitelist outbox item to the cloud upsert arguments. */
export function outboxItemToUpsertArgs(item: WhitelistOutboxItem): WhitelistUpsertArgs {
  return {
    handle: item.handle.toLowerCase(),
    status: item.status,
    updatedAt: item.at,
    clientActionId: item.actionId,
  };
}

/** One chunk of outbox items ready for the batched `upsertWhitelistEntries` mutation:
 *  the mapped mutation args plus the action ids to mark synced once accepted, and the
 *  original items for symmetry with cloud-wire.ts's RecordBatch. */
export type WhitelistUpsertBatch = {
  args: WhitelistUpsertArgs[];
  actionIds: string[];
  items: WhitelistOutboxItem[];
};

type CoalescedWhitelistGroup = {
  winner: WhitelistOutboxItem;
  actionIds: string[];
  items: WhitelistOutboxItem[];
};

/**
 * Split the whitelist outbox into chunks of at most `size` items, each mapped to the
 * batched `upsertWhitelistEntries` args. One chunk = one HTTP round-trip and one Convex
 * transaction — a large import queues one outbox entry per handle but still pushes in
 * batches, never one round-trip per handle. Kept here rather than in convex-sync.ts so
 * the mapping is unit-tested; convex-sync stays a thin I/O wrapper.
 */
export function whitelistOutboxToBatches(
  items: WhitelistOutboxItem[],
  size: number,
): WhitelistUpsertBatch[] {
  const chunkSize = Math.max(1, Math.trunc(size));
  const groups: CoalescedWhitelistGroup[] = [];
  const byHandle = new Map<string, CoalescedWhitelistGroup>();

  for (const item of items) {
    const key = item.handle.toLowerCase();
    const existing = byHandle.get(key);
    if (!existing) {
      const group: CoalescedWhitelistGroup = {
        winner: item,
        actionIds: [item.actionId],
        items: [item],
      };
      byHandle.set(key, group);
      groups.push(group);
    } else {
      if (item.at >= existing.winner.at) {
        existing.winner = item;
      }
      existing.actionIds.push(item.actionId);
      existing.items.push(item);
    }
  }

  const batches: WhitelistUpsertBatch[] = [];
  for (let start = 0; start < groups.length; start += chunkSize) {
    const chunk = groups.slice(start, start + chunkSize);
    batches.push({
      args: chunk.map((group) => outboxItemToUpsertArgs(group.winner)),
      actionIds: chunk.flatMap((group) => group.actionIds),
      items: chunk.flatMap((group) => group.items),
    });
  }
  return batches;
}

export type CompactWhitelistEntryRow = readonly (string | number)[];

export type CompactWhitelistPushPayload = {
  b: number;
  e: readonly CompactWhitelistEntryRow[];
};

export type CompactWhitelistPullPayload = {
  c: number;
  b: number;
  r: readonly CompactWhitelistEntryRow[];
};

function encodeStatus(status: WhitelistEntryStatus): number {
  return status === "active" ? 1 : 0;
}

function decodeStatus(code: string | number | undefined): WhitelistEntryStatus {
  return Number(code) === 1 ? "active" : "removed";
}

function minUpdatedAt(entries: readonly { updatedAt: number }[]): number {
  let min = Infinity;
  for (const entry of entries) {
    min = Math.min(min, entry.updatedAt);
  }
  return min;
}

export function encodeCompactWhitelistPush(
  entries: readonly WhitelistUpsertArgs[],
): CompactWhitelistPushPayload {
  if (entries.length === 0) {
    return { b: 0, e: [] };
  }
  const b = minUpdatedAt(entries);
  return {
    b,
    e: entries.map((entry) => [
      entry.handle,
      encodeStatus(entry.status),
      entry.updatedAt - b,
      entry.clientActionId,
    ]),
  };
}

export function decodeCompactWhitelistPush(
  payload: CompactWhitelistPushPayload,
): WhitelistUpsertArgs[] {
  return payload.e.map((row) => ({
    handle: String(row[0]),
    status: decodeStatus(row[1]),
    updatedAt: payload.b + Number(row[2]),
    clientActionId: String(row[3]),
  }));
}

export function encodeCompactWhitelistPull(
  entries: readonly RemoteWhitelistEntry[],
  cursor: number,
): CompactWhitelistPullPayload {
  if (entries.length === 0) {
    return { c: cursor, b: 0, r: [] };
  }
  const b = minUpdatedAt(entries);
  return {
    c: cursor,
    b,
    r: entries.map((entry) => [entry.handle, encodeStatus(entry.status), entry.updatedAt - b]),
  };
}

export function decodeCompactWhitelistPull(payload: CompactWhitelistPullPayload): {
  items: RemoteWhitelistEntry[];
  cursor: number;
} {
  return {
    items: payload.r.map((row) => ({
      handle: String(row[0]),
      status: decodeStatus(row[1]),
      updatedAt: payload.b + Number(row[2]),
    })),
    cursor: payload.c,
  };
}
