import { Command, Component, Renderer, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  Button,
  Input,
  VirtualList,
  VirtualListEvents,
  VirtualListScrollTarget,
} from "@effect/ui-kit";
import * as stylex from "@stylexjs/stylex";
import { Duration, Effect, Option, Schema } from "effect";

import type { BlockedAccount } from "../../../packages/storage/blocked-merge";
import { cx } from "../../lib/cx";
import { formatCount } from "../../lib/live-number";
import { LiveNumberMount } from "../../lib/live-number-mount";
import { downloadJson } from "../download";
import { optionsShellStyles as shellStyles } from "../options-shell.stylex";
import { optionsTableStyles as styles } from "../options-table.stylex";

export const BLOCKED_LOG_ROW_HEIGHT = 40;
export const BLOCKED_LOG_SEARCH_DEBOUNCE_MS = 120;
export const JUMP_TO_TOP_THRESHOLD = 800;

export const ActionFilterSchema = Schema.Literals(["all", "block", "mute"]);
export const SyncFilterSchema = Schema.Literals(["all", "synced", "pending", "local"]);
export const SourceFilterSchema = Schema.Literals(["all", "auto", "manual"]);
export const RowSyncStatusSchema = Schema.Literals(["synced", "pending", "local"]);
export const RowSourceSchema = Schema.Literals(["auto", "manual"]);

export type ActionFilter = typeof ActionFilterSchema.Type;
export type SyncFilter = typeof SyncFilterSchema.Type;
export type SourceFilter = typeof SourceFilterSchema.Type;
export type RowSyncStatus = typeof RowSyncStatusSchema.Type;
export type RowSource = typeof RowSourceSchema.Type;

export const BlockedLogRowSchema = Schema.Struct({
  handle: Schema.String,
  handleLower: Schema.String,
  lastActionAt: Schema.Number,
  action: Schema.Literals(["block", "mute"]),
  source: RowSourceSchema,
  sync: RowSyncStatusSchema,
});

export type BlockedLogRow = typeof BlockedLogRowSchema.Type;

export function primaryActionKind(account: BlockedAccount): "block" | "mute" {
  for (let i = account.actions.length - 1; i >= 0; i--) {
    const kind = account.actions[i]?.kind;
    if (kind === "block" || kind === "mute") return kind;
  }
  return account.muteCount > 0 && account.blockCount === 0 ? "mute" : "block";
}

export function primaryActionSource(account: BlockedAccount): RowSource {
  for (let i = account.actions.length - 1; i >= 0; i--) {
    const action = account.actions[i];
    if (action?.kind === "block" || action?.kind === "mute") {
      return action.source === "auto" ? "auto" : "manual";
    }
  }
  return "manual";
}

export function computeSyncStatus(
  accountKey: string,
  pendingKeys: ReadonlySet<string>,
  cloudBackupEnabled: boolean,
): RowSyncStatus {
  if (!cloudBackupEnabled) return "local";
  return pendingKeys.has(accountKey) ? "pending" : "synced";
}

