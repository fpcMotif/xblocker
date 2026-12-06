import { beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { blockedStore } from "../../packages/storage/blocked-store.ts";
import { runBackgroundCloudSync } from "../../packages/sync/background-sync.ts";
import {
  createCloudSyncSession,
  type CloudSyncSession,
} from "../../packages/sync/cloud-session.ts";
import type { AnyCloudAdapter } from "../../packages/sync/sync-engine.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

type Op = "manual" | "auto" | "wipe";

function actionIdOf(item: unknown): string {
  if (typeof item !== "object" || item === null || !("action" in item)) return "";
  const { action } = item;
  if (typeof action !== "object" || action === null || !("actionId" in action)) return "";
  return typeof action.actionId === "string" ? action.actionId : "";
}

async function seedOutbox(count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await blockedStore.record({
      handle: `seed_${index}`,
      kind: "block",
      source: "reply-bar",
      xUserId: String(500 + index),
    });
  }
}

async function checkGuard(session: CloudSyncSession, op: Op): Promise<void> {
  const busy = session.isInFlight();
  if (op === "wipe") {
    const result = await session.wipeCloud().then(
      () => "wiped",
      (error: unknown) => (error instanceof Error ? error.message : "error"),
    );
    if (busy) expect(result).toMatch(/in progress/);
    else expect(result).toBe("wiped");
  } else if (op === "manual") {
    const result = await session.runManual();
    if (busy) expect(result).toBeNull();
    else expect(result).not.toBeNull();
  } else {
    const result = await session.runAutoOnOpen(true);
    if (busy) expect(result).toEqual({ state: "syncing", detail: "" });
  }
}

beforeEach(() => {
  resetTestEnvironment();
});

describe("cloud-session properties", () => {
  test("27dd4f6 a wipe refuses while a sync holds the session, and syncs bow out while a wipe runs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.constantFrom<Op>("manual", "auto", "wipe"), { minLength: 2, maxLength: 5 }),
        fc.nat({ max: 3 }),
        async (s, ops, seeded) => {
          resetTestEnvironment();
          storageFake.data["cloudBackup"] = true;
          await seedOutbox(seeded);
          const cloud: string[] = [];
          const adapter: AnyCloudAdapter = {
            isConfigured: () => true,
            push: s.scheduleFunction(async function push(items: unknown[]) {
              const ids = items.map(actionIdOf);
              cloud.push(...ids);
              return ids;
            }),
            pull: s.scheduleFunction(async function pull() {
              return [];
            }),
          };
          const session = createCloudSyncSession({
            loadAdapter: async () => adapter,
            clearCloud: s.scheduleFunction(async function clearCloud() {
              cloud.length = 0;
            }),
            now: () => 1_000_000_000,
          });

          const outcomes: Array<Promise<void>> = ops.map((op) =>
            s.schedule(Promise.resolve(op)).then(() => checkGuard(session, op)),
          );
          await s.waitFor(Promise.all(outcomes));
        },
      ),
      { numRuns: 150 },
    );
  });

  test("f47be65 a background sync racing a wipe from another context never repopulates the wiped cloud", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 4 }), async (s, seeded) => {
        resetTestEnvironment();
        storageFake.data["cloudBackup"] = true;
        await seedOutbox(seeded);
        const cloud: string[] = [];
        const adapter: AnyCloudAdapter = {
          isConfigured: () => true,
          push: s.scheduleFunction(async function push(items: unknown[]) {
            const ids = items.map(actionIdOf);
            cloud.push(...ids);
            return ids;
          }),
          pull: s.scheduleFunction(async function pull() {
            return [];
          }),
        };
        const wiping = createCloudSyncSession({
          clearCloud: s.scheduleFunction(async function clearCloud() {
            cloud.length = 0;
          }),
        });

        const background = s
          .schedule(Promise.resolve("background"))
          .then(() => runBackgroundCloudSync(async () => adapter));
        const wipe = s.schedule(Promise.resolve("wipe")).then(() => wiping.wipeCloud());
        await s.waitFor(Promise.all([background, wipe]));

        expect(cloud).toEqual([]);
        expect(storageFake.data["cloudBackup"]).toBe(false);
      }),
      { numRuns: 150 },
    );
  });
});
