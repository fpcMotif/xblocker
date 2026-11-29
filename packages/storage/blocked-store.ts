// Local store of blocked / muted X accounts, persisted in chrome.storage.local.
//
// This is the source of truth for the extension's hot path: the block loop reads and
// writes here with no network involved. The optional Convex cloud backup
// (`convex-sync.ts`) is a thin layer on top that drains the outbox this store keeps.
//
// Storage layout (all under chrome.storage.local):
//   - `blockedAccounts`:          Record<key, BlockedAccount>  (object map, O(1) lookup)
//   - `blockedOutbox:<actionId>`: OutboxItem                   (one key per action waiting
//                                                               to sync to the cloud)
//   - `blockedOutbox`:            OutboxItem[]                 (legacy array; read and
//                                                               drained, never appended)
//
// One key per queued action means no writer ever read-modify-writes the outbox: a
// record adds its own key and markSynced removes keys. The content script and the sync
// contexts (popup, options, worker) have separate mutation chains, so a shared array
// let a markSynced write back a stale copy and erase an action queued meanwhile.

import {
  accountKeyFor,
  foldAccountSnapshot,
  mergeBlockedAccount,
  summarizeAccounts,
  type BlockAction,
  type BlockedAccount,
  type BlockedStats,
  type RecordInput,
  type RemoteAccountSnapshot,
} from "./blocked-merge";
import { storageGetByPrefix, storageRemove, storageSet } from "./chrome-storage";

const ACCOUNTS_KEY = "blockedAccounts";
const ACCOUNT_ITEM_PREFIX = "blockedAccount:";
const XID_ALIAS_PREFIX = "blockedXid:";
const STATS_KEY = "blockedStats";
const LEGACY_OUTBOX_KEY = "blockedOutbox";
const OUTBOX_ITEM_PREFIX = `${LEGACY_OUTBOX_KEY}:`;

/** The legacy outbox array's storage key. */
export const OUTBOX_STORAGE_KEY = LEGACY_OUTBOX_KEY;

export function accountItemKey(storeKey: string): string {
  return `${ACCOUNT_ITEM_PREFIX}${storeKey}`;
}

export function xidAliasKey(xUserId: string): string {
  return `${XID_ALIAS_PREFIX}${xUserId}`;
}

/** The storage key that holds one queued action. */
export function outboxItemKey(actionId: string): string {
  return `${OUTBOX_ITEM_PREFIX}${actionId}`;
}

/** Whether a chrome.storage key belongs to the outbox, so the background worker can
 *  watch it (a queued action is the signal that a cloud sync is worth scheduling). */
export function isOutboxStorageKey(key: string): boolean {
  return key === LEGACY_OUTBOX_KEY || key.startsWith(OUTBOX_ITEM_PREFIX);
}

function isOutboxItem(value: unknown): value is OutboxItem {
  return (
    typeof value === "object" &&
    value !== null &&
    "action" in value &&
    typeof value.action === "object" &&
    value.action !== null &&
    "actionId" in value.action
  );
}

/** Every queued action, legacy array first, then per-item keys in action-time order.
 *  Order matters: the cloud fold takes `status` from the last action it applies. */
function readOutbox(all: Record<string, unknown>): {
  items: OutboxItem[];
  legacy: OutboxItem[];
} {
  const stored = all[LEGACY_OUTBOX_KEY];
  const legacy = Array.isArray(stored) ? stored.filter(isOutboxItem) : [];
  const keyed = Object.entries(all)
    .filter(([key]) => key.startsWith(OUTBOX_ITEM_PREFIX))
    .map(([, value]) => value)
    .filter(isOutboxItem)
    .toSorted((a, b) => a.action.at - b.action.at);
  return { items: [...legacy, ...keyed], legacy };
}

type AccountMap = Record<string, BlockedAccount>;

/** One queued action awaiting a push to the cloud backup. */
export type OutboxItem = {
  accountKey: string;
  xUserId?: string;
  handle: string;
  idUnknown: boolean;
  action: BlockAction;
};