export function formatRelativeShort(deltaMs: number): string {
  const seconds = Math.floor(Math.max(0, deltaMs) / 1000);
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

export function buildBlockedLogRows(
  accounts: ReadonlyArray<BlockedAccount>,
  pendingKeys: ReadonlySet<string>,
  cloudEnabled: boolean,
): ReadonlyArray<BlockedLogRow> {
  return accounts
    .map((account) => ({
      handle: account.handle,
      handleLower: account.handle.toLowerCase(),
      lastActionAt: account.lastActionAt,
      action: primaryActionKind(account),
      source: primaryActionSource(account),
      sync: computeSyncStatus(account.key, pendingKeys, cloudEnabled),
    }))
    .toSorted((a, b) => b.lastActionAt - a.lastActionAt);
}

const ROW_GRID = "minmax(0, 1.6fr) 116px 72px 96px";
const ScrollContainerRef = Html.ref("BlockedLogScrollContainer", "div");

const BlockedLogScrollToSchema = Schema.Struct({
  target: VirtualListScrollTarget,
  align: Schema.optional(Schema.Literals(["start", "center", "end", "nearest"])),
  id: Schema.Number,
});

export const BlockedLogMessage = UiSchema.TaggedEnum({
  UpdatedSearchDraft: { value: Schema.String },
  AppliedSearch: { query: Schema.String },
  SelectedActionFilter: { value: ActionFilterSchema },
  SelectedSyncFilter: { value: SyncFilterSchema },
  SelectedSourceFilter: { value: SourceFilterSchema },
  ClickedExport: {},
  ScrolledViewport: { offset: Schema.Number },
  PressedNavigationKey: { delta: Schema.Number },
  ClickedJumpTop: {},
});

export const DebounceBlockedLogSearch = Command.make(
  "xblocker/options/blocked-log/DebounceSearch",
  { args: { value: Schema.String }, mode: "switch" },
  ({ value }) =>
    Effect.sleep(Duration.millis(BLOCKED_LOG_SEARCH_DEBOUNCE_MS)).pipe(
      Effect.as(BlockedLogMessage.AppliedSearch({ query: value.trim().toLowerCase() })),
    ),
);

export const FocusRowIndex = Command.make(
  "xblocker/options/blocked-log/FocusRow",
  { args: { index: Schema.Number } },
  ({ index }) =>
    Effect.gen(function* () {
      const refs = yield* Renderer.Refs;
      const found = yield* refs.lookup(ScrollContainerRef);
      if (Option.isSome(found) && typeof found.value.querySelector === "function") {
        const rowEl = found.value.querySelector(`[data-index="${index}"]`);
        if (rowEl instanceof HTMLElement) {
          rowEl.focus();
        }
      }
      return Component.noop;
    }),
);

export const ExportBlockedLog = Command.make(
  "xblocker/options/blocked-log/Export",
  { args: { rows: Schema.Array(BlockedLogRowSchema) } },
  ({ rows }) =>
    Effect.sync(() => {
      downloadJson(
        "xblocker-blocked-log.json",
        rows.map((row) => ({
          handle: row.handle,
          action: row.action,
          source: row.source,
          lastActionAt: row.lastActionAt,
          sync: row.sync,
        })),
      );
      return Component.noop;
    }),
);

const BlockedLogModelSchema = Schema.Struct({
  rows: Schema.Array(BlockedLogRowSchema),
  nowMs: Schema.Number,
  searchDraft: Schema.String,
  searchQuery: Schema.String,
  actionFilter: ActionFilterSchema,
  syncFilter: SyncFilterSchema,
  sourceFilter: SourceFilterSchema,
  focusedIndex: Schema.Number,
  showJumpTop: Schema.Boolean,
  scrollSeq: Schema.Number,
  scrollTo: Schema.optional(BlockedLogScrollToSchema),
});

type BlockedLogModel = typeof BlockedLogModelSchema.Type;

function filterRows(model: BlockedLogModel): ReadonlyArray<BlockedLogRow> {
  return model.rows.filter((row) => {
    if (model.actionFilter !== "all" && row.action !== model.actionFilter) return false;
    if (model.syncFilter !== "all" && row.sync !== model.syncFilter) return false;
    if (model.sourceFilter !== "all" && row.source !== model.sourceFilter) return false;
    if (model.searchQuery && !row.handleLower.includes(model.searchQuery)) return false;
    return true;
  });
}

function clampFocus(index: number, count: number): number {
  return count === 0 ? 0 : Math.min(Math.max(index, 0), count - 1);
}

function renderChipGroup<T extends string>(
  h: Html.H<typeof BlockedLogMessage.Type>,
  label: string,
  options: ReadonlyArray<readonly [T, string]>,
  active: T,
  onSelect: (value: T) => typeof BlockedLogMessage.Type,
) {
  return h.div
    .class(cx(stylex.props(styles.chipGroup), "xb-opt-chip-group"))
    .attrs({ role: "group", "aria-label": label })
    .children(
      ...options.map(([value, text]) =>
        Button(h, { onPress: onSelect(value) })
          .key(value)
          .class(cx(stylex.props(styles.chip), "xb-opt-chip"))
          .attr("aria-pressed", String(value === active))
          .children(text),
      ),
    );
}

function filteredLogPatch(
  model: typeof BlockedLogModelSchema.Type,
  patch: Partial<
    Pick<
      typeof BlockedLogModelSchema.Type,
      "searchQuery" | "actionFilter" | "syncFilter" | "sourceFilter"
    >
  >,
) {
  const count = filterRows({ ...model, ...patch }).length;
  return {
    ...patch,
    focusedIndex: clampFocus(model.focusedIndex, count),
    showJumpTop: count === 0 ? false : model.showJumpTop,
  };
}

export const BlockedLogPane = Html.component({
  name: "BlockedLogPane",
  props: Schema.Struct({
    rows: Schema.Array(BlockedLogRowSchema),
    nowMs: Schema.Number,
  }),
  model: BlockedLogModelSchema,
  message: BlockedLogMessage,
}).make({
  init: ($) =>
    $.set({
      rows: $.props.rows,
      nowMs: $.props.nowMs,
      searchDraft: "",
      searchQuery: "",
      actionFilter: "all",
      syncFilter: "all",
      sourceFilter: "all",
      focusedIndex: 0,
      showJumpTop: false,
      scrollSeq: 0,
      scrollTo: undefined,
    }),
  update: ($, message) =>
    BlockedLogMessage.match(message, {
      UpdatedSearchDraft: ({ value }) =>
        $.evolve({ searchDraft: value }).run(DebounceBlockedLogSearch.make({ value })),
      AppliedSearch: ({ query }) => $.evolve(filteredLogPatch($.model, { searchQuery: query })),
      SelectedActionFilter: ({ value }) =>
        $.evolve(filteredLogPatch($.model, { actionFilter: value })),
      SelectedSyncFilter: ({ value }) => $.evolve(filteredLogPatch($.model, { syncFilter: value })),
      SelectedSourceFilter: ({ value }) =>
        $.evolve(filteredLogPatch($.model, { sourceFilter: value })),
      ClickedExport: () => $.set($.model).run(ExportBlockedLog.make({ rows: $.model.rows })),
      ScrolledViewport: ({ offset }) => $.evolve({ showJumpTop: offset > JUMP_TO_TOP_THRESHOLD }),
      PressedNavigationKey: ({ delta }) => {
        const filtered = filterRows($.model);
        if (filtered.length === 0) return $.model;
        const clamped = clampFocus($.model.focusedIndex + delta, filtered.length);
        const nextSeq = $.model.scrollSeq + 1;
        return $.evolve({
          focusedIndex: clamped,
          scrollSeq: nextSeq,
          scrollTo: {
            target: VirtualListScrollTarget.Index({ index: clamped }),
            align: "nearest" as const,
            id: nextSeq,
          },
        }).run(FocusRowIndex.make({ index: clamped }));
      },
      ClickedJumpTop: () => {
        const nextSeq = $.model.scrollSeq + 1;
        return $.evolve({
          focusedIndex: 0,
          showJumpTop: false,
          scrollSeq: nextSeq,
          scrollTo: {
            target: VirtualListScrollTarget.Offset({ offset: 0 }),
            id: nextSeq,
          },
        });
      },
    }),
  view: (h, model) => {
    const filtered = filterRows(model);
    const rowKeys = filtered.map((row, idx) => `${row.handle}:${row.lastActionAt}:${idx}`);

    const bodySection =
      filtered.length === 0
        ? h.div
            .class(cx(stylex.props(shellStyles.empty), "xb-opt-empty"))
            .children(
              h.p(
                model.rows.length === 0
                  ? "No blocked accounts yet."
                  : "No accounts match these filters.",
              ),
              h.p(
                model.rows.length === 0
                  ? "Bulk actions from the reply rail will populate this log."
                  : "Try a different search or filter.",
              ),
            )
        : h.div
            .class(cx(stylex.props(styles.table), "xb-opt-table"))
            .attrs({ role: "table", "aria-label": "Blocked log" })
            .children(
              h.div
                .class(cx(stylex.props(styles.tableHead), "xb-opt-table-head"))
                .style({ gridTemplateColumns: ROW_GRID })
                .attr("role", "row")
                .children(
                  ...(["Handle", "Action", "When", "Sync"] as const).map((label) =>
                    h.span.attr("role", "columnheader").children(label),
                  ),
                ),
              VirtualList(h, {
                key: "blocked-log-vlist",
                props: {
                  keys: rowKeys,
                  itemSize: BLOCKED_LOG_ROW_HEIGHT,
                  initialCount: 20,
                  measure: false,
                  trackScroll: true,
                  scrollTo: model.scrollTo,
                },
                onEmit: (event) =>
                  VirtualListEvents.match(event, {
                    Scrolled: ({ offset }) => BlockedLogMessage.ScrolledViewport({ offset }),
                  }),
                view: (vl) =>
                  vl
                    .viewport(
                      vl.list(
                        h.div
                          .ref(ScrollContainerRef)
                          .class(cx(stylex.props(styles.tableScroll), "xb-opt-table-scroll"))
                          .attr("role", "rowgroup")
                          .on(
                            "keydown",
                            (event) => {
                              if (event.alt || event.ctrl || event.meta) return undefined;
                              const delta =
                                event.key === "ArrowDown" || event.key === "j"
                                  ? 1
                                  : event.key === "ArrowUp" || event.key === "k"
                                    ? -1
                                    : 0;
                              return delta === 0
                                ? undefined
                                : BlockedLogMessage.PressedNavigationKey({ delta });
                            },
                            { preventDefault: true },
                          ),
                      ),
                    )
                    .children(
                      vl.items.map((index) => {
                        const row = filtered[index]!;
                        const actionText = row.action === "block" ? "Block" : "Mute";
                        const syncText =
                          row.sync === "synced"
                            ? "Synced"
                            : row.sync === "pending"
                              ? "Pending"
                              : "Local";
                        const toneDot =
                          row.action === "block" ? styles.toneDotDanger : styles.toneDotWarning;
                        const syncDot =
                          row.sync === "synced"
                            ? styles.syncDotSynced
                            : row.sync === "pending"
                              ? styles.syncDotPending
                              : styles.syncDotLocal;
                        return vl
                          .item({
                            element: h.div
                              .key(rowKeys[index]!)
                              .class(cx(stylex.props(styles.tableRow), "xb-opt-table-row"))
                              .style({ gridTemplateColumns: ROW_GRID })
                              .attrs({
                                role: "row",
                                tabindex: index === model.focusedIndex ? "0" : "-1",
                              }),
                            index,
                          })
                          .children(
                            h.span
                              .class(cx(stylex.props(styles.cellHandle), "xb-opt-cell-handle"))
                              .attr("role", "cell")
                              .children(`@${row.handle}`),
                            h.span
                              .class(cx(stylex.props(styles.cellAction), "xb-opt-cell-action"))
                              .attr("role", "cell")
                              .children(
                                h.span
                                  .class(
                                    cx(stylex.props(styles.toneDot, toneDot), "xb-opt-tone-dot"),
                                  )
                                  .attr("data-tone", row.action === "block" ? "danger" : "warning"),
                                h.span(actionText),
                                row.source === "auto"
                                  ? h.span
                                      .class(cx(stylex.props(styles.tag), "xb-opt-tag"))
                                      .attr(
                                        "title",
                                        "Auto-blocked by the Bot Sentry spam classifier",
                                      )
                                      .children("Auto")
                                  : undefined,
                              ),
                            h.span
                              .class(cx(stylex.props(styles.cellWhen), "xb-opt-cell-when"))
                              .attrs({
                                role: "cell",
                                title: new Date(row.lastActionAt).toLocaleString(),
                              })
                              .children(formatRelativeShort(model.nowMs - row.lastActionAt)),
                            h.span
                              .class(cx(stylex.props(styles.cellAction), "xb-opt-cell-action"))
                              .attr("role", "cell")
                              .children(
                                h.span
                                  .class(
                                    cx(stylex.props(styles.syncDot, syncDot), "xb-opt-sync-dot"),
                                  )
                                  .attr("data-sync", row.sync),
                                h.span(syncText),
                              ),
                          );
                      }),
                    ),
              }),
            );

    const countNoun = ` ${filtered.length === 1 ? "account" : "accounts"}`;

    return h.div.class(cx(stylex.props(styles.paneTable), "xb-opt-pane-table")).children(
      h.div
        .class(cx(stylex.props(shellStyles.paneHeader), "xb-opt-pane-header"))
        .children(
          h.h1.class(cx(stylex.props(shellStyles.paneHeaderH1))).children("Blocked log"),
          h.p
            .class(cx(stylex.props(shellStyles.paneHeaderP)))
            .children("Every account block and mute runs have acted on."),
        ),
      h.div.class(cx(stylex.props(styles.toolbar), "xb-opt-toolbar")).children(
        Input(h, {
          props: { value: model.searchDraft },
          onUpdate: ({ value }) => BlockedLogMessage.UpdatedSearchDraft({ value }),
        })
          .class(cx(stylex.props(styles.input), "xb-opt-input"))
          .attrs({
            type: "search",
            placeholder: "Search handle",
            "aria-label": "Search blocked log",
          }),
        renderChipGroup<ActionFilter>(
          h,
          "Filter by action",
          [
            ["all", "All"],
            ["block", "Block"],
            ["mute", "Mute"],
          ],
          model.actionFilter,
          (value) => BlockedLogMessage.SelectedActionFilter({ value }),
        ),
        renderChipGroup<SyncFilter>(
          h,
          "Filter by sync status",
          [
            ["all", "All"],
            ["synced", "Synced"],
            ["pending", "Pending"],
            ["local", "Local"],
          ],
          model.syncFilter,
          (value) => BlockedLogMessage.SelectedSyncFilter({ value }),
        ),
        renderChipGroup<SourceFilter>(
          h,
          "Filter by source",
          [
            ["all", "All"],
            ["auto", "Auto"],
            ["manual", "Manual"],
          ],
          model.sourceFilter,
          (value) => BlockedLogMessage.SelectedSourceFilter({ value }),
        ),
        h.div.class(cx(stylex.props(styles.toolbarSpacer), "xb-opt-toolbar-spacer")),
        Button(h, { onPress: BlockedLogMessage.ClickedExport() })
          .class(cx(stylex.props(styles.btn, styles.btnSecondary), "xb-opt-btn"))
          .attr("data-variant", "secondary")
          .children("Export JSON"),
      ),
      bodySection,
      h.div.class(cx(stylex.props(styles.footer), "xb-opt-footer")).children(
        h.p
          .class(cx(stylex.props(shellStyles.rowCaption), "xb-opt-footer-count"))
          .attr("aria-label", formatCount(filtered.length, "account", "accounts"))
          .children(
            h.span
              .class(cx(stylex.props(styles.tabular), "xb-opt-tabular"))
              .onMount(LiveNumberMount({ value: filtered.length }))
              .children(filtered.length.toLocaleString("en-US")),
            h.span(countNoun),
          ),
        Button(h, { onPress: BlockedLogMessage.ClickedJumpTop() })
          .class(cx(stylex.props(styles.jumpTop), "xb-opt-jump-top"))
          .attr("hidden", model.showJumpTop ? undefined : "")
          .children("Jump to top"),
      ),
    );
  },
});
