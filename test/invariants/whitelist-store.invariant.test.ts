import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import {
  applyWhitelistUpsert,
  type RemoteWhitelistEntry,
  type WhitelistEntryRollup,
} from "../../packages/storage/whitelist-merge";
import { createWhitelistStore, getWhitelist } from "../../packages/storage/whitelist-store";
import { outboxItemToUpsertArgs } from "../../packages/sync/whitelist-wire";
import { storageFake, type StorageItems } from "../setup";

const RUNS = { numRuns: 1000, seed: 20261129 };

let clock = 0;
let nowSpy: { mockRestore(): void } | undefined;

beforeEach(() => {
  clock = 1000;
  nowSpy = spyOn(Date, "now").mockImplementation(() => ++clock);
});

afterEach(() => {
  nowSpy?.mockRestore();
});

type DeviceOp =
  | { op: "add"; device: 0 | 1; handle: string }
  | { op: "remove"; device: 0 | 1; handle: string }
  | { op: "sync"; device: 0 | 1 };

const handleArb = fc.constantFrom("alice", "Alice", "bob", "carol");
const deviceArb = fc.constantFrom<0 | 1>(0, 1);
const deviceOpArb: fc.Arbitrary<DeviceOp> = fc.oneof(
  fc.record({ op: fc.constant("add" as const), device: deviceArb, handle: handleArb }),
  fc.record({ op: fc.constant("remove" as const), device: deviceArb, handle: handleArb }),
  fc.record({ op: fc.constant("sync" as const), device: deviceArb }),
);

type Device = { data: StorageItems; store: ReturnType<typeof createWhitelistStore> };

async function onDevice<T>(device: Device, task: () => Promise<T>): Promise<T> {
  storageFake.data = device.data;
  try {
    return await task();
  } finally {
    device.data = storageFake.data;
  }
}

async function syncDevice(device: Device, cloud: Map<string, WhitelistEntryRollup>) {
  await onDevice(device, async () => {
    const pending = await device.store.pendingWhitelistOutbox();
    for (const item of pending) {
      const args = outboxItemToUpsertArgs(item);
      const folded = applyWhitelistUpsert(cloud.get(args.handle), args);
      if (folded) cloud.set(args.handle, folded);
    }
    await device.store.markWhitelistSynced(pending.map((item) => item.actionId));
    const remote: RemoteWhitelistEntry[] = [...cloud.values()].map(
      ({ handle, status, updatedAt }) => ({ handle, status, updatedAt }),
    );
    await device.store.mergeRemoteWhitelist(remote);
  });
}

function lowerSet(list: string[]): string[] {
  return [...new Set(list.map((h) => h.toLowerCase()))].toSorted();
}

describe("WhitelistStore", () => {
  test("adds and removes keep the list free of case-insensitive duplicates and queue one change each", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({ op: fc.constantFrom("add", "remove", "addMany"), handle: handleArb }),
          { maxLength: 10 },
        ),
        async (ops) => {
          storageFake.reset();
          const store = createWhitelistStore();
          let changes = 0;
          for (const { op, handle } of ops) {
            const before = await getWhitelist();
            if (op === "add") await store.addToWhitelist(handle);
            else if (op === "addMany")
              await store.addManyToWhitelist([handle, handle.toUpperCase()]);
            else await store.removeFromWhitelist(handle);
            const after = await getWhitelist();
            if (after.length !== before.length) changes += 1;
          }
          const list = await getWhitelist();
          expect(lowerSet(list).length).toBe(list.length);
          expect((await store.pendingWhitelistOutbox()).length).toBe(changes);
        },
      ),
      RUNS,
    );
  });

  test("backfill is idempotent", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(handleArb, { maxLength: 6 }), async (handles) => {
        storageFake.reset();
        const store = createWhitelistStore();
        await store.addManyToWhitelist(handles);
        await store.backfillWhitelistOutbox();
        const once = (await store.pendingWhitelistOutbox()).length;
        await store.backfillWhitelistOutbox();
        expect((await store.pendingWhitelistOutbox()).length).toBe(once);
      }),
      RUNS,
    );
  });

  test("two devices that each sync after their last change agree with the cloud", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(deviceOpArb, { maxLength: 10 }), async (ops) => {
        storageFake.reset();
        const cloud = new Map<string, WhitelistEntryRollup>();
        const devices: [Device, Device] = [
          { data: {}, store: createWhitelistStore() },
          { data: {}, store: createWhitelistStore() },
        ];
        for (const op of ops) {
          const device = devices[op.device];
          if (op.op === "sync") await syncDevice(device, cloud);
          else if (op.op === "add")
            await onDevice(device, () => device.store.addToWhitelist(op.handle));
          else await onDevice(device, () => device.store.removeFromWhitelist(op.handle));
        }
        await syncDevice(devices[0], cloud);
        await syncDevice(devices[1], cloud);
        await syncDevice(devices[0], cloud);
        const active = [...cloud.values()]
          .filter((row) => row.status === "active")
          .map((row) => row.handle);
        for (const device of devices) {
          const list = await onDevice(device, () => getWhitelist());
          expect(lowerSet(list)).toEqual(lowerSet(active));
        }
      }),
      RUNS,
    );
  });

  test.failing("removing with the same raw input that was added drops the entry", async () => {
    storageFake.reset();
    const store = createWhitelistStore();
    await store.addToWhitelist(" a");
    await store.removeFromWhitelist(" a");
    expect(await getWhitelist()).toEqual([]);
  });

  test.failing(
    "removing with the same raw input that was added drops the entry, seeded property",
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.stringMatching(/^@?\s?[a-z]{1,4}\s?$/), async (raw) => {
          storageFake.reset();
          const store = createWhitelistStore();
          if ((await store.addToWhitelist(raw)) !== "added") return;
          await store.removeFromWhitelist(raw);
          expect(await getWhitelist()).toEqual([]);
        }),
        RUNS,
      );
    },
  );
});
