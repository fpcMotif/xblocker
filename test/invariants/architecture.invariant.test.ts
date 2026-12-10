// Architecture, terminology, Convex backend, storage-layout, and Calm Control copy invariants.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "bun:test";

import { DEFAULT_QUICK_BLOCK_MODE } from "../../entrypoints/content/quick-block.ts";
import {
  CONFIRMATION_SHEET_CONFIRM_SELECTOR,
  intentFromClick,
} from "../../entrypoints/content/x-dom.ts";
import {
  blockedStore,
  OUTBOX_STORAGE_KEY,
  outboxItemKey,
} from "../../packages/storage/blocked-store.ts";
import { CLOUD_BACKUP_KEY } from "../../packages/storage/chrome-storage.ts";
import {
  addToWhitelist,
  getWhitelist,
  pendingWhitelistOutbox,
  WHITELIST_OUTBOX_STORAGE_KEY,
  whitelistOutboxItemKey,
} from "../../packages/storage/whitelist-store.ts";
import { createCloudSyncSession } from "../../packages/sync/cloud-session.ts";
import { SYNCED_COLLECTIONS, WHITELIST_SYNC_META_KEY } from "../../packages/sync/sync-engine.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const tsTranspiler = new Bun.Transpiler({ loader: "ts" });

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function collectFiles(
  relDir: string,
  predicate: (relPosixPath: string, name: string) => boolean,
): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const rel = toPosix(path.relative(REPO_ROOT, fullPath));
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "_generated") continue;
        walk(fullPath);
      } else if (predicate(rel, entry.name)) {
        out.push(rel);
      }
    }
  };
  walk(path.join(REPO_ROOT, relDir));
  return out.toSorted();
}

function stripTsComments(source: string): string {
  return tsTranspiler.transformSync(source);
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "do",
  "in",
  "of",
  "instanceof",
  "new",
]);

/**
 * Extracts string literals and static template literal chunks from comment-free JS
 * (produced by Bun.Transpiler), tracking template `${...}` expression nesting and
 * regex literals so operators like `!flag` or `/(?<!x)/` are never treated as text.
 */
function extractStringAndTemplateLiterals(jsCode: string): string[] {
  const literals: string[] = [];
  const templateBraceStack: number[] = [];
  let braceDepth = 0;
  let lastWord = "";
  let lastSignificantChar = "";
  let i = 0;

  const canStartRegex = (): boolean => {
    if (lastWord !== "") return REGEX_PRECEDING_KEYWORDS.has(lastWord);
    return lastSignificantChar === "" || "([{,;:=?!&|^~+-*%<>/".includes(lastSignificantChar);
  };

  const readTemplateChunk = (start: number): number => {
    let chunk = "";
    let idx = start;
    while (idx < jsCode.length) {
      const ch = jsCode[idx];
      if (ch === "\\") {
        chunk += ch;
        const next = jsCode[idx + 1];
        if (next !== undefined) chunk += next;
        idx += 2;
        continue;
      }
      if (ch === "`") {
        if (chunk.length > 0) literals.push(chunk);
        lastSignificantChar = "`";
        lastWord = "";
        return idx + 1;
      }
      if (ch === "$" && jsCode[idx + 1] === "{") {
        if (chunk.length > 0) literals.push(chunk);
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        lastSignificantChar = "{";
        lastWord = "";
        return idx + 2;
      }
      chunk += ch ?? "";
      idx += 1;
    }
    if (chunk.length > 0) literals.push(chunk);
    return idx;
  };

  while (i < jsCode.length) {
    const ch = jsCode[i];
    if (ch === undefined) break;

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      let val = "";
      i += 1;
      while (i < jsCode.length) {
        const cur = jsCode[i];
        if (cur === "\\") {
          val += cur;
          const next = jsCode[i + 1];
          if (next !== undefined) val += next;
          i += 2;
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        val += cur ?? "";
        i += 1;
      }
      literals.push(val);
      lastSignificantChar = quote;
      lastWord = "";
      continue;
    }

    if (ch === "`") {
      i = readTemplateChunk(i + 1);
      continue;
    }

    if (ch === "/" && canStartRegex()) {
      i += 1;
      let inClass = false;
      while (i < jsCode.length) {
        const cur = jsCode[i];
        if (cur === "\\") {
          i += 2;
          continue;
        }
        if (cur === "[") {
          inClass = true;
        } else if (cur === "]" && inClass) {
          inClass = false;
        } else if (cur === "/" && !inClass) {
          i += 1;
          while (i < jsCode.length && /[a-z]/i.test(jsCode[i] ?? "")) i += 1;
          break;
        }
        i += 1;
      }
      lastSignificantChar = "/";
      lastWord = "";
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
      lastSignificantChar = "{";
      lastWord = "";
      i += 1;
      continue;
    }

    if (ch === "}") {
      const resumeDepth = templateBraceStack[templateBraceStack.length - 1];
      if (resumeDepth !== undefined && braceDepth - 1 === resumeDepth) {
        templateBraceStack.pop();
        braceDepth -= 1;
        i = readTemplateChunk(i + 1);
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      lastSignificantChar = "}";
      lastWord = "";
      i += 1;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < jsCode.length && /[A-Za-z0-9_$]/.test(jsCode[end] ?? "")) end += 1;
      lastWord = jsCode.slice(i, end);
      lastSignificantChar = "";
      i = end;
      continue;
    }

    lastSignificantChar = ch;
    lastWord = "";
    i += 1;
  }

  return literals;
}

