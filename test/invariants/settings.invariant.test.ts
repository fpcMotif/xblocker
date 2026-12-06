import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  clampMaxReplies,
  DEFAULT_SETTINGS,
  MAX_REPLIES_LIMIT,
  normalizeSettings,
  normalizeUsername,
} from "../../packages/storage/settings";

const RUNS = { numRuns: 1000, seed: 20261129 };

const fieldValueArb = fc.oneof(
  fc.boolean(),
  fc.double(),
  fc.integer(),
  fc.string(),
  fc.constant(null),
  fc.constant(undefined),
  fc.object(),
);

const rawSettingsArb = fc.oneof(
  fc.anything(),
  fc.record(
    {
      protectWhitelist: fieldValueArb,
      protectThreadAuthor: fieldValueArb,
      protectResearchLinks: fieldValueArb,
      confirmDestructiveActions: fieldValueArb,
      keyboardMode: fieldValueArb,
      maxReplies: fieldValueArb,
      autoBlockSpam: fieldValueArb,
      evil: fieldValueArb,
    },
    { requiredKeys: [] },
  ),
);

describe("normalizeSettings", () => {
  test("is idempotent", () => {
    fc.assert(
      fc.property(rawSettingsArb, (raw) => {
        const once = normalizeSettings(raw);
        expect(normalizeSettings(once)).toEqual(once);
      }),
      RUNS,
    );
  });

  test("always yields exactly the known keys with well-typed values", () => {
    fc.assert(
      fc.property(rawSettingsArb, (raw) => {
        const settings = normalizeSettings(raw);
        expect(Object.keys(settings).toSorted()).toEqual(Object.keys(DEFAULT_SETTINGS).toSorted());
        for (const [key, value] of Object.entries(settings)) {
          if (key === "maxReplies") {
            expect(Number.isInteger(value)).toBe(true);
            expect(value).toBeGreaterThanOrEqual(1);
            expect(value).toBeLessThanOrEqual(MAX_REPLIES_LIMIT);
          } else {
            expect(typeof value).toBe("boolean");
          }
        }
      }),
      RUNS,
    );
  });

  test("keeps every field that is already valid", () => {
    fc.assert(
      fc.property(
        fc.record({
          protectWhitelist: fc.boolean(),
          protectThreadAuthor: fc.boolean(),
          protectResearchLinks: fc.boolean(),
          confirmDestructiveActions: fc.boolean(),
          keyboardMode: fc.boolean(),
          maxReplies: fc.integer({ min: 1, max: MAX_REPLIES_LIMIT }),
          autoBlockSpam: fc.boolean(),
        }),
        (valid) => {
          expect(normalizeSettings(valid)).toEqual(valid);
        },
      ),
      RUNS,
    );
  });
});

describe("clampMaxReplies", () => {
  test("is idempotent and lands in [1, MAX_REPLIES_LIMIT]", () => {
    fc.assert(
      fc.property(fc.oneof(fc.double(), fc.integer(), fc.string(), fc.anything()), (value) => {
        const once = clampMaxReplies(value);
        expect(clampMaxReplies(once)).toBe(once);
        expect(once).toBeGreaterThanOrEqual(1);
        expect(once).toBeLessThanOrEqual(MAX_REPLIES_LIMIT);
      }),
      RUNS,
    );
  });

  test("is monotone over finite numbers", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        (a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          expect(clampMaxReplies(lo)).toBeLessThanOrEqual(clampMaxReplies(hi));
        },
      ),
      RUNS,
    );
  });

  test.failing("is monotone over all numbers, infinities included", () => {
    expect(clampMaxReplies(Number.NEGATIVE_INFINITY)).toBeLessThanOrEqual(clampMaxReplies(0));
  });

  test.failing("is monotone over all numbers, seeded property", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true }), fc.double({ noNaN: true }), (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(clampMaxReplies(lo)).toBeLessThanOrEqual(clampMaxReplies(hi));
      }),
      RUNS,
    );
  });
});

describe("normalizeUsername", () => {
  test("is idempotent on its valid outputs", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.stringMatching(/^@?\s*[A-Za-z0-9_]{0,17}\s*$/)),
        (raw) => {
          const once = normalizeUsername(raw);
          if (once !== null) expect(normalizeUsername(once)).toBe(once);
        },
      ),
      RUNS,
    );
  });

  test("every valid output is a bare 1-15 character X screen name", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^@?\s*[A-Za-z0-9_@ ]{0,17}\s*$/), (raw) => {
        const once = normalizeUsername(raw);
        if (once !== null) expect(once).toMatch(/^[A-Za-z0-9_]{1,15}$/);
      }),
      RUNS,
    );
  });

  test("the result does not depend on a leading @", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9_]{1,16}$/), (bare) => {
        expect(normalizeUsername(`@${bare}`)).toBe(normalizeUsername(bare));
      }),
      RUNS,
    );
  });
});
