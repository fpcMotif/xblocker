// Catalog: XDS-* (X's rebuilt "XDS" web client, served to part of the user base during
// a partial rollout). Every helper that recognizes posts must accept both the legacy
// `article[data-testid="tweet"]` markup (covered by the rest of the suite) and the XDS
// markup built by createXdsPostArticle / populateXdsTweetPage, which mirror a live
// capture.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  countConversationReplies,
  extractDisplayNameFromTweet,
  extractReplyBodyFromTweet,
  extractThreadAuthor,
  extractUsernameFromTweet,
  getConversationReplies,
  hasResearchOrCodeLinks,
  isReplyArticle,
} from "../../entrypoints/content/actions.ts";
import {
  closestPostArticle,
  isPostArticle,
  isXdsPostArticle,
  queryPostArticles,
} from "../../entrypoints/content/x-dom.ts";
import {
  actionCalls,
  createTweetArticle,
  createXdsPostArticle,
  hooks,
  installFetchStub,
  populateXdsTweetPage,
  requestBodyText,
} from "../helpers/content-hooks.ts";
import { installImmediateTimers } from "../helpers/timers.ts";
import { resetTestEnvironment, setDocumentCookie, setWindowLocation } from "../setup.ts";

beforeEach(() => {
  resetTestEnvironment();
});

describe("XDS post recognition", () => {
  test("XDS-01 an XDS post article is a post; a bare article and a non-article are not", () => {
    const post = createXdsPostArticle({ author: "alice" });
    const bare = document.createElement("article");
    const div = document.createElement("div");
    div.innerHTML = '<div data-post-avatar="true"></div>';

    expect(isXdsPostArticle(post)).toBe(true);
    expect(isPostArticle(post)).toBe(true);
    expect(isPostArticle(bare)).toBe(false);
    expect(isXdsPostArticle(div)).toBe(false);
  });

  test("XDS-02 a legacy tweet article is a post but not an XDS post", () => {
    const { tweetArticle } = createTweetArticle("legacy_user");
    expect(isPostArticle(tweetArticle)).toBe(true);
    expect(isXdsPostArticle(tweetArticle)).toBe(false);
  });

  test("XDS-03 queryPostArticles returns outermost posts only, never a quoted post", () => {
    const quoting = createXdsPostArticle({
      author: "outer_author",
      quoted: { author: "quoted_author", statusId: "7" },
    });
    const plain = createXdsPostArticle({ author: "plain_author" });
    document.body.append(quoting, plain, document.createElement("article"));

    expect(queryPostArticles()).toEqual([quoting, plain]);
  });

  test("XDS-04 closestPostArticle resolves a hover inside a quoted post to the quoting post", () => {
    const quoting = createXdsPostArticle({
      author: "outer_author",
      quoted: { author: "quoted_author", statusId: "7", body: "quoted body" },
    });
    document.body.append(quoting);
    const insideQuote = quoting.querySelector("[data-slot] article span");
    if (!insideQuote) throw new Error("expected quoted markup");

    expect(closestPostArticle(insideQuote)).toBe(quoting);
    expect(closestPostArticle(quoting)).toBe(quoting);
  });

  test("XDS-05 closestPostArticle is null outside any article and for a non-post article", () => {
    const bare = document.createElement("article");
    const inner = document.createElement("span");
    bare.append(inner);
    document.body.append(bare);

    expect(closestPostArticle(document.body)).toBeNull();
    expect(closestPostArticle(inner)).toBeNull();
  });
});

describe("XDS author extraction", () => {
  test("XDS-10 resolves the author from the hover-card byline", () => {
    const post = createXdsPostArticle({ author: "real_author", name: "Real Author" });
    expect(extractUsernameFromTweet(post)).toBe("real_author");
    expect(extractDisplayNameFromTweet(post)).toBe("Real Author");
  });

  test("XDS-11 resolves the outer author of a quote, not the quoted account or a body mention", () => {
    const post = createXdsPostArticle({
      author: "outer_author",
      mention: "mentioned_acct",
      quoted: { author: "quoted_author", statusId: "7" },
    });
    expect(extractUsernameFromTweet(post)).toBe("outer_author");
  });

  test("XDS-12 with no outer byline, the own permalink wins over the quoted byline and the reply link", () => {
    const post = createXdsPostArticle({
      author: "real_author",
      byline: false,
      mention: "mentioned_acct",
      quoted: { author: "quoted_author", statusId: "7" },
    });
    expect(extractUsernameFromTweet(post)).toBe("real_author");
    expect(extractDisplayNameFromTweet(post)).toBe("");
  });

  test("XDS-13 the engagement bar's compose link is never taken for an author", () => {
    const post = createXdsPostArticle({ author: "real_author", byline: false });
    post.querySelector('a[href$="/status/100"]')?.remove();
    expect(extractUsernameFromTweet(post)).toBeNull();
  });

  test("XDS-14 the body is the post's own text, never the quoted post's", () => {
    const post = createXdsPostArticle({
      author: "outer_author",
      body: "outer words",
      quoted: { author: "quoted_author", statusId: "7", body: "quoted words" },
    });
    expect(extractReplyBodyFromTweet(post)).toBe("outer words");
  });

  test("XDS-15 a post with no body reads as empty and has no research links", () => {
    const post = createXdsPostArticle({ author: "a" });
    post.querySelector('div[dir="auto"][lang]')?.remove();
    expect(extractReplyBodyFromTweet(post)).toBe("");
    expect(hasResearchOrCodeLinks(post)).toBe(false);
  });

  test("XDS-16 research-link protection reads the XDS body", () => {
    const post = createXdsPostArticle({ author: "a", body: "see github.com/x/y" });
    expect(hasResearchOrCodeLinks(post)).toBe(true);
  });

  test("XDS-17 a legacy body inside a quoted tweet is not the reply's body", () => {
    const article = document.createElement("article");
    article.setAttribute("data-testid", "tweet");
    article.innerHTML =
      '<div role="link" tabindex="0"><div data-testid="tweetText">quoted</div></div>';
    expect(extractReplyBodyFromTweet(article)).toBe("");
  });
});