describe("Glossary Terminology Guard", () => {
  test("all source files under entrypoints/, packages/, and convex/ use 'whitelist' and never 'allowlist' or 'safe list'", () => {
    const sourceFiles = [
      ...collectFiles("entrypoints", (_rel, name) => name.endsWith(".ts")),
      ...collectFiles("packages", (rel, name) => name.endsWith(".ts") && !rel.includes("/tests/")),
      ...collectFiles("convex", (_rel, name) => name.endsWith(".ts")),
    ];

    expect(sourceFiles.length).toBeGreaterThan(20);

    for (const relPath of sourceFiles) {
      const text = readRepoFile(relPath);
      expect(text, `${relPath} must not use "allowlist"`).not.toMatch(/\ballowlist\b/i);
      expect(text, `${relPath} must not use "safe list" / "safelist"`).not.toMatch(
        /\bsafe[\s-]?list\b/i,
      );
    }
  });
});

describe("Convex backend invariants", () => {
  test("no-auth and single-owner invariant in auth.config.ts, blocked.ts, and whitelist.ts", () => {
    const authConfig = stripTsComments(readRepoFile("convex/auth.config.ts"));
    const blocked = stripTsComments(readRepoFile("convex/blocked.ts"));
    const whitelist = stripTsComments(readRepoFile("convex/whitelist.ts"));

    expect(authConfig).toMatch(/providers\s*:\s*\[\s*\]/);
    expect(authConfig).not.toMatch(/\bctx\.auth\b/);

    const convexChecks: Array<[string, string]> = [
      ["convex/blocked.ts", blocked],
      ["convex/whitelist.ts", whitelist],
    ];
    for (const [name, code] of convexChecks) {
      expect(code, `${name} must never call ctx.auth`).not.toMatch(/\bctx\.auth\b/);
      expect(code, `${name} must scope rows to OWNER = "local"`).toMatch(
        /\bOWNER\s*=\s*["']local["']/,
      );
      expect(code, `${name} must use .first() instead of .unique()`).not.toContain(".unique(");
    }
  });

  test("shared algebra imports and whitelist soft-delete invariant", () => {
    const blockedRaw = readRepoFile("convex/blocked.ts");
    const whitelistRaw = readRepoFile("convex/whitelist.ts");

    const blockedImports = tsTranspiler.scanImports(blockedRaw);
    expect(blockedImports.some((imp) => imp.path === "../packages/storage/blocked-merge")).toBe(
      true,
    );

    const blockedCode = stripTsComments(blockedRaw);
    const blockedMergeImport =
      /import\s*\{([^}]+)\}\s*from\s*["']\.\.\/packages\/storage\/blocked-merge["']/.exec(
        blockedCode,
      );
    expect(blockedMergeImport).not.toBeNull();
    expect(blockedMergeImport?.[1]).toMatch(/\bapplyAccountRollup\b/);
    expect(blockedMergeImport?.[1]).toMatch(/\bsumAccountRollups\b/);

    const whitelistImports = tsTranspiler.scanImports(whitelistRaw);
    expect(whitelistImports.some((imp) => imp.path === "../packages/storage/whitelist-merge")).toBe(
      true,
    );

    const whitelistCode = stripTsComments(whitelistRaw);
    const whitelistMergeImport =
      /import\s*\{([^}]+)\}\s*from\s*["']\.\.\/packages\/storage\/whitelist-merge["']/.exec(
        whitelistCode,
      );
    expect(whitelistMergeImport).not.toBeNull();
    expect(whitelistMergeImport?.[1]).toMatch(/\bapplyWhitelistUpsert\b/);

    expect(whitelistCode).not.toContain("ctx.db.delete(");
  });
});