/** Row shape returned by the Convex `listBlockedPage` query, merged back in on pull. The single
 *  definition lives in blocked-merge alongside the fold that consumes it. */
export type RemoteAccount = RemoteAccountSnapshot;

export interface BlockedStore {
  record(input: RecordInput): Promise<BlockedAccount>;
  list(): Promise<BlockedAccount[]>;
  stats(): Promise<BlockedStats>;
  /** Actions not yet confirmed synced to the cloud. */
  pending(): Promise<OutboxItem[]>;
  /** Drop outbox entries whose action ids the cloud has now accepted. */
  markSynced(actionIds: string[]): Promise<void>;
  /** Union remote accounts into the local map (cloud pull). */
  mergeRemote(remote: RemoteAccount[]): Promise<void>;
  /** Subscribe to account changes; returns an unsubscribe function. */
  onChange(callback: (stats: BlockedStats) => void): () => void;
}

function genId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Deliberately NOT packages/storage/chrome-storage.ts's storageGet: that helper degrades a failed
// get to `undefined`, but a read-modify-write mutation here must instead REJECT on a
// failed read (a thrown TypeError on `result[key]` when the callback gets no result
// object) so enqueueMutation's chain sees a rejection and skips the write rather than
// silently overwriting ACCOUNTS_KEY/OUTBOX_KEY with a `{}` built from a failed read.
function readKey<T>(key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    // Annotate the (inherently untyped) storage result so the value flows out as T
    // without an unsafe assertion.
    chrome.storage.local.get(key, (result: { [storageKey: string]: T | undefined } | undefined) => {
      // Real chrome runs this callback after get() returns, so a throw here would
      // escape the promise and leave the mutation chain waiting forever.
      if (result === undefined) {
        reject(new Error(`chrome.storage.local read of ${key} failed`));
        return;
      }
      resolve(result[key]);
    });
  });
}

function readKeys(keys: string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result: Record<string, unknown> | undefined) => {
      if (result === undefined) {
        reject(new Error(`chrome.storage.local read of ${keys.join(",")} failed`));
        return;
      }
      resolve(result);
    });
  });
}

function normalizeHandleForLookup(handle: string): string {
  return handle.replace(/^@/, "").trim().toLowerCase();
}

function isAccountMap(value: unknown): value is AccountMap {
  return typeof value === "object" && value !== null;
}

function isBlockedAccount(value: unknown): value is BlockedAccount {
  return (
    typeof value === "object" &&
    value !== null &&
    "key" in value &&
    typeof value.key === "string" &&
    "handle" in value &&
    typeof value.handle === "string"
  );
}

function isBlockedStats(value: unknown): value is BlockedStats {
  return (
    typeof value === "object" &&
    value !== null &&
    "accounts" in value &&
    typeof value.accounts === "number" &&
    "blocked" in value &&
    typeof value.blocked === "number" &&
    "muted" in value &&
    typeof value.muted === "number"
  );
}

function sameStats(a: BlockedStats, b: BlockedStats): boolean {
  return a.accounts === b.accounts && a.blocked === b.blocked && a.muted === b.muted;
}

function sameRollup(a: BlockedAccount, b: BlockedAccount): boolean {
  return (
    a.handle === b.handle &&
    a.idUnknown === b.idUnknown &&
    a.xUserId === b.xUserId &&
    a.firstActionAt === b.firstActionAt &&
    a.lastActionAt === b.lastActionAt &&
    a.blockCount === b.blockCount &&
    a.muteCount === b.muteCount &&
    a.status === b.status
  );
}

