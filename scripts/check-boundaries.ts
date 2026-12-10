// AST-based architecture and deep-module boundary checker reading `.dependency-cruiser.cjs`.
// Replaces `depcruise` CLI when TypeScript >= 7 triggers `missing-tsc-transpiler` and skips `.ts` files.

import { parse } from "@babel/parser";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TARGET_DIRS = ["entrypoints", "packages", "convex"] as const;
const SOURCE_FILE_PATTERN = /\.(ts|tsx|js|mjs|cjs)$/;
const JS_EXT_PATTERN = /\.(js|jsx|mjs|cjs)$/;
const SKIP_AST_KEYS = new Set([
  "loc",
  "start",
  "end",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
]);

type DependencyEdge = {
  from: string;
  to: string;
  isTypeOnly: boolean;
  isDynamic: boolean;
  dependencyTypes: ReadonlySet<string>;
};

type PatternInput = string | readonly string[];

type FromRestriction = {
  path?: PatternInput | undefined;
  pathNot?: PatternInput | undefined;
};

type ToRestriction = {
  path?: PatternInput | undefined;
  pathNot?: PatternInput | undefined;
  circular?: boolean | undefined;
  dynamic?: boolean | undefined;
  preCompilationOnly?: boolean | undefined;
  dependencyTypes?: readonly string[] | undefined;
  dependencyTypesNot?: readonly string[] | undefined;
};

type ForbiddenRule = {
  name: string;
  comment?: string | undefined;
  severity: "error" | "warn" | "info" | "ignore";
  from: FromRestriction;
  to: ToRestriction;
};