describe("XDS conversation region", () => {
  test("XDS-20 replies are the posts after the focal post; thread context above it is excluded", () => {
    const page = populateXdsTweetPage({
      focal: "thread_author",
      replies: ["reply_one", "reply_two"],
      context: ["root_author"],
    });

    expect(getConversationReplies()).toEqual(page.replies);
    expect(countConversationReplies()).toBe(2);
    expect(isReplyArticle(page.focal)).toBe(false);
    expect(page.context.map(isReplyArticle)).toEqual([false]);
    expect(page.replies.map(isReplyArticle)).toEqual([true, true]);
  });

  test("XDS-21 a post outside the focal post's section is not a reply", () => {
    const page = populateXdsTweetPage({ focal: "thread_author", replies: ["reply_one"] });
    const elsewhere = createXdsPostArticle({ author: "recommended" });
    document.body.append(elsewhere);

    expect(getConversationReplies()).toEqual(page.replies);
    expect(isReplyArticle(elsewhere)).toBe(false);
  });

  test("XDS-22 once virtualization drops the focal post, every remaining post is a reply", () => {
    const page = populateXdsTweetPage({ focal: "thread_author", replies: ["r1", "r2"] });
    page.focal.closest("li")?.remove();

    expect(getConversationReplies()).toEqual(page.replies);
  });

  test("XDS-23 a focal post outside any section still bounds the replies", () => {
    setWindowLocation("https://x.com/thread_author/status/42");
    const focal = createXdsPostArticle({ author: "thread_author", statusId: "42" });
    const reply = createXdsPostArticle({ author: "reply_one", statusId: "43" });
    document.body.append(focal, reply);

    expect(getConversationReplies()).toEqual([reply]);
  });

  test("XDS-24 the thread author is the focal post's author", () => {
    populateXdsTweetPage({
      focal: "thread_author",
      replies: ["reply_one"],
      context: ["root_author"],
    });
    expect(extractThreadAuthor()).toBe("thread_author");
  });

  test("XDS-25 without the focal post in the DOM, the thread author comes from the URL", () => {
    const page = populateXdsTweetPage({ focal: "thread_author", replies: ["reply_one"] });
    page.focal.closest("li")?.remove();
    expect(extractThreadAuthor()).toBe("thread_author");
  });

  test("XDS-26 off a status URL there is no focal post, so every XDS post counts", () => {
    setWindowLocation("https://x.com/home");
    const posts = [createXdsPostArticle({ author: "a" }), createXdsPostArticle({ author: "b" })];
    document.body.append(...posts);

    expect(getConversationReplies()).toEqual(posts);
    expect(extractThreadAuthor(document, "https://x.com/home")).toBeNull();
  });
});

describe("XDS bulk actions", () => {
  let timers: { uninstall: () => void } | null = null;

  beforeEach(() => {
    setDocumentCookie("ct0=csrf-token");
    timers = installImmediateTimers();
  });

  afterEach(() => {
    timers?.uninstall();
    timers = null;
  });

  test("XDS-30 Block all acts on reply authors only, never the focal or context authors", async () => {
    const page = populateXdsTweetPage({
      focal: "thread_author",
      replies: ["reply_one", "reply_two"],
      context: ["root_author"],
    });
    const stub = installFetchStub(() => ({ ok: true, status: 200 }));

    const summary = await hooks.blockReplies();
    stub.uninstall();

    expect(summary).toEqual({ confirmed: 2, skipped: 0, unconfirmed: 0 });
    expect(actionCalls(stub.calls).map(requestBodyText)).toEqual([
      "screen_name=reply_one&skip_status=true&include_entities=false",
      "screen_name=reply_two&skip_status=true&include_entities=false",
    ]);
    expect(page.replies.every((reply) => reply.dataset.xbBlocked === "true")).toBe(true);
  });
});
