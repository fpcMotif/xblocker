// Catalog: DT-* (design-tokens canonical source + styles.ts interpolation).
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "bun:test";

import { ensureStyles } from "../entrypoints/content/styles.ts";
import {
  XB_DARK_TOKENS,
  XB_FONT_STACK,
  XB_LIGHT_TOKENS,
  XB_TONE_TOKENS,
} from "../entrypoints/lib/design-tokens.ts";
import { ensureOptionsStyles } from "../entrypoints/options/styles.ts";
import { renderPopup } from "../entrypoints/popup/main.ts";
import { resetTestEnvironment } from "./setup.ts";

/** Every `--xb-*` custom property name declared in a token block, in declaration order. */
function tokenNames(block: string): string[] {
  return Array.from(block.matchAll(/--xb-[a-z-]+(?=:)/g), (match) => match[0]);
}

describe("XB_DARK_TOKENS / XB_LIGHT_TOKENS", () => {
  test("DT-01 declare the same set of --xb-* custom properties", () => {
    const darkNames = tokenNames(XB_DARK_TOKENS);
    const lightNames = tokenNames(XB_LIGHT_TOKENS);

    expect(darkNames.length).toBeGreaterThan(0);
    expect(new Set(darkNames)).toEqual(new Set(lightNames));
  });
});

describe("XB_TONE_TOKENS", () => {
  test("DT-02 declares the primary/danger/success/warning tones as OKLCH colors", () => {
    expect(XB_TONE_TOKENS).toContain("oklch(");
    expect(XB_TONE_TOKENS).toContain("--xb-primary");
    expect(XB_TONE_TOKENS).toContain("--xb-danger");
    expect(XB_TONE_TOKENS).toContain("--xb-success");
    expect(XB_TONE_TOKENS).toContain("--xb-warning");
  });
});

describe("XB_FONT_STACK", () => {
  test("DT-03 leads with Inter", () => {
    expect(XB_FONT_STACK.startsWith('"Inter"')).toBe(true);
  });
});

describe("content/styles.ts's injected sheet", () => {
  test("DT-04 still contains the tokens after interpolating design-tokens.ts's exports", async () => {
    const { ensureStyles: loadContentStyles } = await import("../entrypoints/content/styles.ts");
    loadContentStyles();

    const style = document.getElementById("xblocker-styles");
    expect(style?.textContent).toContain("oklch(");
    expect(style?.textContent).toContain(".xb-root");
    expect(style?.textContent).toContain("--xb-primary");
    expect(style?.textContent).toContain(XB_FONT_STACK);
  });
});

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const tsTranspiler = new Bun.Transpiler({ loader: "ts" });

function listOptionsStylexFiles(): string[] {
  return readdirSync(path.join(REPO_ROOT, "entrypoints/options"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".stylex.ts"))
    .map((entry) => `entrypoints/options/${entry.name}`)
    .toSorted();
}

const STYLEX_FILES = [...listOptionsStylexFiles(), "entrypoints/popup/popup.stylex.ts"];

const UI_STYLE_FILES = [
  "entrypoints/lib/design-tokens.ts",
  "entrypoints/lib/tokens.stylex.ts",
  "entrypoints/content/styles.ts",
  "entrypoints/options/styles.ts",
  ...STYLEX_FILES,
  "entrypoints/popup/main.ts",
];

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function listTsFiles(relDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.name.endsWith(".ts")) {
        out.push(path.relative(REPO_ROOT, fullPath).split(path.sep).join("/"));
      }
    }
  };
  walk(path.join(REPO_ROOT, relDir));
  return out.toSorted();
}

function stripTsComments(source: string): string {
  return tsTranspiler.transformSync(source);
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function parseCssCustomPropertyMap(block: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of block.matchAll(/(--xb-[a-z-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) {
      if (result.has(name)) {
        throw new Error(`Duplicate custom property ${name} in design-tokens.ts`);
      }
      result.set(name, value.trim());
    }
  }
  return result;
}

type StylexVarValue =
  { kind: "static"; value: string } | { kind: "themed"; light: string; dark: string };

function readQuotedString(source: string, start: number): { value: string; nextIndex: number } {
  const quote = source[start];
  if (quote !== '"' && quote !== "'") {
    throw new Error(`Expected quote at offset ${start}`);
  }
  let out = "";
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      const escaped = source[i + 1];
      if (escaped !== undefined) {
        out += escaped;
        i += 2;
        continue;
      }
    }
    if (ch === quote) {
      return { value: out, nextIndex: i + 1 };
    }
    out += ch ?? "";
    i += 1;
  }
  throw new Error(`Unterminated string literal starting at ${start}`);
}

