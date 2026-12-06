import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  readSettings,
} from "../../packages/storage/settings.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

const BOOLEAN_KEYS = [
  "protectWhitelist",
  "protectThreadAuthor",
  "protectResearchLinks",
  "confirmDestructiveActions",
  "keyboardMode",
  "autoBlockSpam",
] as const;
const KNOWN_KEYS = [...BOOLEAN_KEYS, "maxReplies"].toSorted();

function expectedMaxReplies(value: unknown): number {
  let parsed = Number.NaN;
  if (typeof value === "number") parsed = Math.trunc(value);
  if (typeof value === "string") parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return 50;
  return Math.min(200, Math.max(1, parsed));
}

const fieldValueArb = fc.oneof(
  fc.boolean(),
  fc.integer({ min: -1000, max: 1000 }),
  fc.double(),
  fc.string(),
  fc.constant(null),
  fc.constant(undefined),
  fc.array(fc.boolean(), { maxLength: 2 }),
  fc.object({ maxDepth: 1 }),
);

const blobArb = fc.oneof(
  fc.anything(),
  fc.record(
    {
      protectWhitelist: fieldValueArb,
      protectThreadAuthor: fieldValueArb,
      protectResearchLinks: fieldValueArb,
      confirmDestructiveActions: fieldValueArb,
      keyboardMode: fieldValueArb,
      autoBlockSpam: fieldValueArb,
      maxReplies: fieldValueArb,
      evil: fieldValueArb,
    },
    { requiredKeys: [] },
  ),
);

function field(raw: unknown, key: string): unknown {
  return typeof raw === "object" && raw !== null ? Reflect.get(raw, key) : undefined;
}

describe("settings properties", () => {
  test("1f84639 normalizeSettings validates each field on its own and keeps only known keys", () => {
    fc.assert(
      fc.property(blobArb, (raw) => {
        const settings = normalizeSettings(raw);
        expect(Object.keys(settings).toSorted()).toEqual(KNOWN_KEYS);
        for (const key of BOOLEAN_KEYS) {
          const value = field(raw, key);
          expect(settings[key]).toBe(typeof value === "boolean" ? value : DEFAULT_SETTINGS[key]);
        }
        expect(settings.maxReplies).toBe(expectedMaxReplies(field(raw, "maxReplies")));
      }),
      { numRuns: 500 },
    );
  });

  test("1f84639 readSettings returns the same normalized blob for anything stored", async () => {
    await fc.assert(
      fc.asyncProperty(blobArb, async (raw) => {
        resetTestEnvironment();
        if (raw !== undefined) storageFake.data["settings"] = raw;
        const settings = await readSettings();
        expect(Object.keys(settings).toSorted()).toEqual(KNOWN_KEYS);
        for (const key of BOOLEAN_KEYS) {
          expect(typeof settings[key]).toBe("boolean");
        }
        expect(Number.isInteger(settings.maxReplies)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});
