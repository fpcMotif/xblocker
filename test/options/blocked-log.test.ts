import { Component } from "@effect/ui";
import { beforeEach, describe, expect, test } from "bun:test";
import { VirtualListScrollTarget } from "@effect/ui-kit";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, Story, TestHost } from "@effect/ui/testing";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import { LiveNumberClockService } from "../../entrypoints/lib/live-number-mount.ts";
import { renderOptions, unmountOptions } from "../../entrypoints/options/main.ts";
import {
  BLOCKED_LOG_SEARCH_DEBOUNCE_MS,
  BlockedLogMessage,
  BlockedLogPane,
  buildBlockedLogRows,
  computeSyncStatus,
  DebounceBlockedLogSearch,
  ExportBlockedLog,
  FocusRowIndex,
  formatRelativeShort,
  JUMP_TO_TOP_THRESHOLD,
  primaryActionKind,
  primaryActionSource,
} from "../../entrypoints/options/panes/blocked-log.ts";
import type { BlockAction, BlockedAccount } from "../../packages/storage/blocked-merge.ts";
import { accountItemKey } from "../../packages/storage/blocked-store.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";
import { makeNoopHtmlHostLayer } from "../helpers/service-fakes.ts";

function mkAction(overrides: Partial<BlockAction> = {}): BlockAction {
  return {
    actionId: "a1",
    at: 1000,
    kind: "block",
    source: "reply-bar",
    ...overrides,
  };
}

function mkAccount(overrides: Partial<BlockedAccount> = {}): BlockedAccount {
  return {
    key: "1",
    handle: "alice",
    idUnknown: false,
    status: "active",
    firstActionAt: 1000,
    lastActionAt: 1000,
    blockCount: 0,
    muteCount: 0,
    actions: [],
    ...overrides,
  };
}

describe("primaryActionKind", () => {
  test("OBL-01 reads the most recent block/mute record in actions[], skipping unblocks", () => {
    const account = mkAccount({
      blockCount: 1,
      actions: [mkAction({ kind: "mute" }), mkAction({ kind: "unblock" })],
    });
    expect(primaryActionKind(account)).toBe("mute");
  });

  test("OBL-02 falls back to muteCount vs blockCount when actions[] is empty", () => {
    expect(primaryActionKind(mkAccount({ muteCount: 1, blockCount: 0 }))).toBe("mute");
    expect(primaryActionKind(mkAccount({ muteCount: 1, blockCount: 1 }))).toBe("block");
    expect(primaryActionKind(mkAccount())).toBe("block");
  });
});

describe("primaryActionSource", () => {
  test("OBL-02b detects auto vs manual source from most recent action", () => {
    expect(primaryActionSource(mkAccount())).toBe("manual");
    expect(
      primaryActionSource(mkAccount({ actions: [mkAction({ kind: "block", source: "auto" })] })),
    ).toBe("auto");
    expect(
      primaryActionSource(mkAccount({ actions: [mkAction({ kind: "block", source: "popup" })] })),
    ).toBe("manual");
  });
});

describe("computeSyncStatus", () => {
  test("OBL-03 is 'local' whenever cloud backup is off, regardless of the outbox", () => {
    expect(computeSyncStatus("1", new Set(["1"]), false)).toBe("local");
    expect(computeSyncStatus("1", new Set(), false)).toBe("local");
  });

  test("OBL-04 is 'pending' while queued, 'synced' once drained, when cloud backup is on", () => {
    expect(computeSyncStatus("1", new Set(["1"]), true)).toBe("pending");
    expect(computeSyncStatus("1", new Set(), true)).toBe("synced");
  });
});

describe("formatRelativeShort", () => {
  test("OBL-05 formats now/minutes/hours/days/weeks", () => {
    expect(formatRelativeShort(0)).toBe("now");
    expect(formatRelativeShort(59_000)).toBe("now");
    expect(formatRelativeShort(60_000)).toBe("1m");
    expect(formatRelativeShort(59 * 60_000)).toBe("59m");
    expect(formatRelativeShort(60 * 60_000)).toBe("1h");
    expect(formatRelativeShort(23 * 60 * 60_000)).toBe("23h");
    expect(formatRelativeShort(24 * 60 * 60_000)).toBe("1d");
    expect(formatRelativeShort(6 * 24 * 60 * 60_000)).toBe("6d");
    expect(formatRelativeShort(7 * 24 * 60 * 60_000)).toBe("1w");
  });
});