export function createBlockedStore(): BlockedStore {
  // chrome.storage has no transactions, so read-modify-write mutations are
  // serialized through this chain; concurrent record/markSynced/mergeRemote
  // calls queue instead of racing (XB-BUG-08 family). The chain is advanced by
  // a settled (never-rejecting) promise so one failed mutation cannot wedge it.
  //
  // SCOPE: this serializes only WITHIN one JS context. `blockedStore` is a
  // per-context singleton, and the popup/background (running mergeRemote on a cloud
  // pull) and the content script (running record) are separate contexts whose
  // singletons can still lose-update each other on ACCOUNTS_KEY: each does its own
  // read-modify-write, so whichever storage.set lands last wins that key, dropping
  // the other side's account-map update. That is SELF-HEALING, not merely harmless:
  // record() writes ACCOUNTS_KEY and OUTBOX_KEY together in ONE storage.set, while
  // mergeRemote only ever writes ACCOUNTS_KEY — so a clobbered account-map update can
  // never take its matching outbox entry down with it. The queued action still gets
  // pushed to the cloud on the next sync, and the next pull's mergeRemote (which folds
  // by taking the max of both sides' counts, see foldAccountSnapshot) brings the
  // clobbered side back up to the correct rolled-up total. So a cross-context race
  // here costs at most a transient stale count between the clobber and the next sync
  // round-trip, never a lost block/mute/unblock. popup/main.ts's stats()/onChange()
  // reads are therefore best-effort snapshots of that eventually-consistent state,
  // not a reason to add a stronger (re-read-and-revalidate) write here.
  let mutationChain: Promise<unknown> = Promise.resolve();
  let migrationPromise: Promise<void> | undefined;

  function enqueueMutation<T>(mutate: () => Promise<T>): Promise<T> {
    const run = mutationChain.then(mutate);
    mutationChain = run.catch(() => undefined);
    return run;
  }

  async function readAccountsMap(): Promise<AccountMap> {
    const raw = await storageGetByPrefix(ACCOUNT_ITEM_PREFIX);
    const map: AccountMap = {};
    for (const [storageKey, value] of Object.entries(raw)) {
      if (isBlockedAccount(value)) {
        map[storageKey.slice(ACCOUNT_ITEM_PREFIX.length)] = value;
      }
    }
    return map;
  }

  async function migrate(): Promise<void> {
    const legacy = await readKey<unknown>(ACCOUNTS_KEY);
    if (!isAccountMap(legacy)) return;

    const union = await readAccountsMap();
    const write: Record<string, unknown> = {};

    for (const [storeKey, account] of Object.entries(legacy)) {
      if (!(storeKey in union) && isBlockedAccount(account)) {
        union[storeKey] = account;
        write[accountItemKey(storeKey)] = account;
        if (account.xUserId && account.xUserId !== storeKey) {
          write[xidAliasKey(account.xUserId)] = storeKey;
        }
      }
    }

    write[STATS_KEY] = summarizeAccounts(Object.values(union));
    await storageSet(write);
    await storageRemove(ACCOUNTS_KEY);
  }

  function ensureMigrated(): Promise<void> {
    if (!migrationPromise) {
      migrationPromise = migrate().catch((error: unknown) => {
        migrationPromise = undefined;
        throw error;
      });
    }
    return migrationPromise;
  }

  return {
    record(input) {
      return enqueueMutation(async () => {
        await ensureMigrated();
        const directKey = accountKeyFor(input);
        const directStorageKey = accountItemKey(directKey);
        const handleKey = input.xUserId ? accountKeyFor({ handle: input.handle }) : undefined;
        const handleStorageKey = handleKey ? accountItemKey(handleKey) : undefined;
        const aliasKey = input.xUserId ? xidAliasKey(input.xUserId) : undefined;
        const keysToRead = [directStorageKey, STATS_KEY];
        if (handleStorageKey && aliasKey) {
          keysToRead.push(handleStorageKey, aliasKey);
        }

        const read = await readKeys(keysToRead);
        let existingKey: string | undefined;
        let existing: BlockedAccount | undefined;
        const directVal = read[directStorageKey];
        if (isBlockedAccount(directVal)) {
          existingKey = directKey;
          existing = directVal;
        } else if (handleKey && handleStorageKey && aliasKey) {
          const handleVal = read[handleStorageKey];
          if (isBlockedAccount(handleVal)) {
            existingKey = handleKey;
            existing = handleVal;
          } else {
            const aliasTarget = read[aliasKey];
            if (typeof aliasTarget === "string") {
              const aliasVal = await readKey<unknown>(accountItemKey(aliasTarget));
              if (isBlockedAccount(aliasVal)) {
                existingKey = aliasTarget;
                existing = aliasVal;
              }
            }
          }
        } else if (!input.xUserId) {
          const wanted = normalizeHandleForLookup(input.handle);
          const known = Object.entries(await readAccountsMap()).find(
            ([, account]) =>
              !account.idUnknown && normalizeHandleForLookup(account.handle) === wanted,
          );
          if (known) {
            [existingKey, existing] = known;
          }
        }

        const merged = mergeBlockedAccount(existing, input, Date.now(), genId);
        const storeKey = existingKey ?? merged.key;
        const write: Record<string, unknown> = {
          [accountItemKey(storeKey)]: merged,
        };
        if (merged.xUserId && merged.xUserId !== storeKey) {
          write[xidAliasKey(merged.xUserId)] = storeKey;
        }
        const storedStats = read[STATS_KEY];
        if (isBlockedStats(storedStats)) {
          const prevStats = existing
            ? summarizeAccounts([existing])
            : { accounts: 0, blocked: 0, muted: 0 };
          const nextStats = summarizeAccounts([merged]);
          write[STATS_KEY] = {
            accounts: storedStats.accounts + nextStats.accounts - prevStats.accounts,
            blocked: storedStats.blocked + nextStats.blocked - prevStats.blocked,
            muted: storedStats.muted + nextStats.muted - prevStats.muted,
          };
        }

        const lastAction = merged.actions[merged.actions.length - 1];
        if (lastAction) {
          const item: OutboxItem = {
            accountKey: storeKey,
            ...(merged.xUserId ? { xUserId: merged.xUserId } : undefined),
            handle: merged.handle,
            idUnknown: merged.idUnknown,
            action: lastAction,
          };
          write[outboxItemKey(lastAction.actionId)] = item;
        }

        await storageSet(write);
        return merged;
      });
    },

    async list() {
      await ensureMigrated();
      const raw = await storageGetByPrefix(ACCOUNT_ITEM_PREFIX, [STATS_KEY]);
      const accounts: BlockedAccount[] = [];
      for (const [key, value] of Object.entries(raw)) {
        if (key.startsWith(ACCOUNT_ITEM_PREFIX) && isBlockedAccount(value)) {
          accounts.push(value);
        }
      }
      const computed = summarizeAccounts(accounts);
      const storedStats = raw[STATS_KEY];
      if (!isBlockedStats(storedStats) || !sameStats(storedStats, computed)) {
        await storageSet({ [STATS_KEY]: computed });
      }
      return accounts;
    },

    async stats() {
      await ensureMigrated();
      const stored = await readKey<unknown>(STATS_KEY);
      if (isBlockedStats(stored)) return stored;
      const computed = summarizeAccounts(Object.values(await readAccountsMap()));
      await storageSet({ [STATS_KEY]: computed });
      return computed;
    },

    async pending() {
      return readOutbox(await storageGetByPrefix(OUTBOX_ITEM_PREFIX, [LEGACY_OUTBOX_KEY])).items;
    },

    markSynced(actionIds) {
      if (actionIds.length === 0) return Promise.resolve();
      return enqueueMutation(async () => {
        await storageRemove(actionIds.map(outboxItemKey));
        // Only the legacy array still needs a read-modify-write. Nothing appends to it
        // any more, so a stale copy can only resurrect an item (a harmless re-push).
        const { legacy } = readOutbox(
          await storageGetByPrefix(OUTBOX_ITEM_PREFIX, [LEGACY_OUTBOX_KEY]),
        );
        const done = new Set(actionIds);
        if (legacy.some((item) => done.has(item.action.actionId))) {
          await storageSet({
            [LEGACY_OUTBOX_KEY]: legacy.filter((item) => !done.has(item.action.actionId)),
          });
        }
      });
    },

    mergeRemote(remote) {
      if (remote.length === 0) return Promise.resolve();
      return enqueueMutation(async () => {
        await ensureMigrated();
        const map = await readAccountsMap();
        const keyByXUserId = new Map<string, string>();
        const keyByUnknownHandle = new Map<string, string>();
        const keyByKnownHandle = new Map<string, string>();
        for (const [candidate, account] of Object.entries(map)) {
          if (account.xUserId && !keyByXUserId.has(account.xUserId)) {
            keyByXUserId.set(account.xUserId, candidate);
          }
          const handleKey = normalizeHandleForLookup(account.handle);
          const byHandle = account.idUnknown ? keyByUnknownHandle : keyByKnownHandle;
          if (!byHandle.has(handleKey)) {
            byHandle.set(handleKey, candidate);
          }
        }
        const dirty = new Map<string, BlockedAccount>();

        for (const row of remote) {
          const key = accountKeyFor({ xUserId: row.xUserId, handle: row.handle });
          let localKey = key in map ? key : keyByXUserId.get(row.xUserId);
          // Correlate a still-handle-keyed local record (id unknown) with a remote row that
          // now carries the id, by screen name — so an id learned on another device folds in
          // here instead of creating a duplicate account.
          if (!localKey) {
            localKey = (row.idUnknown ? keyByKnownHandle : keyByUnknownHandle).get(
              normalizeHandleForLookup(row.handle),
            );
          }

          if (!localKey) {
            const created: BlockedAccount = {
              key,
              handle: row.handle,
              idUnknown: row.idUnknown,
              // A handle-keyed cloud row stores "@handle" in xUserId as its key; locally
              // that is not a real id, so only keep xUserId when the id is actually known.
              ...(!row.idUnknown && row.xUserId ? { xUserId: row.xUserId } : undefined),
              firstActionAt: row.firstActionAt,
              lastActionAt: row.lastActionAt,
              blockCount: row.blockCount,
              muteCount: row.muteCount,
              status: row.status,
              actions: [],
            };
            map[key] = created;
            dirty.set(key, created);
            if (created.xUserId && !keyByXUserId.has(created.xUserId)) {
              keyByXUserId.set(created.xUserId, key);
            }
            const handleKey = normalizeHandleForLookup(created.handle);
            const byHandle = created.idUnknown ? keyByUnknownHandle : keyByKnownHandle;
            if (!byHandle.has(handleKey)) {
              byHandle.set(handleKey, key);
            }
            continue;
          }

          const local = map[localKey];
          if (!local) continue;
          // Reconcile the local record with the remote snapshot (pure, unit-tested fold).
          const next = foldAccountSnapshot(local, row);
          if (sameRollup(local, next)) continue;
          map[localKey] = next;
          dirty.set(localKey, next);
          if (next.xUserId && !keyByXUserId.has(next.xUserId)) {
            keyByXUserId.set(next.xUserId, localKey);
          }
          if (local.idUnknown && !next.idUnknown) {
            const handleKey = normalizeHandleForLookup(local.handle);
            if (keyByUnknownHandle.get(handleKey) === localKey) {
              keyByUnknownHandle.delete(handleKey);
            }
            if (!keyByKnownHandle.has(handleKey)) {
              keyByKnownHandle.set(handleKey, localKey);
            }
          }
        }

        if (dirty.size === 0) return;
        const write: Record<string, unknown> = {
          [STATS_KEY]: summarizeAccounts(Object.values(map)),
        };
        for (const [storeKey, account] of dirty) {
          write[accountItemKey(storeKey)] = account;
          if (account.xUserId && account.xUserId !== storeKey) {
            write[xidAliasKey(account.xUserId)] = storeKey;
          }
        }
        await storageSet(write);
      });
    },

    onChange(callback) {
      const onChanged = chrome.storage?.onChanged;
      if (!onChanged || typeof onChanged.addListener !== "function") {
        return () => {};
      }
      const listener = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string,
      ) => {
        const change = changes[STATS_KEY];
        if (areaName !== "local" || !change || !isBlockedStats(change.newValue)) return;
        callback(change.newValue);
      };
      onChanged.addListener(listener);
      return () => onChanged.removeListener(listener);
    },
  };
}

/** Shared singleton for app code. */
export const blockedStore = createBlockedStore();
