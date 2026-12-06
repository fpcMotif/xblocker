# Plan 013: Adopt @effect/ui across options, popup, and in-page surfaces

> **Executor instructions**: Execute each phase in order, honor every STOP
> condition, and update `plans/README.md` when finished.
>
> **Drift check (run first)**: `git status -sb` from commit `19c704a`.

## Status

- **Priority**: P2
- **Effort**: L across 5 phased slices
- **Risk**: MEDIUM
- **Depends on**: none (retires hand-rolled routing and virtual list glue while preserving `packages/storage`, `packages/sync`, and `packages/crx`)
- **Category**: architecture
- **Planned at**: commit `19c704a`, 2026-11-27

## At a glance

XBlocker builds options routing, virtual lists, `Whitelist` dialogs, toasts, `Reply Rail`, and `Cursor Console` via raw `document.createElement` DOM trees.
This plan wraps `packages/storage` and `packages/sync` in Effect `Layer`s and ports all UI surfaces to `@effect/ui` and `@effect/ui-kit`.
Storage key formats, `Calm Control` OKLCH tokens, StyleX sheets, and X API blocking logic stay unchanged.

## Current state

- `package.json:45-64` depends on `convex`, `@stylexjs/stylex`, `@stylexjs/unplugin`, and `wxt` with zero UI framework or `effect`.
- `tsconfig.json:4-11` already enables `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`.
- `entrypoints/options/main.ts:233-288` manages `#general`, `#whitelist`, `#blocked-log`, `#cloud`, and `#about` with a `navToken` race counter and detached `staging` element.
- `entrypoints/options/virtual-list.ts:30-55` implements custom windowing for `entrypoints/options/panes/whitelist.ts:272-277` and `blocked-log.ts:11`.
- `entrypoints/options/panes/cloud.ts:124-167` constructs toggle rows and sync controls via raw DOM mutations.
- `entrypoints/popup/main.ts:436-495` constructs the popup tree imperatively and registers `blockedStore.onChange` and `onWhitelistCountChange` without an unmount disposer.
- `entrypoints/content/modal.ts:13-184` builds the `Whitelist` dialog with manual `Tab` focus trapping, `Escape` listeners, and `setTimeout` exit removal.
- `entrypoints/content/toast.ts:12-64` builds toast elements with `requestAnimationFrame` and `setTimeout`.
- `entrypoints/content/rail.ts:104-175,556-600` and `quick-block.ts:122,196-225` manage `Reply Rail` drag, batch status, and `Cursor Console` clicks imperatively.

## Target architecture

| Current surface or helper | Target `@effect/ui` unit | Notes |
| --- | --- | --- |
| `packages/storage`, `packages/sync` | `StorageService`, `CloudSyncService` | Thin Effect `Layer` adapters imported via package root entry points only. |
| `entrypoints/options/main.ts` | `OptionsApp` + `BrowserRouter.layerHash` | Switch-mode `Command` cancels stale pane loads without `navToken`. |
| `entrypoints/options/virtual-list.ts` | Deleted | Replaced by `@effect/ui-kit` `VirtualList` in Whitelist and Blocked log panes. |
| `entrypoints/popup/main.ts` | `PopupApp` + `BrowserHost.mount` | Scoped `Subscription` updates blocked, muted, and whitelist counters. |
| `entrypoints/content/modal.ts`, `toast.ts` | `@effect/ui-kit` `Dialog` and `ToastProvider` | Mounted inside `.xb-root` with `topLayer: false` for host isolation. |
| `entrypoints/content/rail.ts`, `quick-block.ts` | `ReplyRail` and `CursorConsole` components | Pointer drag and batch state driven by Effect `Subscription` streams. |

## Ordered implementation phases

