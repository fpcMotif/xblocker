// X DOM vocabulary matched across content surfaces: the language-independent testid
// selectors and the localized block/mute menu labels used to classify a native ••• menu
// click. Every surface that used to inline these strings — author extraction, the reply
// rail's hover detection, the injected-console stylesheet, and the quick-block
// auto-confirm watcher — reads them from here so a selector can never drift on one
// surface while the others keep the old spelling. Selectors with a single consumer stay
// module-private in that consumer (e.g. the byline selectors in author.ts); this file
// hosts only the vocabulary shared across surfaces.
//
// X is rolling out a rebuilt web client ("XDS": Base UI + Tailwind) to a subset of
// accounts. Its post <article> carries no data-testid at all, so every helper below
// accepts both shapes: the legacy `article[data-testid="tweet"]` and the XDS article,
// recognized by the post-avatar / engagement-bar markers it always renders. A quoted
// post in XDS is itself an <article> nested inside the outer one; only outermost
// articles are posts of the conversation.
import type { DirectActionType } from "./x-api";

/** A legacy-client tweet/reply <article> (also X's Discover-more recommendation cards). */
export const TWEET_ARTICLE_SELECTOR = 'article[data-testid="tweet"]';
const XDS_POST_MARKER_SELECTOR = "[data-post-avatar], [data-engagement-action]";
/** The confirm button X shares across every confirmation sheet (block/mute/delete/
 *  unfollow/log out/…). Its text is localized, so this testid alone can never classify
 *  a sheet — the block/mute menu labels below carry the intent instead. */
export const CONFIRMATION_SHEET_CONFIRM_SELECTOR = '[data-testid="confirmationSheetConfirm"]';

/** True for an XDS-client post <article> (no testid, but post markup inside). */
export function isXdsPostArticle(element: Element): boolean {
  return (
    element.tagName === "ARTICLE" &&
    !element.hasAttribute("data-testid") &&
    element.querySelector(XDS_POST_MARKER_SELECTOR) !== null
  );
}

/** True for a post <article> in either client. */
export function isPostArticle(element: Element): boolean {
  return element.matches(TWEET_ARTICLE_SELECTOR) || isXdsPostArticle(element);
}

function isNestedArticle(article: Element): boolean {
  return article.parentElement?.closest("article") != null;
}

/** Every outermost post <article> under `root`, in document order. */
export function queryPostArticles(root: ParentNode = document): Element[] {
  return Array.from(root.querySelectorAll("article")).filter(
    (article) => !isNestedArticle(article) && isPostArticle(article),
  );
}

/** The outermost post <article> containing `target`, or null. Hovering a quoted post
 *  resolves to the post that quotes it. */
export function closestPostArticle(target: Element): Element | null {
  let article = target.closest("article");
  if (!article) {
    return null;
  }
  for (let outer = article.parentElement?.closest("article"); outer;) {
    article = outer;
    outer = article.parentElement?.closest("article");
  }
  return isPostArticle(article) ? article : null;
}

// X localizes its menu labels and does not put a stable testid on every menu item (the
// XDS client puts none on any), so detect the Block/Mute item by testid first, then fall
// back to the menu item's accessible text in the locales we support (English + the
// zh-Hant/zh-Hans UIs). Matching is substring + case-insensitive against aria-label and
// text content.
const BLOCK_LABELS = ["block", "封鎖", "封锁", "屏蔽"];
const MUTE_LABELS = ["mute", "靜音", "静音"];
const UNDO_PREFIXES = ["un", "解除", "取消"];

/** Classify a native ••• menu click as a block/mute intent (or neither), by the
 *  locale-stable menu-item testids first, then the localized visible label. */
export function intentFromClick(target: Element): DirectActionType | null {
  if (target.closest('[data-testid="block"]')) {
    return "block";
  }
  if (target.closest('[data-testid="mute"]')) {
    return "mute";
  }
  const item = target.closest('[role="menuitem"]');
  if (!item) {
    return null;
  }
  const label = `${item.getAttribute("aria-label") ?? ""} ${item.textContent ?? ""}`
    .trim()
    .toLowerCase();
  if (UNDO_PREFIXES.some((prefix) => label.startsWith(prefix))) {
    return null;
  }
  if (BLOCK_LABELS.some((term) => label.includes(term))) {
    return "block";
  }
  if (MUTE_LABELS.some((term) => label.includes(term))) {
    return "mute";
  }
  return null;
}
