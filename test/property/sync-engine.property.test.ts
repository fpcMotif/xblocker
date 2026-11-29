import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { blockedStore } from "../../packages/storage/blocked-store.ts";
import {
  blockedCollection,
  runCloudSync,
  whitelistCollection,
} from "../../packages/sync/sync-engine.ts";
import { resetTestEnvironment } from "../setup.ts";
import {
  blockedRows,
  CONVEX_ARRAY_LIMIT,
  installFakeConvex,
  whitelistRows,
  withConvexUrl,
  type FakeConvex,
} from "./convex-fake.ts";

const rowCountArb = fc.oneof(
  fc.integer({ min: 0, max: 2500 }),
  fc.integer({ min: CONVEX_ARRAY_LIMIT - 5, max: CONVEX_ARRAY_LIMIT * 2 + 7 }),
);
const deploymentArb = fc
  .stringMatching(/^[a-z]{3,10}-[a-z]{3,10}-[0-9]{1,3}$/)
  .map((name) => `https://${name}.convex.cloud`);

let server: FakeConvex;
let restoreUrl: () => void = () => {};

beforeEach(() => {
  resetTestEnvironment();
  server = installFakeConvex();
});

afterEach(() => {
  server.restore();
  restoreUrl();
});

describe("sync-engine properties", () => {
  test("c7bf141 the blocked pull returns every cloud row, past Convex's array limit", async () => {
    await fc.assert(
      fc.asyncProperty(rowCountArb, deploymentArb, async (count, url) => {
        restoreUrl();
        restoreUrl = withConvexUrl(url);
        server.blocked = blockedRows(count);
        const adapter = await blockedCollection.loadAdapter();
        const pulled = await adapter.pull();
        expect(pulled.length).toBe(count);
        expect(new Set(pulled.map((row) => row.xUserId)).size).toBe(count);
      }),
      { numRuns: 12 },
    );
  });

  test("c7bf141 the cloud wipe deletes every row, however many batches it takes", async () => {
    await fc.assert(
      fc.asyncProperty(rowCountArb, deploymentArb, async (count, url) => {
        restoreUrl();
        restoreUrl = withConvexUrl(url);
        server.blocked = blockedRows(count);
        const adapter = await blockedCollection.loadAdapter();
        await adapter.clear?.();
        expect(server.blocked).toHaveLength(0);
      }),
      { numRuns: 12 },
    );
  });

  test("415e367 the whitelist pull returns every cloud entry, past Convex's array limit", async () => {
    await fc.assert(
      fc.asyncProperty(rowCountArb, deploymentArb, async (count, url) => {
        restoreUrl();
        restoreUrl = withConvexUrl(url);
        server.whitelist = whitelistRows(count);
        const adapter = await whitelistCollection.loadAdapter();
        const pulled = await adapter.pull();
        expect(pulled.length).toBe(count);
        expect(new Set(pulled.map((row) => row.handle)).size).toBe(count);
      }),
      { numRuns: 12 },
    );
  });

  test("026fc6d every Convex call goes to the deployment URL set at call time", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(deploymentArb, { minLength: 1, maxLength: 4 }), async (urls) => {
        for (const url of urls) {
          restoreUrl();
          restoreUrl = withConvexUrl(url);
          server.calls = [];
          const adapter = await blockedCollection.loadAdapter();
          await adapter.pull();
          expect(server.calls.length).toBeGreaterThan(0);
          for (const call of server.calls) {
            expect(call.url.startsWith(`${url}/api/`)).toBe(true);
          }
        }
      }),
      { numRuns: 20 },
    );
  });

  test("6d0a211 after a failed push, exactly the actions the cloud accepted are no longer pending", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 260 }),
        fc.nat({ max: 5 }),
        deploymentArb,
        async (count, failAt, url) => {
          resetTestEnvironment();
          server.restore();
          server = installFakeConvex();
          restoreUrl();
          restoreUrl = withConvexUrl(url);
          for (let index = 0; index < count; index++) {
            await blockedStore.record({
              handle: `spam_${index}`,
              kind: "block",
              source: "reply-bar",
              xUserId: String(9000 + index),
            });
          }
          const all = (await blockedStore.pending()).map((item) => item.action.actionId);
          const batches = Math.ceil(count / 50);
          server.failRecordBatchAt = failAt < batches ? failAt : undefined;

          const outcome = await runCloudSync(blockedCollection).then(
            () => "synced",
            () => "failed",
          );
          expect(outcome).toBe(server.failRecordBatchAt === undefined ? "synced" : "failed");

          const pending = new Set(
            (await blockedStore.pending()).map((item) => item.action.actionId),
          );
          const accepted = new Set(server.accepted);
          for (const actionId of all) {
            expect(pending.has(actionId)).toBe(!accepted.has(actionId));
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
