// @ts-check
// Deep-module enforcement for dependency-cruiser.
//
// Each package under the packages root is a DEEP MODULE: a lot of behaviour
// behind a small interface. A package's PUBLIC SURFACE is its ENTRY POINTS —
// the files at the package root. Implementation lives in SUBFOLDERS and is
// private — by convention `lib/` for implementation and `tests/` for tests,
// though any subfolder is private. A package may expose several small entry
// points (index.ts, client.ts, server.ts, …) — prefer that over one giant
// barrel index.
//
// The only thing you should ever need to edit here is PACKAGES_ROOT.

/** Where packages live. One immediate child dir per package (flat, no nesting). */
const PACKAGES_ROOT = "packages";

// --- derived patterns (no need to edit) -------------------------------------
const R = PACKAGES_ROOT;
/**
 * A package's private internals: anything nested inside a package subfolder.
 * The package's root files are its entry points and are NOT matched here —
 * they stay importable from outside.
 */
const PACKAGE_INTERNALS = `^${R}/[^/]+/[^/]+/`;

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "entrypoint-boundary-from-app",
      comment:
        "App/root code may import a package's entry points (its root files), but nothing inside its subfolders.",
      severity: "error",
      from: { pathNot: `^${R}/` }, // importer is NOT inside any package
      to: { path: PACKAGE_INTERNALS },
    },
    {
      name: "entrypoint-boundary-across-packages",
      comment:
        "A package's own files import each other freely, but may reach OTHER packages only through their entry points — never their internals.",
      severity: "error",
      // importer is inside a package ($1), but is not a test file
      from: { path: `^${R}/([^/]+)/`, pathNot: `^${R}/[^/]+/tests/` },
      to: {
        path: PACKAGE_INTERNALS,
        pathNot: `^${R}/$1/`, // same package → intra-package freedom
      },
    },
    {
      name: "tests-through-entrypoints",
      comment:
        "A package's tests exercise it through its entry points like everyone else: they may import any package's entry points and their own tests/ fixtures, but never any package's internals — not even their own.",
      severity: "error",
      from: { path: `^${R}/([^/]+)/tests/` }, // a test file, in package $1
      to: {
        path: PACKAGE_INTERNALS,
        pathNot: `^${R}/$1/tests/`, // own tests/ fixtures → allowed
      },
    },
    {
      name: "tests-folder-is-private",
      comment:
        "A package's tests/ folder is reachable only from tests — nothing else may import fixtures.",
      severity: "error",
      from: { pathNot: `^${R}/[^/]+/tests/` }, // importer is not itself a test
      to: { path: `^${R}/[^/]+/tests/` },
    },
    {
      name: "no-circular",
      comment:
        "No dependency cycles. Type-only and lazy dynamic-import edges are exempt: they carry no module-init order, and the repo deliberately closes loops with them (sync-engine lazy-loads convex-sync, which imports back only a type).",
      severity: "error",
      from: {},
      to: { circular: true, dependencyTypesNot: ["type-only", "dynamic-import"] },
    },

    // --- Layering (optional, off by default) ----------------------------------
    // Interface-hiding controls HOW you import (through the entry points).
    // Layering controls WHICH packages may depend on which. Add your own rules
    // here, e.g.:
    //
    {
      name: "storage-must-not-depend-on-sync",
      comment:
        "Layering: local persistence is the bottom layer — storage never reaches up into cloud sync. (Its tests/ are exempt, like everywhere else in this config: they may exercise any package's entry points.)",
      severity: "error",
      from: { path: `^${R}/storage/`, pathNot: `^${R}/storage/tests/` },
      to: { path: `^${R}/sync/` },
    },
    {
      name: "convex-pure-imports-only",
      comment:
        "Convex server functions run in an isolated serverless runtime and may only import convex/*, convex/_generated/*, the convex SDK, and pure merge/wire modules — never entrypoints/, packages/crx/, stateful storage, or sync orchestration (ADR-0002, ADR-0005, convex/README.md).",
      severity: "error",
      from: { path: "^convex/" },
      to: {
        path: ".*",
        pathNot:
          "^(convex/|node_modules/convex(/|$)|packages/(storage/(blocked|whitelist)-merge|sync/(cloud|whitelist)-wire)(\\.ts)?$)",
      },
    },
    {
      name: "extension-never-imports-convex-dir",
      comment:
        "Extension code (entrypoints/ and packages/) must never import server code under convex/ (ADR-0002).",
      severity: "error",
      from: { path: "^(entrypoints|packages)/" },
      to: { path: "^convex/" },
    },
    {
      name: "convex-sdk-confined-to-convex-sync",
      comment:
        "Convex SDK imports (convex / convex/*) are confined to packages/sync/lib/convex-sync.ts and sync tests so unconfigured builds never bundle Convex (ADR-0003, summe_arch.md).",
      severity: "error",
      from: {
        path: "^(entrypoints|packages)/",
        pathNot: "^packages/sync/(lib/convex-sync\\.ts|tests/)",
      },
      to: { path: "^node_modules/convex(/|$)" },
    },
    {
      name: "cloud-config-zero-imports",
      comment:
        "cloud-config.ts must have zero imports so mount-time configured probes stay chunk-free and env-only (ADR-0003, summe_arch.md).",
      severity: "error",
      from: { path: "^packages/sync/lib/cloud-config\\.ts$" },
      to: { path: ".*" },
    },
    {
      name: "no-stylex-in-content-or-background",
      comment:
        "StyleX compiles only for HTML entrypoints (options, popup); content scripts and the background service worker must never import @stylexjs/stylex or *.stylex.ts modules (SPEC.md).",
      severity: "error",
      from: { path: "^entrypoints/(content/|background\\.ts$)" },
      to: { path: "(^node_modules/@stylexjs/stylex(/|$)|\\.stylex(\\.ts)?$)" },
    },
    {
      name: "pure-wire-and-merge-modules",
      comment:
        "Pure merge and wire-codec modules shared with Convex must never import entrypoints/, stateful storage, sync orchestration, or the Convex SDK (ADR-0002, ADR-0003, ADR-0005).",
      severity: "error",
      from: {
        path: `^${R}/(storage/(blocked|whitelist)-merge|sync/(cloud|whitelist)-wire)\\.ts$`,
      },
      to: {
        path: `^(entrypoints/|${R}/crx/|${R}/storage/(chrome-storage|blocked-store|whitelist-store|action-queue|settings)(\\.ts)?$|${R}/sync/(sync-engine|cloud-session|background-sync|lib/)|node_modules/convex(/|$))`,
      },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    // See imports as written, before TS compilation elides unused and
    // type-only ones — a type-only deep import still breaks the boundary.
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      extensions: [".ts", ".tsx", ".js", ".jsx", ".json"],
    },
  },
};
