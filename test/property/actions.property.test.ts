import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  createReplyBatchRunner,
  extractUsernameFromTweet,
} from "../../entrypoints/content/actions.ts";
import {
  actionCalls,
  installFetchStub,
  populateTweetPage,
  requestBodyText,
} from "../helpers/content-hooks.ts";
import { installImmediateTimers, settleMicrotasks } from "../helpers/timers.ts";
import { resetTestEnvironment, setDocumentCookie, setWindowLocation } from "../setup.ts";

const handleArb = fc.stringMatching(/^[a-z][a-z0-9_]{1,11}$/).map((name) => `u${name}`);

function link(href: string): HTMLAnchorElement {
  const anchor = document.createElement("a");
  anchor.setAttribute("href", href);
  anchor.setAttribute("role", "link");
  return anchor;
}

function byline(handle: string): HTMLElement {
  const block = document.createElement("div");
  block.setAttribute("data-testid", "User-Name");
  block.append(link(`/${handle}`), link(`/${handle}`), link(`/${handle}/status/123456789`));
  return block;
}

function bylessAuthor(handle: string, withProfileLink: boolean): HTMLElement {
  const block = document.createElement("div");
  if (withProfileLink) block.append(link(`/${handle}`));
  block.append(link(`/${handle}/status/987654321`));
  return block;
}

type Layout = {
  author: string;
  hasByline: boolean;
  withProfileLink: boolean;
  reposter: string | null;
  repliedTo: string | null;
  mentions: string[];
  quoted: string | null;
  contextFirst: boolean;
};

const layoutArb: fc.Arbitrary<Layout> = fc
  .uniqueArray(handleArb, { minLength: 6, maxLength: 6 })
  .chain(([author, reposter, repliedTo, quoted, mentionA, mentionB]) =>
    fc.record({
      author: fc.constant(author ?? "uauthor"),
      hasByline: fc.boolean(),
      withProfileLink: fc.boolean(),
      reposter: fc.option(fc.constant(reposter ?? "ureposter"), { nil: null }),
      repliedTo: fc.option(fc.constant(repliedTo ?? "ureplied"), { nil: null }),
      mentions: fc.subarray([mentionA ?? "uma", mentionB ?? "umb"]),
      quoted: fc.option(fc.constant(quoted ?? "uquoted"), { nil: null }),
      contextFirst: fc.boolean(),
    }),
  );

function buildArticle(layout: Layout): HTMLElement {
  const article = document.createElement("article");
  article.setAttribute("data-testid", "tweet");
  const context: HTMLElement[] = [];
  if (layout.reposter) {
    const social = document.createElement("div");
    social.setAttribute("data-testid", "socialContext");
    social.append(link(`/${layout.reposter}`));
    context.push(social);
  }
  if (layout.repliedTo) {
    const replying = document.createElement("div");
    replying.append(link(`/${layout.repliedTo}`));
    context.push(replying);
  }
  const authorBlock = layout.hasByline
    ? byline(layout.author)
    : bylessAuthor(layout.author, layout.withProfileLink);
  const body = document.createElement("div");
  body.setAttribute("data-testid", "tweetText");
  for (const mention of layout.mentions) body.append(link(`/${mention}`));
  const tail: HTMLElement[] = [body];
  if (layout.quoted) {
    const quote = document.createElement("div");
    quote.setAttribute("role", "link");
    quote.setAttribute("tabindex", "0");
    quote.append(byline(layout.quoted));
    tail.push(quote);
  }
  if (layout.contextFirst) article.append(...context, authorBlock, ...tail);
  else article.append(authorBlock, ...context, ...tail);
  return article;
}

describe("actions properties", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("1eeaf0b the author comes from the outer byline, never a reposter, reply target, mention, or quoted author", () => {
    fc.assert(
      fc.property(
        layoutArb.filter((layout) => layout.hasByline),
        (layout) => {
          expect(extractUsernameFromTweet(buildArticle(layout))).toBe(layout.author);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("40425be with no byline, the author's own permalink wins over any context handle", () => {
    fc.assert(
      fc.property(
        layoutArb.filter((layout) => !layout.hasByline),
        (layout) => {
          expect(extractUsernameFromTweet(buildArticle(layout))).toBe(layout.author);
        },
      ),
      { numRuns: 300 },
    );
  });

  describe("reply batch runner", () => {
    let timers: { uninstall: () => void } | null = null;
    let fetchStub: ReturnType<typeof installFetchStub> | null = null;

    beforeEach(() => {
      setDocumentCookie("ct0=csrf-token");
      setWindowLocation("https://x.com/author/status/123456789");
      timers = installImmediateTimers();
    });

    afterEach(() => {
      fetchStub?.uninstall();
      fetchStub = null;
      timers?.uninstall();
      timers = null;
    });

    test("40425be a batch started while another is running does nothing, so no reply is acted on twice", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.uniqueArray(handleArb, { minLength: 1, maxLength: 4 }),
          fc.array(
            fc.record({
              kind: fc.constantFrom<"block" | "mute">("block", "mute"),
              gap: fc.nat({ max: 3 }),
            }),
            { minLength: 2, maxLength: 4 },
          ),
          async (replies, triggers) => {
            resetTestEnvironment();
            setDocumentCookie("ct0=csrf-token");
            setWindowLocation("https://x.com/author/status/123456789");
            fetchStub?.uninstall();
            fetchStub = installFetchStub(() => ({ ok: true, status: 200 }));
            populateTweetPage(replies);
            const runner = createReplyBatchRunner({ random: () => 0 });

            const runs: Array<Promise<{ busy: boolean; acted: boolean }>> = [];
            let idleStarts = 0;
            for (const trigger of triggers) {
              await settleMicrotasks(trigger.gap);
              const busy = runner.isRunning();
              if (!busy) idleStarts += 1;
              runs.push(
                runner.run(trigger.kind).then((summary) => ({ busy, acted: summary !== null })),
              );
            }
            const results = await Promise.all(runs);

            for (const result of results) expect(result.acted).toBe(!result.busy);
            const bodies = actionCalls(fetchStub.calls).map(requestBodyText);
            expect(bodies).toHaveLength(idleStarts * replies.length);
          },
        ),
        { numRuns: 60 },
      );
    });
  });
});
