// DOM author-extraction heuristics, plus the Discover-more reply-region boundary. Split
// out of actions.ts — moved verbatim, kept as one module because both concerns read the
// same reply <article> markup: extraction resolves who a reply is from, the boundary
// decides which articles are genuine replies at all.
import { normalizeUsername } from "../../packages/storage/settings";
// Post-article recognition is shared X vocabulary (x-dom.ts); the byline / body / quote /
// socialContext selectors below stay module-private — they are author-extraction region
// policy, not vocabulary other surfaces match against.
import { isPostArticle, isXdsPostArticle, queryPostArticles } from "./x-dom";

// One reply <article> holds several handle-shaped links, so the old "first
// /handle link wins" scan mis-attributes the author: a "<x> reposted"
// social-context link, a "Replying to @x" link, an @mention in the body, and a
// quoted tweet's own author link can all sit before or beside the real author.
// Acting on the wrong handle silently blocks the wrong person (the bulk reply
// rail and the per-reply Cursor Console both act with no confirmation), so the
// author is resolved from the outer byline and, only when that is absent, from
// the article's links with the body text and any quoted tweet excluded.
//
// X serves two clients during its partial rollout, and each has its own markup:
//
// Legacy (confirmed against a live zh-Hant x.com DOM): the author byline is
// `[data-testid="User-Name"]` (its anchors point at `/handle` and
// `/handle/status/...`), the body is `[data-testid="tweetText"]`, a quoted tweet
// is a clickable `div[role="link"][tabindex]`, and author links carry role="link".
//
// XDS (confirmed against a live en x.com DOM, 2026-12): no testids. The byline is
// the hover-card anchor `[data-anchor-to-hovered-child]` (avatar, name and @handle
// links to `/handle`), the body is the `div[dir="auto"][lang]`, a quoted post is a
// nested <article> inside `[data-slot="embedded-tweet-frame"]`, and links carry no
// role. In both, the outer byline precedes a quoted post's nested byline in
// document order, so the first one names the author.
type PostMarkup = {
  byline: string;
  body: string;
  quote: string;
  /** Regions whose links never name the outer author: `body` plus `quote`. */
  nested: string;
  /** `nested` plus the repost social context, excluded only by the no-byline scan. */
  fallbackExcluded: string;
  /** Link candidates for the no-byline scan. */
  fallbackLinks: string;
};

const LEGACY_BODY = '[data-testid="tweetText"]';
const LEGACY_QUOTE = 'div[role="link"][tabindex]';
const LEGACY_NESTED = `${LEGACY_BODY}, ${LEGACY_QUOTE}`;
// The byline always wins when present, so the social-context handle is only a
// hazard in the no-byline fallback scan: exclude it there on top of the nested
// regions so a "<x> reposted" link cannot be mistaken for the author.
const LEGACY_MARKUP: PostMarkup = {
  byline: '[data-testid="User-Name"]',
  body: LEGACY_BODY,
  quote: LEGACY_QUOTE,
  nested: LEGACY_NESTED,
  fallbackExcluded: `${LEGACY_NESTED}, [data-testid="socialContext"]`,
  fallbackLinks: 'a[href^="/"][role="link"]',
};

const XDS_BODY = 'div[dir="auto"][lang]';
const XDS_QUOTE = '[data-slot="embedded-tweet-frame"], article';
const XDS_NESTED = `${XDS_BODY}, ${XDS_QUOTE}`;
// The engagement bar's reply link (/compose/post?in_reply_to=...) is handle-shaped, so
// the no-byline scan must skip it.
const XDS_MARKUP: PostMarkup = {
  byline: "[data-anchor-to-hovered-child]",
  body: XDS_BODY,
  quote: XDS_QUOTE,
  nested: XDS_NESTED,
  fallbackExcluded: `${XDS_NESTED}, [data-engagement-action]`,
  fallbackLinks: 'a[href^="/"]',
};

function markupOf(article: Element): PostMarkup {
  return isXdsPostArticle(article) ? XDS_MARKUP : LEGACY_MARKUP;
}

// True when `element` belongs to a region of `article` matched by `selector`. The
// `article.contains` guard stops a role="link" wrapper *around* the whole article
// (some embed surfaces, and every XDS reply) from excluding a genuine author link,
// and `region !== article` keeps the XDS nested-<article> selector from matching
// the post itself.
function isInsideRegion(element: Element, article: Element, selector: string): boolean {
  const region = element.closest(selector);
  return region !== null && region !== article && article.contains(region);
}

/** The outer author's byline, never a quoted post's nested byline. */
function outerByline(article: Element, markup: PostMarkup): Element | null {
  for (const byline of article.querySelectorAll(markup.byline)) {
    if (!isInsideRegion(byline, article, markup.nested)) {
      return byline;
    }
  }
  return null;
}