describe("BlockedLogPane Story", () => {
  test("OBL-06 Story exercises filters, scroll/jumpTop, roving navigation bounds, and export", async () => {
    const sampleRows = buildBlockedLogRows(
      [
        mkAccount({
          key: "0",
          handle: "auto_caught",
          lastActionAt: 100,
          blockCount: 1,
          actions: [mkAction({ kind: "block", source: "auto" })],
        }),
        mkAccount({
          key: "1",
          handle: "manual_mute",
          lastActionAt: 200,
          muteCount: 1,
          actions: [mkAction({ kind: "mute", source: "reply-bar" })],
        }),
      ],
      new Set(["0"]),
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const story = yield* Story.make(BlockedLogPane, { rows: sampleRows, nowMs: 1000 });

        story.send(BlockedLogMessage.ScrolledViewport({ offset: JUMP_TO_TOP_THRESHOLD + 5 }));
        expect(story.model.showJumpTop).toBe(true);

        story.send(BlockedLogMessage.PressedNavigationKey({ delta: 1 }));
        expect(story.model.focusedIndex).toBe(1);
        expect(story.model.scrollTo).toEqual({
          target: VirtualListScrollTarget.Index({ index: 1 }),
          align: "nearest",
          id: 1,
        });
        story.expectExact(FocusRowIndex);
        story.resolve(FocusRowIndex, Component.noop);

        story.send(BlockedLogMessage.ClickedJumpTop());
        expect(story.model.showJumpTop).toBe(false);
        expect(story.model.focusedIndex).toBe(0);
        expect(story.model.scrollTo).toEqual({
          target: VirtualListScrollTarget.Offset({ offset: 0 }),
          id: 2,
        });

        story.send(BlockedLogMessage.SelectedActionFilter({ value: "mute" }));
        story.send(BlockedLogMessage.SelectedActionFilter({ value: "all" }));
        story.send(BlockedLogMessage.SelectedSyncFilter({ value: "pending" }));
        story.send(BlockedLogMessage.SelectedSourceFilter({ value: "auto" }));
        expect(story.model.focusedIndex).toBe(0);

        story.send(BlockedLogMessage.UpdatedSearchDraft({ value: "nope" }));
        story.expectExact(DebounceBlockedLogSearch);
        story.resolve(DebounceBlockedLogSearch, BlockedLogMessage.AppliedSearch({ query: "nope" }));
        story.send(BlockedLogMessage.PressedNavigationKey({ delta: 1 }));
        expect(story.model.focusedIndex).toBe(0);

        story.send(BlockedLogMessage.ClickedExport());
        story.expectExact(ExportBlockedLog);
        story.resolve(ExportBlockedLog, Component.noop);
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
    );
  });
});