1. **Phase 1: Dependencies and root-imported Effect `Layer`s.**
   Add `effect@^4.1.6`, `@effect/ui`, and `@effect/ui-kit` pinned to `pkg.pr.new` commit `7bff56b`.
   Add `@effect/vitest` (`^4.1.6`) and `@effect/ui-devtools` (`7bff56b`) to `devDependencies`.
   Create `StorageService` and `CloudSyncService` Effect `Layer`s inside `entrypoints/lib/` importing `packages/storage` and `packages/sync` solely via their root entry points to satisfy `depcruise` (`bun run lint:boundaries`).
   Expose `chrome.storage.onChanged` updates as `Stream`-backed subscriptions with clean listener teardown on scope exit.

2. **Phase 2: Popup (`entrypoints/popup/`).**
   Migrate `renderPopup` (`entrypoints/popup/main.ts`) to `PopupApp` via `BrowserHost.mount`.
   Subscribe to blocked, muted, and whitelist counts via `StorageService` streams so closing the popup unregisters listeners cleanly.
   Keep `live-number` behavior instant on initial mount and reuse existing `popup.stylex.ts` classes.
   Move `Cloud backup` manual sync triggers into an exhaust or switch `Command` inside `update`.

3. **Phase 3: Options shell, hash routing, and `VirtualList` panes (`entrypoints/options/`).**
   Replace `navToken`, detached `staging` divs, and manual `hashchange` listeners in `entrypoints/options/main.ts` with `BrowserRouter.layerHash` across `#general`, `#whitelist`, `#blocked-log`, `#cloud`, and `#about`.
   Use switch-mode `Command` data loading per route so stale pane loads cancel before touching the DOM.
   Port `general`, `whitelist`, `blocked-log`, `cloud`, and `about` panes to `@effect/ui` builders plus `@effect/ui-kit` `Switch`, `Input`, `Button`, `Field`, and `VirtualList` (for both `Whitelist` and `Blocked log`, covering open issues `#59` and `#60`).
   Preserve all `options-shell.stylex.ts` and `options-table.stylex.ts` classes and update `design:contrast` checks if selectors change.

4. **Phase 4: Content surfaces (`Reply Rail`, `Cursor Console`, `Dialog`, and `ToastProvider`).**
   Port `Whitelist` modal (`modal.ts`) to `@effect/ui-kit` `Dialog` (`topLayer: false` inside `.xb-root`) with `Field`, `Input`, and `Button` reentry guards.
   Port `showToast` (`toast.ts`) to `@effect/ui-kit` `ToastProvider` inside `.xb-root`.
   Port `Reply Rail` (`rail.ts`) and `Cursor Console` (`quick-block.ts`) to `@effect/ui` components with scoped pointer-drag, theme, and navigation-reset `Subscription` streams so mid-batch navigation resets active button state (`#52`).
   Preserve `Calm Control` OKLCH tokens in `entrypoints/content/styles.ts` and existing `.xb-*` attributes used by Playwright visual tests.

5. **Phase 5: Cleanup and verification.**
   Delete obsolete imperative DOM helpers (`entrypoints/options/virtual-list.ts`, `entrypoints/content/modal.ts`, `entrypoints/content/toast.ts`).
   Rewrite unit tests onto `Story` and `HtmlPlay` (`TestHost.layer()`) over fake `StorageService` and `CloudSyncService` layers, removing brittle `happy-dom` `clientHeight` stubs.
   Point `AGENTS.md` to `node_modules/@effect/ui/AGENTS.md`.

## Verification gate

Run the full repository gate after Phase 5:

```sh
bun run check && bun run design
```

All checks (`typecheck`, `lint`, `lint:boundaries`, `format:check`, `design:contrast`, `bun test`, `wxt build`, and Playwright contrast/visual checks) must pass.

## STOP conditions

- Stop if `depcruise` (`bun run lint:boundaries`) flags any cross-package import or requires modifying `packages/*` deep-module boundaries.
- Stop if content-script CSS isolation on X.com breaks under `topLayer: false` or StyleX rules conflict with `.xb-root` theme variables.
- Stop if `tools/design/contrast.mjs` or `design:contrast` breaks on any moved `.xb-*` selector or class name.

## GitHub issue

- Tracking spec: https://github.com/fpcMotif/xblocker/issues/65