/** The post's own body text region, never a quoted post's body. */
function outerBody(article: Element, markup: PostMarkup): Element | null {
  for (const body of article.querySelectorAll(markup.body)) {
    if (!isInsideRegion(body, article, markup.quote)) {
      return body;
    }
  }
  return null;
}

function firstAuthorHandle(links: Iterable<Element>): string | null {
  for (const link of links) {
    const href = link.getAttribute("href") || "";
    const firstPathPart = href.split("?")[0]?.split("/").find(Boolean) || "";
    const username = normalizeUsername(firstPathPart);
    if (username) {
      return username;
    }
  }
  return null;
}

// The author's own timestamp permalink (/handle/status/...). A "Replying to @x"
// reply-target link is a bare /handle profile link X renders in a plain <div>
// we cannot region-exclude, so in the no-byline fallback a permalink is the one
// shape we can trust over a leading context handle.
function isStatusPermalink(link: Element): boolean {
  const path = (link.getAttribute("href") || "").split("?")[0] ?? "";
  return /^\/[^/]+\/status\//.test(path);
}

// Best-effort display-name extraction for the Bot Sentry classifier (auto-block.ts). Unlike
// the byline/body/quote/socialContext selectors above (verified against live x.com DOMs),
// this has NOT been live-verified on the legacy client: X nests the display name in styling
// spans with no dedicated testid, so it is inferred rather than matched on a stable
// attribute. The heuristic: within the byline, the display-name anchor's text is the one
// that does NOT start with "@" (that's the handle anchor) and isn't empty (an avatar-only
// link). A miss degrades safely to "" -- the classifier just runs with less signal, never
// a wrong one.
function displayNameFromByline(byline: Element): string {
  for (const link of byline.querySelectorAll('a[href^="/"]')) {
    const text = (link.textContent ?? "").trim();
    if (text && !text.startsWith("@")) {
      return text;
    }
  }
  return "";
}

/** The author's visible display name, or "" when it cannot be confidently isolated (see
 *  displayNameFromByline's caveat). Never a quoted tweet's nested byline. */
export function extractDisplayNameFromTweet(tweetArticle: Element): string {
  const byline = outerByline(tweetArticle, markupOf(tweetArticle));
  return byline ? displayNameFromByline(byline) : "";
}

/** The reply's own body text, or "" when absent. */
export function extractReplyBodyFromTweet(tweetArticle: Element): string {
  return (outerBody(tweetArticle, markupOf(tweetArticle))?.textContent ?? "").trim();
}

export function extractUsernameFromTweet(tweetArticle: Element): string | null {
  const markup = markupOf(tweetArticle);
  const byline = outerByline(tweetArticle, markup);
  if (byline) {
    const author = firstAuthorHandle(byline.querySelectorAll('a[href^="/"]'));
    if (author) {
      return author;
    }
  }

  // No usable byline (older markup or a locale variant): scan the article's
  // links with the body text, quoted tweet, and repost social-context excluded.
  // A "Replying to @x" link is a plain <div> we cannot region-exclude, so prefer
  // the author's own status permalink and only fall back to the first bare handle
  // (a profile or media link) when no permalink is present.
  const candidates = Array.from(tweetArticle.querySelectorAll(markup.fallbackLinks)).filter(
    (link) => !isInsideRegion(link, tweetArticle, markup.fallbackExcluded),
  );

  return firstAuthorHandle(candidates.filter(isStatusPermalink)) ?? firstAuthorHandle(candidates);
}

const STATUS_PATH_PATTERN = /^\/([A-Za-z0-9_]+)\/status\/(\d+)(?:\/|$)/;

/** The XDS post whose own permalink is the page's status URL (the focal post). The XDS
 *  timeline is virtualized, so the focal post leaves the DOM once the user scrolls far
 *  enough down the replies: "the first article" is not a safe stand-in for it there. */
function findXdsFocalArticle(articles: readonly Element[], url: string): Element | null {
  const statusId = new URL(url).pathname.match(STATUS_PATH_PATTERN)?.[2];
  if (!statusId) {
    return null;
  }
  const permalink = new RegExp(String.raw`^/[A-Za-z0-9_]+/status/${statusId}$`);
  return (
    articles.find(
      (article) =>
        isXdsPostArticle(article) &&
        Array.from(article.querySelectorAll('a[href*="/status/"]')).some(
          (link) =>
            permalink.test(link.getAttribute("href") ?? "") &&
            !isInsideRegion(link, article, XDS_MARKUP.nested),
        ),
    ) ?? null
  );
}

/** Resolve the conversation owner once for bulk/automatic protection checks. The main
 * tweet's byline is authoritative; the status pathname is a fallback for incomplete DOM. */
