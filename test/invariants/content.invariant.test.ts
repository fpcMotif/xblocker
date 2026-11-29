import { beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { extractThreadAuthor, extractUsernameFromTweet } from "../../entrypoints/content/author";
import {
  BLOCK_THRESHOLD,
  classify,
  CRYPTO_LEXICON,
  ESCORT_LEXICON,
  type AccountText,
  type RuleId,
} from "../../entrypoints/content/spam-classifier";
import { intentFromClick } from "../../entrypoints/content/x-dom";
import { normalizeUsername } from "../../packages/storage/settings";
import { resetTestEnvironment } from "../setup";

const RUNS = { numRuns: 1000, seed: 20261129 };

const STRONG: ReadonlySet<RuleId> = new Set<RuleId>(["escort-strong", "crypto-strong"]);
const WEAK: readonly RuleId[] = ["name-emoji-template", "handle-shape", "throwaway-body"];

const fragmentArb = fc.constantFrom(
  ...ESCORT_LEXICON,
  ...CRYPTO_LEXICON,
  "北京",
  "加油",
  "🍊",
  "🌸",
  "🔥",
  "hello",
  "great work",
  "airbnb",
  "4pm",
  " ",
  "晚上门口",
  "0x0123456789abcdef0123456789abcdef",
);

const textArb = fc.array(fragmentArb, { maxLength: 5 }).map((parts) => parts.join(""));

const accountArb: fc.Arbitrary<AccountText> = fc.record({
  displayName: textArb,
  handle: fc.constantFrom("@dave", "@dave1979", "@Vanfmf", "@xyzwqrt", "@ok"),
  body: textArb,
});

const ZERO_WIDTH = ["​", "‌", "‍", "⁠", "﻿"];

function strongVerdict(text: AccountText): RuleId[] {
  return classify(text).matched.filter((id) => STRONG.has(id));
}

function insertEverywhere(text: string, char: string): string {
  return Array.from(text).join(char);
}

describe("classify", () => {
  test("score is 3 per strong rule plus 1 per weak rule, and block means score >= 3", () => {
    fc.assert(
      fc.property(accountArb, (text) => {
        const verdict = classify(text);
        const strong = verdict.matched.filter((id) => STRONG.has(id)).length;
        const weak = verdict.matched.filter((id) => WEAK.includes(id)).length;
        expect(verdict.score).toBe(3 * strong + weak);
        expect(verdict.block).toBe(verdict.score >= BLOCK_THRESHOLD);
        expect(verdict.block).toBe(strong > 0 || weak === WEAK.length);
        expect(new Set(verdict.matched).size).toBe(verdict.matched.length);
      }),
      RUNS,
    );
  });

  test("is deterministic across repeated calls", () => {
    fc.assert(
      fc.property(fc.array(accountArb, { minLength: 2, maxLength: 4 }), (texts) => {
        const first = texts.map(classify);
        expect(texts.map(classify)).toEqual(first);
      }),
      RUNS,
    );
  });

  test("strong rules ignore zero-width characters inserted between every character", () => {
    fc.assert(
      fc.property(accountArb, fc.constantFrom(...ZERO_WIDTH), (text, char) => {
        const padded: AccountText = {
          displayName: insertEverywhere(text.displayName, char),
          handle: text.handle,
          body: insertEverywhere(text.body, char),
        };
        expect(strongVerdict(padded)).toEqual(strongVerdict(text));
      }),
      RUNS,
    );
  });

  test("strong rules ignore full-width forms of ASCII letters and digits", () => {
    const toFullWidth = (value: string) =>
      value.replace(/[A-Za-z0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
    fc.assert(
      fc.property(accountArb, (text) => {
        const wide: AccountText = {
          displayName: toFullWidth(text.displayName),
          handle: text.handle,
          body: toFullWidth(text.body),
        };
        expect(strongVerdict(wide)).toEqual(strongVerdict(text));
      }),
      RUNS,
    );
  });

  test("strong rules ignore ASCII letter case", () => {
    fc.assert(
      fc.property(accountArb, (text) => {
        const upper: AccountText = {
          displayName: text.displayName.toUpperCase(),
          handle: text.handle,
          body: text.body.toUpperCase(),
        };
        expect(strongVerdict(upper)).toEqual(strongVerdict(text));
      }),
      RUNS,
    );
  });

  test.failing("strong rules ignore an invisible format character between letters", () => {
    const text: AccountText = {
      displayName: "",
      handle: "@ok",
      body: insertEverywhere("上门", "￹"),
    };
    expect(strongVerdict(text)).toEqual(["escort-strong"]);
  });

  test.failing("strong rules ignore every Unicode format character, seeded property", () => {
    const formatCharArb = fc
      .integer({ min: 0, max: 0xffff })
      .map((code) => String.fromCharCode(code))
      .filter((char) => /^\p{Cf}$/u.test(char));
    fc.assert(
      fc.property(
        fc.constantFrom("上门", "约炮", "bitcoin", "加微"),
        formatCharArb,
        (token, char) => {
          const plain: AccountText = { displayName: "", handle: "@ok", body: token };
          const padded: AccountText = { ...plain, body: insertEverywhere(token, char) };
          expect(strongVerdict(padded)).toEqual(strongVerdict(plain));
        },
      ),
      RUNS,
    );
  });
});

describe("author extraction", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  const hrefArb = fc.oneof(
    fc.stringMatching(/^\/[A-Za-z0-9_]{0,17}(\/status\/[0-9]{1,5})?$/),
    fc.constantFrom("/home", "/i/flow", "/search?q=x", "/@foo", "/", "/explore"),
  );

  test("every extracted author is a valid normalized screen name", () => {
    fc.assert(
      fc.property(
        fc.array(hrefArb, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (hrefs, byline) => {
          const article = document.createElement("article");
          article.setAttribute("data-testid", "tweet");
          const host = byline ? document.createElement("div") : article;
          if (byline) {
            host.setAttribute("data-testid", "User-Name");
            article.append(host);
          }
          for (const href of hrefs) {
            const link = document.createElement("a");
            link.setAttribute("href", href);
            link.setAttribute("role", "link");
            host.append(link);
          }
          const author = extractUsernameFromTweet(article);
          if (author !== null) expect(normalizeUsername(author)).toBe(author);
        },
      ),
      RUNS,
    );
  });

  test("the thread author from the URL is a valid normalized screen name or null", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^\/[A-Za-z0-9_]{0,20}\/status\/[0-9]{1,6}$/), (path) => {
        const author = extractThreadAuthor(document, `https://x.com${path}`);
        if (author !== null) expect(normalizeUsername(author)).toBe(author);
      }),
      RUNS,
    );
  });
});

describe("intentFromClick", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  function menuItem(label: string): Element {
    const item = document.createElement("div");
    item.setAttribute("role", "menuitem");
    item.textContent = label;
    document.body.append(item);
    return item;
  }

  test("a Block or Mute menu item classifies as that action", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9_]{1,15}$/),
        fc.constantFrom("Block", "Mute"),
        (handle, verb) => {
          expect(intentFromClick(menuItem(`${verb} @${handle}`))).toBe(
            verb === "Block" ? "block" : "mute",
          );
        },
      ),
      RUNS,
    );
  });

  test.failing("an Unblock menu item is never armed as a block intent", () => {
    expect(intentFromClick(menuItem("Unblock @a"))).toBeNull();
  });

  test.failing("an undo menu item is never armed as an intent, seeded property", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("Unblock", "Unmute", "解除封鎖", "取消屏蔽", "取消静音"),
        fc.stringMatching(/^[a-z]{1,5}$/),
        (verb, handle) => {
          expect(intentFromClick(menuItem(`${verb} @${handle}`))).toBeNull();
        },
      ),
      RUNS,
    );
  });
});