function skipWhitespaceAndPunctuation(source: string, index: number): number {
  let i = index;
  while (i < source.length) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",") {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function readIdentifier(source: string, start: number): { ident: string; nextIndex: number } {
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch !== undefined && /[A-Za-z0-9_$]/.test(ch)) {
      i += 1;
      continue;
    }
    break;
  }
  return { ident: source.slice(start, i), nextIndex: i };
}

function parseStylexDefineVars(source: string): Map<string, StylexVarValue> {
  const stripped = stripTsComments(source);
  const constants = new Map<string, string>();
  for (const match of stripped.matchAll(/\bconst\s+([A-Za-z0-9_$]+)\s*=\s*(["'])(.*?)\2\s*;/g)) {
    const name = match[1];
    const value = match[3];
    if (name !== undefined && value !== undefined) {
      constants.set(name, value);
    }
  }

  const marker = "stylex.defineVars(";
  const callIdx = stripped.indexOf(marker);
  if (callIdx === -1) {
    throw new Error("Could not find stylex.defineVars( in tokens.stylex.ts");
  }
  let i = skipWhitespaceAndPunctuation(stripped, callIdx + marker.length);
  if (stripped[i] !== "{") {
    throw new Error("Expected '{' in stylex.defineVars call");
  }
  i += 1;

  const vars = new Map<string, StylexVarValue>();
  while (i < stripped.length) {
    i = skipWhitespaceAndPunctuation(stripped, i);
    if (stripped[i] === "}") break;

    const keyParsed = readQuotedString(stripped, i);
    const tokenName = keyParsed.value;
    if (vars.has(tokenName)) {
      throw new Error(`Duplicate token ${tokenName} in tokens.stylex.ts`);
    }
    i = skipWhitespaceAndPunctuation(stripped, keyParsed.nextIndex);
    if (stripped[i] !== ":") {
      throw new Error(`Expected ':' after ${tokenName}`);
    }
    i = skipWhitespaceAndPunctuation(stripped, i + 1);

    const nextChar = stripped[i];
    if (nextChar === '"' || nextChar === "'") {
      const valParsed = readQuotedString(stripped, i);
      vars.set(tokenName, { kind: "static", value: valParsed.value });
      i = valParsed.nextIndex;
    } else if (nextChar === "{") {
      i += 1;
      let light: string | undefined;
      let dark: string | undefined;
      while (i < stripped.length) {
        i = skipWhitespaceAndPunctuation(stripped, i);
        if (stripped[i] === "}") {
          i += 1;
          break;
        }
        let propKey: string;
        const propChar = stripped[i];
        if (propChar === "[") {
          i = skipWhitespaceAndPunctuation(stripped, i + 1);
          if (stripped[i] === '"' || stripped[i] === "'") {
            const k = readQuotedString(stripped, i);
            propKey = k.value;
            i = k.nextIndex;
          } else {
            const k = readIdentifier(stripped, i);
            propKey = constants.get(k.ident) ?? k.ident;
            i = k.nextIndex;
          }
          i = skipWhitespaceAndPunctuation(stripped, i);
          if (stripped[i] !== "]") {
            throw new Error(`Expected ']' in computed key for ${tokenName}`);
          }
          i += 1;
        } else if (propChar === '"' || propChar === "'") {
          const k = readQuotedString(stripped, i);
          propKey = k.value;
          i = k.nextIndex;
        } else {
          const k = readIdentifier(stripped, i);
          propKey = k.ident;
          i = k.nextIndex;
        }
        i = skipWhitespaceAndPunctuation(stripped, i);
        if (stripped[i] !== ":") {
          throw new Error(`Expected ':' in themed object for ${tokenName}`);
        }
        i = skipWhitespaceAndPunctuation(stripped, i + 1);
        const valParsed = readQuotedString(stripped, i);
        i = valParsed.nextIndex;
        if (propKey === "default") {
          light = valParsed.value;
        } else if (propKey === "@media (prefers-color-scheme: dark)") {
          dark = valParsed.value;
        }
      }
      if (light === undefined || dark === undefined) {
        throw new Error(`Missing light/dark branch for ${tokenName}`);
      }
      vars.set(tokenName, { kind: "themed", light, dark });
    } else {
      throw new Error(`Unexpected token value for ${tokenName}`);
    }
  }
  return vars;
}

function normalizeFontStack(stack: string): string {
  return stack.replaceAll('"', "").replaceAll("'", "").replace(/\s+/g, " ").trim();
}

function extractDurationMsList(value: string): number[] {
  const out: number[] = [];
  for (const match of value.matchAll(/(\d+(?:\.\d+)?|\.\d+)\s*(ms|s)\b/gi)) {
    const numStr = match[1];
    const unit = match[2]?.toLowerCase();
    if (numStr === undefined || unit === undefined) continue;
    const num = Number(numStr);
    out.push(unit === "s" ? num * 1000 : num);
  }
  return out;
}

async function renderPopupStyles(): Promise<string> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  await renderPopup(root, {
    probeConfigured: async () => false,
    loadAdapter: async () => {
      throw new Error("test must not load cloud adapter");
    },
  });
  return document.getElementById("xblocker-popup-styles")?.textContent ?? "";
}

function getInjectedContentCss(): string {
  ensureStyles();
  return document.getElementById("xblocker-styles")?.textContent ?? "";
}

function getInjectedOptionsCss(): string {
  ensureOptionsStyles();
  return document.getElementById("xblocker-options-styles")?.textContent ?? "";
}

function extractStylexRuleBlock(source: string, key: string): string {
  const stripped = stripTsComments(source);
  const match = new RegExp(`\\b${key}\\s*:\\s*\\{`).exec(stripped);
  if (!match || match.index === undefined) {
    throw new Error(`Rule block "${key}" not found`);
  }
  const openIndex = match.index + match[0].length - 1;
  let depth = 0;
  let i = openIndex;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === '"' || ch === "'") {
      const parsed = readQuotedString(stripped, i);
      i = parsed.nextIndex;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return stripped.slice(openIndex, i + 1);
      }
    }
    i += 1;
  }
  throw new Error(`Unterminated rule block "${key}"`);
}