describe("Flat deep-module package layout", () => {
  test("every package under packages/ has >= 1 root .ts entrypoint, no nested package.json, and all tests under tests/", () => {
    const packagesRoot = path.join(REPO_ROOT, "packages");
    const packageDirs = readdirSync(packagesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted();

    expect(packageDirs.length).toBeGreaterThanOrEqual(3);

    for (const pkg of packageDirs) {
      const pkgDir = path.join(packagesRoot, pkg);
      expect(existsSync(path.join(pkgDir, "package.json"))).toBe(false);

      const rootEntries = readdirSync(pkgDir, { withFileTypes: true });
      const rootTsEntrypoints = rootEntries.filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts") &&
          !entry.name.endsWith(".d.ts"),
      );
      expect(
        rootTsEntrypoints.length,
        `packages/${pkg} must have at least one root .ts entrypoint`,
      ).toBeGreaterThanOrEqual(1);

      const nestedPkgJsons = collectFiles(
        `packages/${pkg}`,
        (_rel, name) => name === "package.json",
      );
      expect(nestedPkgJsons, `packages/${pkg} must have no nested package.json`).toEqual([]);

      const pkgTests = collectFiles(`packages/${pkg}`, (_rel, name) =>
        /\.test\.[cm]?[jt]sx?$/.test(name),
      );
      for (const testPath of pkgTests) {
        const withinPkg = testPath.slice(`packages/${pkg}/`.length);
        expect(
          withinPkg.startsWith("tests/"),
          `test file ${testPath} must live inside packages/${pkg}/tests/`,
        ).toBe(true);
      }
    }
  });
});