type Violation = {
  severity: "error" | "warn" | "info";
  ruleName: string;
  comment?: string | undefined;
  from: string;
  to: string;
  cycle?: readonly string[] | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function getString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function getBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function getStringArray(value: unknown): string[] | undefined {
  if (!isUnknownArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    out.push(item);
  }
  return out;
}

function parsePatternInput(value: unknown): PatternInput | undefined {
  const single = getString(value);
  if (single !== undefined) return single;
  return getStringArray(value);
}

function parseSeverity(value: unknown): ForbiddenRule["severity"] {
  if (value === "error" || value === "warn" || value === "info" || value === "ignore") {
    return value;
  }
  return "warn";
}

function parseFromRestriction(raw: unknown): FromRestriction {
  if (!isRecord(raw)) return {};
  return {
    path: parsePatternInput(raw.path),
    pathNot: parsePatternInput(raw.pathNot),
  };
}

function parseToRestriction(raw: unknown): ToRestriction {
  if (!isRecord(raw)) return {};
  return {
    path: parsePatternInput(raw.path),
    pathNot: parsePatternInput(raw.pathNot),
    circular: getBoolean(raw.circular),
    dynamic: getBoolean(raw.dynamic),
    preCompilationOnly: getBoolean(raw.preCompilationOnly),
    dependencyTypes: getStringArray(raw.dependencyTypes),
    dependencyTypesNot: getStringArray(raw.dependencyTypesNot),
  };
}

function loadForbiddenRules(): ForbiddenRule[] {
  const configPath = resolve(REPO_ROOT, ".dependency-cruiser.cjs");
  const require = createRequire(import.meta.url);
  const rawConfig: unknown = require(configPath);
  if (!isRecord(rawConfig) || !isUnknownArray(rawConfig.forbidden)) {
    throw new Error(`Invalid .dependency-cruiser.cjs: missing forbidden rules array.`);
  }
  const rules: ForbiddenRule[] = [];
  for (const rawRule of rawConfig.forbidden) {
    if (!isRecord(rawRule)) continue;
    rules.push({
      name: getString(rawRule.name) ?? "unnamed-rule",
      comment: getString(rawRule.comment),
      severity: parseSeverity(rawRule.severity),
      from: parseFromRestriction(rawRule.from),
      to: parseToRestriction(rawRule.to),
    });
  }
  return rules;
}

function toPosix(filePath: string): string {
  return filePath.split("\\").join("/");
}

function walkSourceFiles(dirAbs: string, out: string[]): void {
  if (!existsSync(dirAbs)) return;
  const entries = readdirSync(dirAbs).toSorted();
  for (const entry of entries) {
    if (entry === "node_modules" || entry === ".git") continue;
    const entryAbs = resolve(dirAbs, entry);
    const stats = statSync(entryAbs);
    if (stats.isDirectory()) {
      walkSourceFiles(entryAbs, out);
    } else if (stats.isFile() && SOURCE_FILE_PATTERN.test(entry)) {
      out.push(toPosix(relative(REPO_ROOT, entryAbs)));
    }
  }
}

function isFileOnDisk(relPosix: string): boolean {
  const abs = resolve(REPO_ROOT, relPosix);
  return existsSync(abs) && statSync(abs).isFile();
}

function resolveSpecifier(fromRelPosix: string, specifier: string): string {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) {
    return specifier;
  }
  if (!specifier.startsWith(".")) {
    return `node_modules/${specifier}`;
  }
  const fromDir = posix.dirname(fromRelPosix);
  const raw = posix.normalize(fromDir === "." ? specifier : `${fromDir}/${specifier}`);
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.js`,
    `${raw}.mjs`,
    `${raw}.cjs`,
    `${raw}/index.ts`,
    `${raw}/index.tsx`,
    `${raw}/index.js`,
  ];
  if (JS_EXT_PATTERN.test(raw)) {
    const stem = raw.replace(JS_EXT_PATTERN, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const candidate of candidates) {
    if (isFileOnDisk(candidate)) {
      return candidate;
    }
  }
  return raw;
}

function extractStringLiteral(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  if (node.type === "StringLiteral" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    isUnknownArray(node.expressions) &&
    node.expressions.length === 0 &&
    isUnknownArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const quasi = node.quasis[0];
    if (isRecord(quasi) && isRecord(quasi.value) && typeof quasi.value.cooked === "string") {
      return quasi.value.cooked;
    }
  }
  return undefined;
}

function isTypeOnlyImportDeclaration(node: Record<string, unknown>): boolean {
  if (node.importKind === "type") return true;
  if (!isUnknownArray(node.specifiers) || node.specifiers.length === 0) return false;
  return node.specifiers.every(
    (spec) => isRecord(spec) && spec.type === "ImportSpecifier" && spec.importKind === "type",
  );
}

function isTypeOnlyExportNamedDeclaration(node: Record<string, unknown>): boolean {
  if (node.exportKind === "type") return true;
  if (!isUnknownArray(node.specifiers) || node.specifiers.length === 0) return false;
  return node.specifiers.every(
    (spec) => isRecord(spec) && spec.type === "ExportSpecifier" && spec.exportKind === "type",
  );
}

type RawDependency = {
  specifier: string;
  kind: "import" | "export" | "dynamic-import";
  isTypeOnly: boolean;
  isDynamic: boolean;
};

function collectAstDependencies(node: unknown, out: RawDependency[]): void {
  if (!isRecord(node)) return;

  if (node.type === "ImportDeclaration") {
    const specifier = extractStringLiteral(node.source);
    if (specifier !== undefined) {
      out.push({
        specifier,
        kind: "import",
        isTypeOnly: isTypeOnlyImportDeclaration(node),
        isDynamic: false,
      });
    }
  } else if (node.type === "ExportNamedDeclaration" && node.source != null) {
    const specifier = extractStringLiteral(node.source);
    if (specifier !== undefined) {
      out.push({
        specifier,
        kind: "export",
        isTypeOnly: isTypeOnlyExportNamedDeclaration(node),
        isDynamic: false,
      });
    }
  } else if (node.type === "ExportAllDeclaration" && node.source != null) {
    const specifier = extractStringLiteral(node.source);
    if (specifier !== undefined) {
      out.push({
        specifier,
        kind: "export",
        isTypeOnly: node.exportKind === "type",
        isDynamic: false,
      });
    }
  } else if (node.type === "ImportExpression") {
    const specifier = extractStringLiteral(node.source);
    if (specifier !== undefined) {
      out.push({
        specifier,
        kind: "dynamic-import",
        isTypeOnly: false,
        isDynamic: true,
      });
    }
  } else if (
    node.type === "CallExpression" &&
    isRecord(node.callee) &&
    node.callee.type === "Import"
  ) {
    const args = isUnknownArray(node.arguments) ? node.arguments : [];
    const specifier = extractStringLiteral(args[0]);
    if (specifier !== undefined) {
      out.push({
        specifier,
        kind: "dynamic-import",
        isTypeOnly: false,
        isDynamic: true,
      });
    }
  } else if (
    node.type === "TSImportEqualsDeclaration" &&
    isRecord(node.moduleReference) &&
    node.moduleReference.type === "TSExternalModuleReference"
  ) {
    const specifier = extractStringLiteral(node.moduleReference.expression);
    if (specifier !== undefined) {
      out.push({
        specifier,
        kind: "import",
        isTypeOnly: node.importKind === "type",
        isDynamic: false,
      });
    }
  }

  for (const [key, child] of Object.entries(node)) {
    if (SKIP_AST_KEYS.has(key)) continue;
    if (isUnknownArray(child)) {
      for (const item of child) {
        collectAstDependencies(item, out);
      }
    } else if (isRecord(child) && typeof child.type === "string") {
      collectAstDependencies(child, out);
    }
  }
}

function buildDependencyTypes(raw: RawDependency, resolvedTo: string): Set<string> {
  const types = new Set<string>();
  types.add(raw.kind);
  if (raw.isTypeOnly) types.add("type-only");
  if (raw.isDynamic) types.add("dynamic-import");
  if (resolvedTo.startsWith("node:") || resolvedTo.startsWith("bun:")) {
    types.add("core");
  } else if (resolvedTo.startsWith("node_modules/")) {
    types.add("npm");
  } else {
    types.add("local");
  }
  return types;
}

function extractModuleEdges(fromRelPosix: string): DependencyEdge[] {
  const code = readFileSync(resolve(REPO_ROOT, fromRelPosix), "utf8");
  const plugins: ("typescript" | "jsx")[] = fromRelPosix.endsWith(".tsx")
    ? ["typescript", "jsx"]
    : ["typescript"];
  const ast: unknown = parse(code, { sourceType: "module", plugins });
  const rawDeps: RawDependency[] = [];
  collectAstDependencies(ast, rawDeps);

  const deduped = new Map<string, DependencyEdge>();
  for (const raw of rawDeps) {
    const resolvedTo = resolveSpecifier(fromRelPosix, raw.specifier);
    const dedupeKey = `${resolvedTo}|${raw.isTypeOnly ? "T" : "V"}|${raw.isDynamic ? "D" : "S"}`;
    if (!deduped.has(dedupeKey)) {
      deduped.set(dedupeKey, {
        from: fromRelPosix,
        to: resolvedTo,
        isTypeOnly: raw.isTypeOnly,
        isDynamic: raw.isDynamic,
        dependencyTypes: buildDependencyTypes(raw, resolvedTo),
      });
    }
  }
  return [...deduped.values()];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function substituteCaptures(pattern: string, captures: readonly (string | undefined)[]): string {
  return pattern.replace(/\$(\d+)/g, (_, indexText: string) => {
    const captured = captures[Number(indexText)] ?? "";
    return escapeRegExp(captured);
  });
}

function patternList(input: PatternInput): readonly string[] {
  return typeof input === "string" ? [input] : input;
}

function matchAnyPattern(
  target: string,
  input: PatternInput,
  captures: readonly (string | undefined)[] = [],
): RegExpExecArray | null {
  for (const rawPattern of patternList(input)) {
    const resolvedPattern =
      captures.length > 0 ? substituteCaptures(rawPattern, captures) : rawPattern;
    const match = new RegExp(resolvedPattern).exec(target);
    if (match) return match;
  }
  return null;
}

function matchFromRestriction(
  fromPath: string,
  from: FromRestriction,
): { matched: true; captures: readonly (string | undefined)[] } | { matched: false } {
  let captures: readonly (string | undefined)[] = [];
  if (from.path !== undefined) {
    const match = matchAnyPattern(fromPath, from.path);
    if (!match) return { matched: false };
    captures = match;
  }
  if (from.pathNot !== undefined && matchAnyPattern(fromPath, from.pathNot)) {
    return { matched: false };
  }
  return { matched: true, captures };
}

function edgeMatchesToFilter(
  edge: DependencyEdge,
  to: ToRestriction,
  captures: readonly (string | undefined)[],
): boolean {
  if (to.dependencyTypesNot) {
    for (const excludedType of to.dependencyTypesNot) {
      if (edge.dependencyTypes.has(excludedType)) return false;
    }
  }
  if (to.dependencyTypes) {
    const hasRequiredType = to.dependencyTypes.some((req) => edge.dependencyTypes.has(req));
    if (!hasRequiredType) return false;
  }
  if (to.dynamic !== undefined && to.dynamic !== edge.isDynamic) return false;
  if (to.preCompilationOnly !== undefined && to.preCompilationOnly !== edge.isTypeOnly) {
    return false;
  }
  if (to.path !== undefined && !matchAnyPattern(edge.to, to.path, captures)) {
    return false;
  }
  if (to.pathNot !== undefined && matchAnyPattern(edge.to, to.pathNot, captures)) {
    return false;
  }
  return true;
}

function findCyclePath(
  startFrom: string,
  firstTarget: string,
  edgesByModule: ReadonlyMap<string, readonly DependencyEdge[]>,
  to: ToRestriction,
  captures: readonly (string | undefined)[],
): string[] | null {
  if (firstTarget === startFrom) {
    return [startFrom, startFrom];
  }
  if (!edgesByModule.has(firstTarget)) {
    return null;
  }

  const visited = new Set<string>([firstTarget]);
  const stack: string[] = [startFrom, firstTarget];

  function dfs(current: string): string[] | null {
    const outgoing = edgesByModule.get(current);
    if (!outgoing) return null;
    for (const edge of outgoing) {
      if (!edgeMatchesToFilter(edge, to, captures)) continue;
      if (edge.to === startFrom) {
        return [...stack, startFrom];
      }
      if (!visited.has(edge.to) && edgesByModule.has(edge.to)) {
        visited.add(edge.to);
        stack.push(edge.to);
        const found = dfs(edge.to);
        if (found) return found;
        stack.pop();
      }
    }
    return null;
  }

  return dfs(firstTarget);
}

function evaluateRules(
  modules: readonly string[],
  edgesByModule: ReadonlyMap<string, readonly DependencyEdge[]>,
  rules: readonly ForbiddenRule[],
): Violation[] {
  const violations: Violation[] = [];

  for (const rule of rules) {
    if (rule.severity === "ignore") continue;
    const severity = rule.severity;

    for (const fromModule of modules) {
      const fromMatch = matchFromRestriction(fromModule, rule.from);
      if (!fromMatch.matched) continue;

      const edges = edgesByModule.get(fromModule) ?? [];
      for (const edge of edges) {
        if (!edgeMatchesToFilter(edge, rule.to, fromMatch.captures)) continue;

        if (rule.to.circular) {
          const cycle = findCyclePath(
            fromModule,
            edge.to,
            edgesByModule,
            rule.to,
            fromMatch.captures,
          );
          if (cycle) {
            violations.push({
              severity,
              ruleName: rule.name,
              comment: rule.comment,
              from: edge.from,
              to: edge.to,
              cycle,
            });
          }
        } else {
          violations.push({
            severity,
            ruleName: rule.name,
            comment: rule.comment,
            from: edge.from,
            to: edge.to,
          });
        }
      }
    }
  }

  return violations;
}

function main(): void {
  const rules = loadForbiddenRules();
  const modules: string[] = [];
  for (const dir of TARGET_DIRS) {
    walkSourceFiles(resolve(REPO_ROOT, dir), modules);
  }

  const edgesByModule = new Map<string, DependencyEdge[]>();
  let totalDependencies = 0;
  for (const mod of modules) {
    const edges = extractModuleEdges(mod);
    edgesByModule.set(mod, edges);
    totalDependencies += edges.length;
  }

  const violations = evaluateRules(modules, edgesByModule, rules);
  if (violations.length === 0) {
    console.log(
      `✓ no dependency violations found (${modules.length} modules, ${totalDependencies} dependencies cruised)`,
    );
    return;
  }

  let errorCount = 0;
  let warnCount = 0;
  for (const violation of violations) {
    if (violation.severity === "error") errorCount += 1;
    else if (violation.severity === "warn") warnCount += 1;
    const route = violation.cycle
      ? violation.cycle.join(" -> ")
      : `${violation.from} -> ${violation.to}`;
    console.error(`  ${violation.severity} ${violation.ruleName}: ${route}`);
    if (violation.comment) {
      console.error(`    ${violation.comment}`);
    }
  }
  console.error(
    `\n✗ ${violations.length} dependency violations (${errorCount} errors, ${warnCount} warnings). ${modules.length} modules, ${totalDependencies} dependencies cruised.`,
  );
  if (errorCount > 0) {
    process.exit(1);
  }
}

main();