describe("Calm Control design token & style invariants", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("DT-05 design-tokens.ts and tokens.stylex.ts maintain single-source-of-truth parity for every --xb-* token", () => {
    const toneTokens = parseCssCustomPropertyMap(XB_TONE_TOKENS);
    const lightTokens = parseCssCustomPropertyMap(XB_LIGHT_TOKENS);
    const darkTokens = parseCssCustomPropertyMap(XB_DARK_TOKENS);
    const stylexVars = parseStylexDefineVars(readRepoFile("entrypoints/lib/tokens.stylex.ts"));

    const expectedNames = new Set<string>([
      "--xb-font-stack",
      ...toneTokens.keys(),
      ...lightTokens.keys(),
    ]);
    expect(new Set(stylexVars.keys())).toEqual(expectedNames);
    expect(new Set(darkTokens.keys())).toEqual(new Set(lightTokens.keys()));

    const fontVar = stylexVars.get("--xb-font-stack");
    expect(fontVar?.kind).toBe("static");
    if (fontVar?.kind === "static") {
      expect(normalizeFontStack(fontVar.value)).toBe(normalizeFontStack(XB_FONT_STACK));
    }

    for (const [name, value] of toneTokens) {
      const entry = stylexVars.get(name);
      expect(entry).toEqual({ kind: "static", value });
    }

    for (const [name, lightValue] of lightTokens) {
      const darkValue = darkTokens.get(name);
      expect(darkValue).toBeDefined();
      if (darkValue !== undefined) {
        const entry = stylexVars.get(name);
        expect(entry).toEqual({ kind: "themed", light: lightValue, dark: darkValue });
      }
    }
  });

  test("DT-06 all UI style sources and stylesheets use OKLCH-only colors (zero hex or rgb/rgba outside comments)", async () => {
    const hexColorPattern = /#[0-9a-fA-F]{3,8}\b/;
    const rgbColorPattern = /\brgba?\s*\(/i;

    for (const relPath of UI_STYLE_FILES) {
      const codeOnly = stripTsComments(readRepoFile(relPath));
      expect(codeOnly, `${relPath} must not contain hex color literals`).not.toMatch(
        hexColorPattern,
      );
      expect(codeOnly, `${relPath} must not contain rgb()/rgba() literals`).not.toMatch(
        rgbColorPattern,
      );
    }

    const sheets: Array<[string, string]> = [
      ["content/styles.ts", stripCssComments(getInjectedContentCss())],
      ["options/styles.ts", stripCssComments(getInjectedOptionsCss())],
      ["popup/main.ts CSS", stripCssComments(await renderPopupStyles())],
    ];
    for (const [label, css] of sheets) {
      expect(css, `${label} must not contain hex color literals`).not.toMatch(hexColorPattern);
      expect(css, `${label} must not contain rgb()/rgba() literals`).not.toMatch(rgbColorPattern);
    }
  });

  test("DT-07 enforces motion discipline (zero transition: all, zero scale(0), non-infinite transitions <= 250ms)", async () => {
    const scaleZeroPattern = /\bscale(?:X|Y|Z|3d)?\(\s*0+(?:\.0+)?\s*(?:,|\))/i;
    const sheets: Array<[string, string]> = [
      ["content/styles.ts", stripCssComments(getInjectedContentCss())],
      ["options/styles.ts", stripCssComments(getInjectedOptionsCss())],
      ["popup/main.ts CSS", stripCssComments(await renderPopupStyles())],
    ];

    let transitionCount = 0;

    for (const [label, css] of sheets) {
      expect(css, `${label} must not use scale(0)`).not.toMatch(scaleZeroPattern);

      for (const match of css.matchAll(/(?<![a-z-])transition(?:-property)?\s*:\s*([^;}{]+)/gi)) {
        const value = match[1]?.trim() ?? "";
        expect(value, `${label} transition must not use "all"`).not.toMatch(/\ball\b/i);
      }

      for (const match of css.matchAll(/(?<![a-z-])transition(?:-duration)?\s*:\s*([^;}{]+)/gi)) {
        const value = match[1]?.trim() ?? "";
        if (/\binfinite\b/i.test(value)) continue;
        for (const ms of extractDurationMsList(value)) {
          transitionCount += 1;
          expect(ms, `${label} transition "${value}" exceeds 250ms`).toBeLessThanOrEqual(250);
        }
      }
    }

    for (const relPath of STYLEX_FILES) {
      const code = stripTsComments(readRepoFile(relPath));
      expect(code, `${relPath} must not use scale(0)`).not.toMatch(scaleZeroPattern);

      for (const match of code.matchAll(/\btransitionProperty\s*:\s*["']([^"']+)["']/g)) {
        const value = match[1] ?? "";
        expect(value, `${relPath} transitionProperty must not use "all"`).not.toMatch(/\ball\b/i);
      }

      for (const match of code.matchAll(/\btransition(?:Duration)?\s*:\s*["']([^"']+)["']/g)) {
        const value = match[1] ?? "";
        if (/\ball\b/i.test(value)) {
          throw new Error(`${relPath} must not transition "all": ${value}`);
        }
        if (/\binfinite\b/i.test(value)) continue;
        for (const ms of extractDurationMsList(value)) {
          transitionCount += 1;
          expect(ms, `${relPath} transition "${value}" exceeds 250ms`).toBeLessThanOrEqual(250);
        }
      }
    }

    expect(transitionCount).toBeGreaterThan(10);
  });

  test("DT-08 content/styles.ts isolates host typography on .xb-root and uses zero rem/em font-size units", () => {
    const css = stripCssComments(getInjectedContentCss());
    const rootMatch = /\.xb-root\s*\{([^}]+)\}/.exec(css);
    expect(rootMatch).not.toBeNull();
    const rootBody = rootMatch?.[1] ?? "";

    expect(rootBody).toMatch(/\bfont-size\s*:/);
    expect(rootBody).toMatch(/\bfont-weight\s*:/);
    expect(rootBody).toMatch(/\bline-height\s*:/);
    expect(rootBody).toMatch(/\bletter-spacing\s*:/);

    const fontSizeValues = Array.from(css.matchAll(/\bfont-size\s*:\s*([^;}{]+)/gi), (m) =>
      (m[1] ?? "").trim(),
    );
    expect(fontSizeValues.length).toBeGreaterThan(0);
    for (const value of fontSizeValues) {
      expect(value, `font-size "${value}" must not use rem/em`).not.toMatch(
        /\b\d+(?:\.\d+)?\s*r?em\b/i,
      );
    }
    expect(css).not.toMatch(/\b\d+(?:\.\d+)?\s*rem\b/i);
  });

  test("DT-09 every surface declares reduced-motion + hover-capable media queries and :focus-visible on interactive controls", async () => {
    const sheets: Array<[string, string]> = [
      ["content/styles.ts", getInjectedContentCss()],
      ["options/styles.ts", getInjectedOptionsCss()],
      ["popup/main.ts CSS", await renderPopupStyles()],
    ];

    for (const [label, css] of sheets) {
      expect(css, `${label} missing prefers-reduced-motion`).toContain(
        "@media (prefers-reduced-motion: reduce)",
      );
      expect(css, `${label} missing hover/pointer media query`).toContain(
        "@media (hover: hover) and (pointer: fine)",
      );
    }

    const contentCss = sheets[0]?.[1] ?? "";
    for (const selector of [
      ".xb-btn:focus-visible",
      ".xb-btn-labeled:focus-visible",
      ".xb-puck:focus-visible",
      ".xb-toast:focus-visible",
      ".xb-modal-actions button:focus-visible",
    ]) {
      expect(contentCss).toContain(selector);
    }

    const popupStylex = readRepoFile("entrypoints/popup/popup.stylex.ts");
    for (const key of ["switchInput", "syncButton", "ghostLink", "footerButton"]) {
      expect(
        extractStylexRuleBlock(popupStylex, key),
        `popup.stylex.ts ${key} missing :focus-visible`,
      ).toContain('":focus-visible"');
    }

    const optionsShellStylex = readRepoFile("entrypoints/options/options-shell.stylex.ts");
    for (const key of ["navItem", "linkRow", "switchInput", "slider", "numberInput"]) {
      expect(
        extractStylexRuleBlock(optionsShellStylex, key),
        `options-shell.stylex.ts ${key} missing :focus-visible`,
      ).toContain('":focus-visible"');
    }

    const optionsTableStylex = readRepoFile("entrypoints/options/options-table.stylex.ts");
    for (const key of ["input", "btn", "chip", "tableRow", "ghostIcon", "jumpTop"]) {
      expect(
        extractStylexRuleBlock(optionsTableStylex, key),
        `options-table.stylex.ts ${key} missing :focus-visible`,
      ).toContain('":focus-visible"');
    }
  });

  test("DT-10 numeric fontWeight / font-weight declarations in popup and options only use {500, 600, 700}", async () => {
    const allowedWeights = new Set([500, 600, 700]);
    const files = [...listTsFiles("entrypoints/popup"), ...listTsFiles("entrypoints/options")];
    const sources: Array<[string, string]> = files.map((relPath) => [
      relPath,
      stripTsComments(readRepoFile(relPath)),
    ]);
    sources.push(["options/styles.ts CSS", stripCssComments(getInjectedOptionsCss())]);
    sources.push(["popup/main.ts CSS", stripCssComments(await renderPopupStyles())]);

    let weightCount = 0;

    for (const [label, source] of sources) {
      for (const match of source.matchAll(/(?<![a-zA-Z-])fontWeight\s*:\s*([^,}\n]+)/g)) {
        const raw = (match[1] ?? "").trim();
        const numMatch = /^["']?(\d+)["']?$/.exec(raw);
        if (numMatch?.[1] !== undefined) {
          const weight = Number(numMatch[1]);
          weightCount += 1;
          expect(allowedWeights.has(weight), `${label} uses disallowed fontWeight: ${raw}`).toBe(
            true,
          );
        }
      }

      for (const match of source.matchAll(/(?<![a-zA-Z-])font-weight\s*:\s*([^;}\n]+)/g)) {
        const raw = (match[1] ?? "").trim();
        const numMatch = /^(\d+)$/.exec(raw);
        if (numMatch?.[1] !== undefined) {
          const weight = Number(numMatch[1]);
          weightCount += 1;
          expect(allowedWeights.has(weight), `${label} uses disallowed font-weight: ${raw}`).toBe(
            true,
          );
        }
      }
    }

    expect(weightCount).toBeGreaterThan(0);
  });

  test("DT-11 options/popup stylesheets avoid global [hidden] or row-button overrides and panes use StyleX over inline layout styles", async () => {
    const optionsCss = stripCssComments(getInjectedOptionsCss());
    const popupCss = stripCssComments(await renderPopupStyles());

    for (const [label, css] of [
      ["options/styles.ts", optionsCss],
      ["popup/main.ts", popupCss],
    ] as const) {
      expect(css, `${label} must not inject global [hidden] display overrides`).not.toMatch(
        /\[\s*hidden\s*\]/,
      );
      expect(css, `${label} must not inject global .xb-opt-row-btn button styling`).not.toContain(
        ".xb-opt-row-btn",
      );
    }

    const blockedLogSrc = stripTsComments(readRepoFile("entrypoints/options/panes/blocked-log.ts"));
    expect(
      blockedLogSrc,
      "entrypoints/options/panes/blocked-log.ts must declare sizing/spacing in StyleX instead of inline .style.minWidth/margin/padding",
    ).not.toMatch(/\.style\.(minWidth|margin\w*|padding\w*)\s*=/);
  });
});