describe("Storage, sync, and quick-block runtime invariants", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("SYNCED_COLLECTIONS registers blocked and whitelist, and wipeCloud is blocklist-only", async () => {
    const collectionMeta = SYNCED_COLLECTIONS.map((c) => ({ name: c.name, metaKey: c.metaKey }));
    expect(collectionMeta).toContainEqual({ name: "blocked", metaKey: "cloudSyncMeta" });
    expect(collectionMeta).toContainEqual({ name: "whitelist", metaKey: "whitelistSyncMeta" });

    storageFake.data[CLOUD_BACKUP_KEY] = true;
    storageFake.data[WHITELIST_SYNC_META_KEY] = { lastSyncAt: 1000 };

    await blockedStore.record({
      handle: "spammer",
      xUserId: "42",
      kind: "block",
      source: "reply-bar",
    });
    expect(await addToWhitelist("trusted")).toBe("added");

    expect((await blockedStore.pending()).length).toBe(1);
    const whitelistOutboxBefore = await pendingWhitelistOutbox();
    expect(whitelistOutboxBefore).toHaveLength(1);

    let clearCalls = 0;
    const session = createCloudSyncSession({
      clearCloud: async () => {
        clearCalls += 1;
      },
    });
    const result = await session.wipeCloud();

    expect(clearCalls).toBe(1);
    expect(result.pendingCount).toBe(0);
    expect(await blockedStore.pending()).toEqual([]);
    expect(storageFake.data[CLOUD_BACKUP_KEY]).toBe(false);
    expect(await getWhitelist()).toEqual(["trusted"]);
    expect(await pendingWhitelistOutbox()).toEqual(whitelistOutboxBefore);
    expect(storageFake.data[WHITELIST_SYNC_META_KEY]).toEqual({ lastSyncAt: 1000 });
  });

  test("Quick-block defaults to auto-confirm and delegates selectors + locale-independent intent to x-dom.ts", () => {
    expect(DEFAULT_QUICK_BLOCK_MODE).toBe("auto-confirm");
    expect(CONFIRMATION_SHEET_CONFIRM_SELECTOR).toBe('[data-testid="confirmationSheetConfirm"]');

    const quickBlockRaw = readRepoFile("entrypoints/content/quick-block.ts");
    const imports = tsTranspiler.scanImports(quickBlockRaw);
    expect(imports.some((imp) => imp.path === "./x-dom")).toBe(true);

    const code = stripTsComments(quickBlockRaw);
    expect(code).toMatch(/\bCONFIRMATION_SHEET_CONFIRM_SELECTOR\b/);
    expect(code).toMatch(/\bintentFromClick\b/);
    expect(code).not.toContain("confirmationSheetConfirm");

    const blockTestid = document.createElement("div");
    blockTestid.dataset.testid = "block";
    expect(intentFromClick(blockTestid)).toBe("block");

    const muteTestid = document.createElement("div");
    muteTestid.dataset.testid = "mute";
    expect(intentFromClick(muteTestid)).toBe("mute");

    const makeMenuItem = (label: string): HTMLElement => {
      const el = document.createElement("div");
      el.setAttribute("role", "menuitem");
      el.textContent = label;
      return el;
    };
    expect(intentFromClick(makeMenuItem("封鎖 @spam"))).toBe("block");
    expect(intentFromClick(makeMenuItem("靜音 @spam"))).toBe("mute");
    expect(intentFromClick(makeMenuItem("解除封鎖 @spam"))).toBeNull();
  });

  test("per-item outbox writes blockedOutbox:<id> and whitelistOutbox:<id> without creating legacy array keys", async () => {
    const account = await blockedStore.record({
      handle: "spammer",
      xUserId: "77",
      kind: "block",
      source: "popup",
    });
    const actionId = account.actions[account.actions.length - 1]?.actionId;
    expect(actionId).toBeDefined();
    if (actionId !== undefined) {
      expect(storageFake.data[OUTBOX_STORAGE_KEY]).toBeUndefined();
      expect(storageFake.data[outboxItemKey(actionId)]).toBeDefined();
      const blockedOutboxKeys = Object.keys(storageFake.data).filter((k) =>
        k.startsWith("blockedOutbox:"),
      );
      expect(blockedOutboxKeys).toEqual([outboxItemKey(actionId)]);
    }

    expect(await addToWhitelist("trusted")).toBe("added");
    const wlPending = await pendingWhitelistOutbox();
    expect(wlPending).toHaveLength(1);
    const wlActionId = wlPending[0]?.actionId;
    expect(wlActionId).toBeDefined();
    if (wlActionId !== undefined) {
      expect(storageFake.data[WHITELIST_OUTBOX_STORAGE_KEY]).toBeUndefined();
      expect(storageFake.data[whitelistOutboxItemKey(wlActionId)]).toBeDefined();
      const wlOutboxKeys = Object.keys(storageFake.data).filter((k) =>
        k.startsWith("whitelistOutbox:"),
      );
      expect(wlOutboxKeys).toEqual([whitelistOutboxItemKey(wlActionId)]);
    }
  });
});

