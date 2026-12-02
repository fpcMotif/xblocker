// Pure Convex wire-format mapping: OutboxItem -> the cloud `recordAction`/`recordActions`
// mutation arguments. No chrome.* and no Convex SDK imports here — this module is
// unit-tested in isolation, and convex-sync.ts (the only Convex-aware module) imports it
// as a thin dependency rather than owning the mapping itself.

import type {
  BlockActionKind,
  BlockedStatus,
  BlockSource,
  OutboxItem,
  RemoteAccountSnapshot,
} from "../storage/blocked-merge";

/** Arguments for the Convex `recordAction` mutation. Built by `outboxItemToRecordArgs`
 *  (kept here, not in convex-sync.ts, so the pure mapping is unit-tested). */
export type RecordActionArgs = {
  xUserId: string;
  handle: string;
  idUnknown: boolean;
  kind: BlockActionKind;
  at: number;
  source: BlockSource;
  clientActionId: string;
  fromAccount?: string;
  // The account's prior "@handle" key, sent only once a numeric id is learned, so the
  // cloud can fold a legacy handle-keyed row into the numeric one (one row per person).
  aliasKey?: string;
};

/**
 * Map a queued outbox item to the cloud `recordAction` arguments.
 *
 * The cloud row is keyed by the account's stable key: the numeric id once known,
 * otherwise "@handle". `aliasKey` carries the original "@handle" key whenever it differs
 * from the canonical key, which only happens after an id is learned for a handle-first
 * account — letting the cloud migrate the old row instead of creating a duplicate.
 */
export function outboxItemToRecordArgs(item: OutboxItem): RecordActionArgs {
  const xUserId = item.xUserId ?? item.accountKey;
  return {
    xUserId,
    handle: item.handle,
    idUnknown: item.idUnknown,
    kind: item.action.kind,
    at: item.action.at,
    source: item.action.source,
    clientActionId: item.action.actionId,
    ...(item.action.fromAccount ? { fromAccount: item.action.fromAccount } : undefined),
    ...(item.accountKey !== xUserId ? { aliasKey: item.accountKey } : undefined),
  };
}

/** One chunk of outbox items ready for the cloud's batched `recordActions` mutation:
 *  the mapped mutation args plus the action ids to mark synced once accepted, and the
 *  original items so a caller can fall back to per-item pushes. */
export type RecordBatch = {
  args: RecordActionArgs[];
  actionIds: string[];
  items: OutboxItem[];
};

/**
 * Split the outbox into chunks of at most `size` items, each mapped to the batched
 * `recordActions` args. One chunk = one HTTP round-trip and one Convex transaction;
 * pushing item-by-item made sync latency scale linearly with the outbox length
 * (~300ms per queued action). Kept here rather than in convex-sync.ts so the mapping
 * is unit-tested; convex-sync stays a thin I/O wrapper.
 */
export function outboxToRecordBatches(items: OutboxItem[], size: number): RecordBatch[] {
  const chunkSize = Math.max(1, Math.trunc(size));
  const batches: RecordBatch[] = [];
  for (let start = 0; start < items.length; start += chunkSize) {
    const chunk = items.slice(start, start + chunkSize);
    batches.push({
      args: chunk.map(outboxItemToRecordArgs),
      actionIds: chunk.map((item) => item.action.actionId),
      items: chunk,
    });
  }
  return batches;
}

const KIND_CODES: Record<BlockActionKind, number> = {
  block: 0,
  mute: 1,
  unblock: 2,
};

const KINDS: readonly BlockActionKind[] = ["block", "mute", "unblock"];

const SOURCE_CODES: Record<BlockSource, number> = {
  "reply-bar": 0,
  popup: 1,
  import: 2,
  background: 3,
  auto: 4,
};

const SOURCES: readonly BlockSource[] = ["reply-bar", "popup", "import", "background", "auto"];

export type CompactWireRow = readonly (string | number)[];

export type CompactBlockedPushPayload = {
  b: number;
  a: readonly CompactWireRow[];
};

export type CompactBlockedPullPayload = {
  c: number;
  b: number;
  r: readonly CompactWireRow[];
};

function minBy<T>(items: readonly T[], select: (item: T) => number): number {
  let min = Infinity;
  for (const item of items) {
    min = Math.min(min, select(item));
  }
  return min;
}

function decodeEnum<T extends string>(
  table: readonly T[],
  raw: string | number | undefined,
  label: string,
): T {
  const value = table[Number(raw)];
  if (value === undefined) {
    throw new Error(`Invalid compact ${label} code: ${String(raw)}`);
  }
  return value;
}

function nonEmptyString(value: string | number | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function encodeCompactBlockedPush(
  actions: readonly RecordActionArgs[],
): CompactBlockedPushPayload {
  if (actions.length === 0) {
    return { b: 0, a: [] };
  }
  const b = minBy(actions, (action) => action.at);
  return {
    b,
    a: actions.map((action) => {
      const row: (string | number)[] = [
        action.xUserId,
        action.handle,
        KIND_CODES[action.kind],
        action.at - b,
        SOURCE_CODES[action.source],
        action.clientActionId,
        action.idUnknown ? 1 : 0,
      ];
      if (action.aliasKey) {
        row.push(action.fromAccount ?? "", action.aliasKey);
      } else if (action.fromAccount) {
        row.push(action.fromAccount);
      }
      return row;
    }),
  };
}

export function decodeCompactBlockedPush(payload: CompactBlockedPushPayload): RecordActionArgs[] {
  return payload.a.map((row) => {
    const fromAccount = nonEmptyString(row[7]);
    const aliasKey = nonEmptyString(row[8]);
    return {
      xUserId: String(row[0]),
      handle: String(row[1]),
      idUnknown: Number(row[6]) !== 0,
      kind: decodeEnum(KINDS, row[2], "kind"),
      at: payload.b + Number(row[3]),
      source: decodeEnum(SOURCES, row[4], "source"),
      clientActionId: String(row[5]),
      ...(fromAccount ? { fromAccount } : undefined),
      ...(aliasKey ? { aliasKey } : undefined),
    };
  });
}

export function encodeCompactBlockedPull(
  accounts: readonly RemoteAccountSnapshot[],
  cursor: number,
): CompactBlockedPullPayload {
  if (accounts.length === 0) {
    return { c: cursor, b: 0, r: [] };
  }
  const b = minBy(accounts, (account) => account.firstActionAt);
  return {
    c: cursor,
    b,
    r: accounts.map((account) => {
      const flags = (account.idUnknown ? 1 : 0) | (account.status === "unblocked" ? 2 : 0);
      return [
        account.xUserId,
        account.handle,
        flags,
        account.firstActionAt - b,
        account.lastActionAt - account.firstActionAt,
        account.blockCount,
        account.muteCount,
      ];
    }),
  };
}

export function decodeCompactBlockedPull(payload: CompactBlockedPullPayload): {
  items: RemoteAccountSnapshot[];
  cursor: number;
} {
  return {
    items: payload.r.map((row) => {
      const flags = Number(row[2]);
      const firstActionAt = payload.b + Number(row[3]);
      const status: BlockedStatus = (flags & 2) !== 0 ? "unblocked" : "active";
      return {
        xUserId: String(row[0]),
        handle: String(row[1]),
        idUnknown: (flags & 1) !== 0,
        firstActionAt,
        lastActionAt: firstActionAt + Number(row[4]),
        blockCount: Number(row[5]),
        muteCount: Number(row[6]),
        status,
      };
    }),
    cursor: payload.c,
  };
}