describe("BlockedLogPane HtmlPlay", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("OBL-07 true-empty vs filtered-empty, 2000-row virtualization, filters, roving tabindex, and JSON export", async () => {
    const htmlHost = makeNoopHtmlHostLayer();
    const baseLayer = Layer.mergeAll(
      LiveNumberClockService.layer,
      htmlHost.layer,
      TestHost.layer(),
    ).pipe(Layer.provideMerge(TestClock.layer()));

    await Effect.runPromise(
      Effect.gen(function* () {
        const emptyPlay = yield* HtmlPlay.make(BlockedLogPane, { rows: [], nowMs: 10_000 });
        yield* emptyPlay.expect(Locator.text("No blocked accounts yet.")).toExist();
        yield* emptyPlay
          .expect(Locator.text("Bulk actions from the reply rail will populate this log."))
          .toExist();

        const localRows = buildBlockedLogRows(
          [
            mkAccount({
              key: "local",
              handle: "local_only",
              lastActionAt: 500,
              blockCount: 1,
            }),
          ],
          new Set(),
          false,
        );
        const localPlay = yield* HtmlPlay.make(BlockedLogPane, { rows: localRows, nowMs: 1000 });
        yield* localPlay.expect(Locator.text("Local")).toExist();

        const manyAccounts: BlockedAccount[] = Array.from({ length: 2000 }, (_, i) =>
          mkAccount({
            key: String(i),
            handle: `user_${i}`,
            lastActionAt: 1000 + i,
            blockCount: i === 0 ? 0 : 1,
            muteCount: i === 0 ? 1 : 0,
            actions: [
              mkAction({
                kind: i === 0 ? "mute" : "block",
                source: i === 1998 ? "auto" : "reply-bar",
              }),
            ],
          }),
        );
        const rows = buildBlockedLogRows(manyAccounts, new Set(["0"]), true);
        const play = yield* HtmlPlay.make(BlockedLogPane, {
          rows,
          nowMs: 1000 + 1999 + 90_000,
        });

        const rowgroup = HtmlLocator.role("rowgroup");
        const dataRowsLocator = Locator.inside(rowgroup, HtmlLocator.role("row"));
        const mountedRows = play.root.all(dataRowsLocator);
        expect(mountedRows.length).toBeGreaterThan(0);
        expect(mountedRows.length).toBeLessThan(100);
        yield* play.expect(Locator.text("2,000")).toExist();
        yield* play.expect(Locator.text("@user_1999")).toExist();
        yield* play.expect(Locator.inside(rowgroup, Locator.text("Auto"))).toExist();

        expect(mountedRows.slice(0, 3).map((r) => r.attrs?.tabindex)).toEqual(["0", "-1", "-1"]);

        yield* play.keydown(rowgroup, "j");
        expect(
          play.root
            .all(dataRowsLocator)
            .slice(0, 3)
            .map((r) => r.attrs?.tabindex),
        ).toEqual(["-1", "0", "-1"]);

        yield* play.keydown(rowgroup, "ArrowUp");
        expect(
          play.root
            .all(dataRowsLocator)
            .slice(0, 3)
            .map((r) => r.attrs?.tabindex),
        ).toEqual(["0", "-1", "-1"]);

        yield* play.keydown(rowgroup, "j", { ctrl: true });
        yield* play.expectIgnored();
        yield* play.keydown(rowgroup, "Enter");
        yield* play.expectIgnored();

        const sourceGroup = HtmlLocator.role("group", { name: "Filter by source" });
        yield* play.click(
          Locator.inside(sourceGroup, HtmlLocator.role("button", { name: "Auto" })),
        );
        yield* play.expect(Locator.text("@user_1998")).toExist();
        yield* play.expect(Locator.attr("aria-label", "1 account")).toExist();

        yield* play.click(
          Locator.inside(sourceGroup, HtmlLocator.role("button", { name: "Manual" })),
        );
        yield* play.click(Locator.inside(sourceGroup, HtmlLocator.role("button", { name: "All" })));

        const actionGroup = HtmlLocator.role("group", { name: "Filter by action" });
        yield* play.click(
          Locator.inside(actionGroup, HtmlLocator.role("button", { name: "Mute" })),
        );
        yield* play.expect(Locator.text("@user_0")).toExist();

        const syncGroup = HtmlLocator.role("group", { name: "Filter by sync status" });
        yield* play.click(
          Locator.inside(syncGroup, HtmlLocator.role("button", { name: "Pending" })),
        );
        yield* play.expect(Locator.inside(rowgroup, Locator.text("Pending"))).toExist();
        yield* play.click(Locator.inside(syncGroup, HtmlLocator.role("button", { name: "All" })));
        yield* play.click(Locator.inside(actionGroup, HtmlLocator.role("button", { name: "All" })));

        const search = HtmlLocator.role("searchbox", { name: "Search blocked log" });
        yield* play.type(search, "nobody-matches");
        yield* TestClock.adjust(`${BLOCKED_LOG_SEARCH_DEBOUNCE_MS + 20} millis`);
        yield* play.expect(Locator.text("No accounts match these filters.")).toExist();

        const originalCreate = URL.createObjectURL.bind(URL);
        let capturedBlob: Blob | undefined;
        URL.createObjectURL = (blob: Blob) => {
          capturedBlob = blob;
          return originalCreate(blob);
        };
        try {
          yield* play.click(HtmlLocator.role("button", { name: "Export JSON" }));
          const text = yield* Effect.promise(() => capturedBlob!.text());
          expect(text).toContain('"handle": "user_0"');
        } finally {
          URL.createObjectURL = originalCreate;
        }
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
    );
  });

  test("OBL-08 BrowserHost VirtualList scroll triggers Jump to top and FocusRow focuses target row", async () => {
    for (let i = 0; i < 60; i++) {
      storageFake.data[accountItemKey(String(i))] = mkAccount({
        key: String(i),
        handle: `user_${i}`,
        lastActionAt: 1000 + i,
        blockCount: 1,
      });
    }
    window.location.hash = "#blocked-log";

    await renderOptions(document.body);
    try {
      const scroll = document.querySelector<HTMLElement>(".xb-opt-table-scroll")!;
      Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 360 });
      Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 2400 });
      Object.defineProperty(scroll, "getBoundingClientRect", {
        configurable: true,
        value: () => ({
          x: 0,
          y: 0,
          width: 600,
          height: 360,
          top: 0,
          bottom: 360,
          left: 0,
          right: 600,
          toJSON: () => ({}),
        }),
      });
      Object.defineProperty(scroll, "scrollTop", {
        configurable: true,
        writable: true,
        value: JUMP_TO_TOP_THRESHOLD + 50,
      });
      scroll.dispatchEvent(new Event("scroll"));
      await Bun.sleep(40);

      const jumpTop = document.querySelector<HTMLButtonElement>(".xb-opt-jump-top")!;
      expect(jumpTop.hidden).toBe(false);
      jumpTop.click();
      await Bun.sleep(40);
      expect(jumpTop.hidden).toBe(true);

      scroll.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }),
      );
      await Bun.sleep(20);
      const focusedRow = scroll.querySelector<HTMLElement>('[data-index="1"]');
      expect(focusedRow?.tabIndex).toBe(0);
    } finally {
      await unmountOptions(document.body);
    }
  });
});