describe("Calm Control copy discipline", () => {
  test("UI source strings and HTML under entrypoints/ contain zero exclamation marks", () => {
    const tsFiles = collectFiles("entrypoints", (_rel, name) => name.endsWith(".ts"));
    const htmlFiles = collectFiles("entrypoints", (_rel, name) => name.endsWith(".html"));

    expect(tsFiles.length).toBeGreaterThan(10);

    for (const relPath of tsFiles) {
      const js = stripTsComments(readRepoFile(relPath));
      for (const literal of extractStringAndTemplateLiterals(js)) {
        const withoutCssImportant = literal.replace(/!important\b/g, "");
        expect(
          withoutCssImportant,
          `${relPath} contains '!' in string/template literal: ${JSON.stringify(literal)}`,
        ).not.toContain("!");
      }
    }

    for (const relPath of htmlFiles) {
      const strippedHtml = readRepoFile(relPath)
        .replace(/<!doctype[^>]*>/gi, "")
        .replace(/<!--[\s\S]*?-->/g, "");
      expect(strippedHtml, `${relPath} contains '!' in HTML content`).not.toContain("!");
    }
  });

  test("UI strings under entrypoints/ use exact 'Confirm?' labels and consistent negation style per file", () => {
    const tsFiles = collectFiles("entrypoints", (_rel, name) => name.endsWith(".ts"));
    const contractionPairs: Array<[RegExp, RegExp, string]> = [
      [/\bcouldn['’]t\b/i, /\bcould not\b/i, "couldn't vs could not"],
      [/\bcan['’]t\b/i, /\bcannot\b/i, "can't vs cannot"],
      [/\bwon['’]t\b/i, /\bwill not\b/i, "won't vs will not"],
      [/\bdidn['’]t\b/i, /\bdid not\b/i, "didn't vs did not"],
    ];

    for (const relPath of tsFiles) {
      const js = stripTsComments(readRepoFile(relPath));
      const literals = extractStringAndTemplateLiterals(js);
      for (const literal of literals) {
        expect(
          literal,
          `${relPath} must use concise 'Confirm?' rather than multi-word confirmation label: ${JSON.stringify(literal)}`,
        ).not.toMatch(/^Confirm\s+[A-Za-z]+\?$/);
      }

      const combinedUiText = literals.join("\n");
      for (const [contractedRe, expandedRe, pairLabel] of contractionPairs) {
        const hasContracted = contractedRe.test(combinedUiText);
        const hasExpanded = expandedRe.test(combinedUiText);
        expect(
          hasContracted && hasExpanded,
          `${relPath} mixes contracted and uncontracted phrasing (${pairLabel})`,
        ).toBe(false);
      }
    }
  });
});

describe("Production bundle and test hygiene invariants", () => {
  test("production source files contain no un-gated test reset globals, *ForTest exports, or style-anchor hacks", () => {
    const prodFiles = [
      ...collectFiles("entrypoints", (_rel, name) => name.endsWith(".ts")),
      ...collectFiles("packages", (rel, name) => name.endsWith(".ts") && !rel.includes("/tests/")),
      ...collectFiles("convex", (_rel, name) => name.endsWith(".ts")),
    ];

    for (const relPath of prodFiles) {
      const raw = readRepoFile(relPath);
      const js = stripTsComments(raw);
      expect(
        raw,
        `${relPath} must not introduce ForTest/TestReset helpers or __xbTestReset globals`,
      ).not.toMatch(
        /\b(?:\w+ForTest\w*|__xb\w*TestReset\w*|__xblockerReset\w*|__xbRegisterTestReset\w*)\b/,
      );

      if (relPath !== "entrypoints/content/index.ts") {
        expect(
          js,
          `${relPath} must not reference __xblockerTestHooks outside content/index.ts`,
        ).not.toContain("__xblockerTestHooks");
      }
      if (relPath !== "entrypoints/content/styles.ts") {
        expect(
          js,
          `${relPath} must not couple state lifecycle to xblocker-styles DOM element`,
        ).not.toContain("xblocker-styles");
      }
    }
  });

  test("test IDs (e.g. OBL-22, BS-33, RS-22) are unique within every test file", () => {
    const testFiles = [
      ...collectFiles("test", (_rel, name) => name.endsWith(".test.ts")),
      ...collectFiles(
        "packages",
        (rel, name) => rel.includes("/tests/") && name.endsWith(".test.ts"),
      ),
    ];

    expect(testFiles.length).toBeGreaterThan(20);
    for (const relPath of testFiles) {
      const src = readRepoFile(relPath);
      const seen = new Map<string, number>();
      for (const match of src.matchAll(/\b(?:test|it)\s*\(\s*["'`]([A-Z]{2,5}-\d+[a-z]?)\b/g)) {
        const id = match[1];
        if (!id) continue;
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
      const duplicates = Array.from(seen.entries())
        .filter(([, count]) => count > 1)
        .map(([id, count]) => `${id} (${count}x)`);
      expect(duplicates, `${relPath} has duplicate test IDs: ${duplicates.join(", ")}`).toEqual([]);
    }
  });
});