export function extractThreadAuthor(
  doc: Document = document,
  url: string = window.location.href,
): string | null {
  const articles = queryPostArticles(doc);
  const first = articles[0];
  const mainTweet =
    first && isXdsPostArticle(first) ? findXdsFocalArticle(articles, url) : (first ?? null);
  const byline = mainTweet ? outerByline(mainTweet, markupOf(mainTweet)) : null;
  if (byline) {
    const author = firstAuthorHandle(byline.querySelectorAll('a[href^="/"]'));
    if (author) {
      return author;
    }
  }

  const match = new URL(url).pathname.match(STATUS_PATH_PATTERN);
  return normalizeUsername(match?.[1]);
}

const RESEARCH_OR_CODE_LINK_PATTERN =
  /(?:^|[^A-Za-z0-9-])(?:(?:[A-Za-z0-9-]+\.)*arxiv\.org|(?:[A-Za-z0-9-]+\.)*github\.(?:com|io))\b|\barxiv:\s*\d{4}\.\d{4,5}\b/i;

/** Whether the reply body exposes an arXiv or GitHub destination in text or link metadata. */
export function hasResearchOrCodeLinks(article: Element): boolean {
  const body = outerBody(article, markupOf(article));
  if (!body) {
    return false;
  }
  if (RESEARCH_OR_CODE_LINK_PATTERN.test(body.textContent ?? "")) {
    return true;
  }

  return Array.from(body.querySelectorAll("a")).some((link) =>
    [link.getAttribute("href"), link.textContent, link.getAttribute("title")].some(
      (value) => value !== null && RESEARCH_OR_CODE_LINK_PATTERN.test(value),
    ),
  );
}

// X appends a "Discover more" module of recommended posts beneath the genuine
// replies, reusing the same article markup. Those recommendations are not
// replies to this conversation, so bulk actions and reply-region detection stop
// at that boundary. The heading carries no stable testid, so it is matched by
// text against the locales this extension supports — English and the zh-Hant /
// zh-Hans UI the user actually runs (X renders "探索更多" in both Chinese scripts).
// An English-only match silently failed on a localized UI: the boundary was never
// found, so every recommended post counted as a reply and "Block all replies"
// blocked up to maxReplies strangers who never replied. On an unrecognized locale
// not in this set the boundary is still not found and detection falls back to the
// prior "every later article is a reply" behavior, so a genuine reply is never
// silently skipped (recommendations are over-included rather than a reply dropped).
const DISCOVER_MORE_HEADINGS = new Set<string>(["discover more", "探索更多"]);

function findDiscoverMoreBoundary(): Element | null {
  const headings = Array.from(document.querySelectorAll('h2, [role="heading"]'));
  return (
    headings.find((heading) =>
      DISCOVER_MORE_HEADINGS.has((heading.textContent ?? "").trim().toLowerCase()),
    ) ?? null
  );
}

// True when `node` precedes the Discover-more boundary in document order (or
// when no boundary exists). Degrades to true if compareDocumentPosition is
// unavailable, so a detection failure can never drop a reply from a batch.
function isBeforeDiscoverMore(node: Element, boundary: Element | null): boolean {
  if (!boundary || typeof node.compareDocumentPosition !== "function") {
    return true;
  }
  return (boundary.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
}

/** The genuine reply articles of the conversation (main tweet and Discover-more
 *  recommendations excluded). Exported so per-scan consumers (Cursor Console
 *  injection) compute the set once instead of re-scanning per article. */
export function getConversationReplies(): Element[] {
  const boundary = findDiscoverMoreBoundary();
  return replyCandidates(queryPostArticles()).filter((article) =>
    isBeforeDiscoverMore(article, boundary),
  );
}

// Legacy: every post after the first. XDS: the posts after the focal post, inside the
// focal post's conversation <section> (the thread context above it is not a reply).
// When the virtualized XDS list has dropped the focal post from the DOM, the user has
// scrolled into the replies, so every remaining post is one.
function replyCandidates(articles: Element[]): Element[] {
  const first = articles[0];
  if (!first || !isXdsPostArticle(first)) {
    return articles.slice(1);
  }
  const focal = findXdsFocalArticle(articles, window.location.href);
  if (!focal) {
    return articles;
  }
  const section = focal.closest("section");
  return articles
    .slice(articles.indexOf(focal) + 1)
    .filter((article) => !section || section.contains(article));
}

// The rail badge counts the same genuine replies the batch acts on, so it must
// honor the Discover-more boundary rather than counting every tweet article.
export function countConversationReplies(): number {
  return getConversationReplies().length;
}

export function isReplyArticle(article: Element): boolean {
  if (!isPostArticle(article)) {
    return false;
  }
  return getConversationReplies().includes(article);
}
