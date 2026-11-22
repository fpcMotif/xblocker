import { storageGetByPrefix, storageRemove, storageSet } from "./chrome-storage";

export const ACTION_QUEUE_PREFIX = "actionQueue:";
export const MAX_QUEUE_ATTEMPTS = 3;

export function actionQueueItemKey(id: string): string {
  return `${ACTION_QUEUE_PREFIX}${id}`;
}

export type QueuedAction = {
  id: string;
  kind: "block" | "mute";
  handle: string;
  source: "reply-bar" | "auto";
  queuedAt: number;
  attempts: number;
  notBefore: number;
  state: "pending" | "done" | "failed";
  lastError?: string;
};

export type EnqueueActionInput = {
  kind: "block" | "mute";
  handle: string;
  source: "reply-bar" | "auto";
};

export interface ActionQueue {
  enqueue(items: EnqueueActionInput[]): Promise<QueuedAction[]>;
  nextDue(now?: number): Promise<QueuedAction | undefined>;
  markDone(id: string): Promise<void>;
  markAttemptFailed(
    id: string,
    error: string,
    now: number,
    backoffMs: number,
  ): Promise<QueuedAction | undefined>;
  list(): Promise<QueuedAction[]>;
}

function defaultGenId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isActionKind(value: unknown): value is "block" | "mute" {
  return value === "block" || value === "mute";
}

function isActionSource(value: unknown): value is "reply-bar" | "auto" {
  return value === "reply-bar" || value === "auto";
}

function isActionState(value: unknown): value is "pending" | "done" | "failed" {
  return value === "pending" || value === "done" || value === "failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isQueuedAction(value: unknown): value is QueuedAction {
  if (!isRecord(value)) return false;
  if (
    typeof value["id"] !== "string" ||
    !isActionKind(value["kind"]) ||
    typeof value["handle"] !== "string" ||
    !isActionSource(value["source"]) ||
    typeof value["queuedAt"] !== "number" ||
    typeof value["attempts"] !== "number" ||
    typeof value["notBefore"] !== "number" ||
    !isActionState(value["state"])
  ) {
    return false;
  }
  const lastError = value["lastError"];
  return lastError === undefined || typeof lastError === "string";
}

function readStrictKey(key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(key, (result: Record<string, unknown> | undefined) => {
      if (result === undefined || chrome.runtime.lastError) {
        reject(new Error("chrome.storage.local read failed"));
        return;
      }
      resolve(result[key]);
    });
  });
}

async function readQueueItems(): Promise<QueuedAction[]> {
  const raw = await storageGetByPrefix(ACTION_QUEUE_PREFIX);
  const items: QueuedAction[] = [];
  for (const value of Object.values(raw)) {
    if (isQueuedAction(value)) {
      items.push(value);
    }
  }
  return items.toSorted((a, b) => a.queuedAt - b.queuedAt);
}

export function createActionQueue(
  opts: { now?: () => number; genId?: () => string } = {},
): ActionQueue {
  const now = opts.now ?? Date.now;
  const genId = opts.genId ?? defaultGenId;
  let mutationChain: Promise<unknown> = Promise.resolve();

  function enqueueMutation<T>(mutate: () => Promise<T>): Promise<T> {
    const run = mutationChain.then(mutate);
    mutationChain = run.catch(() => undefined);
    return run;
  }

  return {
    enqueue(items) {
      if (items.length === 0) return Promise.resolve([]);
      return enqueueMutation(async () => {
        const existing = await readQueueItems();
        const pendingKeys = new Set(
          existing
            .filter((item) => item.state === "pending")
            .map((item) => `${item.kind}:${item.handle.toLowerCase()}`),
        );
        const queuedAt = now();
        const created: QueuedAction[] = [];
        const write: Record<string, unknown> = {};

        for (const input of items) {
          const dedupKey = `${input.kind}:${input.handle.toLowerCase()}`;
          if (pendingKeys.has(dedupKey)) continue;
          pendingKeys.add(dedupKey);
          const action: QueuedAction = {
            id: genId(),
            kind: input.kind,
            handle: input.handle,
            source: input.source,
            queuedAt,
            attempts: 0,
            notBefore: queuedAt,
            state: "pending",
          };
          created.push(action);
          write[actionQueueItemKey(action.id)] = action;
        }

        if (created.length > 0) {
          await storageSet(write);
        }
        return created;
      });
    },

    async nextDue(currentNow = now()) {
      const items = await readQueueItems();
      return items.find((item) => item.state === "pending" && item.notBefore <= currentNow);
    },

    markDone(id) {
      return enqueueMutation(async () => {
        await storageRemove(actionQueueItemKey(id));
      });
    },

    markAttemptFailed(id, error, failedAt, backoffMs) {
      return enqueueMutation(async () => {
        const key = actionQueueItemKey(id);
        const current = await readStrictKey(key);
        if (!isQueuedAction(current)) return undefined;
        const attempts = current.attempts + 1;
        const updated: QueuedAction = {
          ...current,
          attempts,
          notBefore: failedAt + backoffMs,
          state: attempts >= MAX_QUEUE_ATTEMPTS ? "failed" : "pending",
          lastError: error,
        };
        await storageSet({ [key]: updated });
        return updated;
      });
    },

    list() {
      return readQueueItems();
    },
  };
}
