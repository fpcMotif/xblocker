import { Command, Component, Renderer, UiSchema } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import {
  Button,
  Field,
  Input,
  VirtualList,
  type VirtualListScrollTo,
  VirtualListScrollTarget,
} from "@effect/ui-kit";
import * as stylex from "@stylexjs/stylex";
import { Duration, Effect, Layer, Option, Schema } from "effect";

import { normalizeUsername } from "../../../packages/storage/settings";
import { cx } from "../../lib/cx";
import { StorageService, type WhitelistAddResult } from "../../lib/storage-service";
import { renderUiIcon } from "../../lib/ui-icons";
import { downloadJson, type DownloadFn } from "../download";
import { optionsShellStyles as shellStyles } from "../options-shell.stylex";
import { optionsTableStyles as styles } from "../options-table.stylex";

export const WHITELIST_ROW_HEIGHT = 40;
export const WHITELIST_SEARCH_DEBOUNCE_MS = 120;
export const WHITELIST_CONFIRM_WINDOW_MS = 3000;
export const WHITELIST_IMPORT_MAX = 10_000;
export const WHITELIST_IMPORT_TOO_LARGE_MESSAGE = "Import too large (max 10,000 handles).";

export type WhitelistImportOutcome =
  | { status: "invalid" }
  | { status: "tooLarge" }
  | { status: "imported"; added: number; skippedDuplicates: number };

type WhitelistParsedImport =
  { status: "invalid" } | { status: "tooLarge" } | { status: "valid"; usernames: string[] };

function parseWhitelistImport(raw: string): WhitelistParsedImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid" };
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    return { status: "invalid" };
  }
  if (parsed.length > WHITELIST_IMPORT_MAX) {
    return { status: "tooLarge" };
  }
  const usernames = parsed.map((item) => normalizeUsername(item));
  const validUsernames = usernames.filter((username): username is string => username !== null);
  if (validUsernames.length !== usernames.length) {
    return { status: "invalid" };
  }
  return { status: "valid", usernames: validUsernames };
}

export async function importWhitelist(raw: string): Promise<WhitelistImportOutcome> {
  const parsed = parseWhitelistImport(raw);
  if (parsed.status !== "valid") {
    return parsed;
  }
  const { added, skipped } = await Effect.runPromise(
    Effect.flatMap(StorageService, (storage) => storage.addManyToWhitelist(parsed.usernames)).pipe(
      Effect.provide(StorageService.layer),
    ),
  );
  return { status: "imported", added, skippedDuplicates: skipped };
}

export function exportWhitelist(list: string[], download?: DownloadFn): void {
  downloadJson("xblocker-whitelist.json", list, download);
}

const ROW_GRID = "minmax(0, 1fr) auto";

export const FileSchema = Schema.declare(
  (u): u is File => typeof File !== "undefined" && u instanceof File,
);

const WhitelistAddResultSchema = Schema.Literals(["added", "error", "exists", "invalid"]);

const WhitelistImportStatusSchema = Schema.Struct({
  message: Schema.String,
  tone: Schema.Literals(["default", "danger"]),
});

const WhitelistScrollToSchema = Schema.Struct({
  target: VirtualListScrollTarget,
  id: Schema.Number,
});

const AddInputRef = Html.ref("WhitelistAddInput", "input");
const ImportFileInputRef = Html.ref("WhitelistImportFileInput", "input");

export const WhitelistMessage = UiSchema.TaggedEnum({
  UpdatedAddDraft: { value: Schema.String },
  SubmittedAdd: {},
  CompletedAdd: { raw: Schema.String, result: WhitelistAddResultSchema },
  UpdatedSearchDraft: { value: Schema.String },
  AppliedSearch: { query: Schema.String },
  ClickedRemove: { handle: Schema.String },
  ExpiredConfirm: { handle: Schema.String },
  CompletedRemove: { handle: Schema.String },
  ClickedExport: {},
  ClickedImport: {},
  SelectedImportFile: { file: Schema.NullOr(FileSchema) },
  CompletedImport: {
    status: WhitelistImportStatusSchema,
    entries: Schema.NullOr(Schema.Array(Schema.String)),
  },
});

export class AddWhitelistHandle extends Command.Service<AddWhitelistHandle>()(
  "xblocker/options/whitelist/AddHandle",
  {
    args: { raw: Schema.String },
    success: WhitelistMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      return ({ raw }) =>
        storage
          .addToWhitelist(raw)
          .pipe(
            Effect.map((result: WhitelistAddResult) =>
              WhitelistMessage.CompletedAdd({ raw, result }),
            ),
          );
    }),
  );
}

export class RemoveWhitelistHandle extends Command.Service<RemoveWhitelistHandle>()(
  "xblocker/options/whitelist/RemoveHandle",
  {
    args: { handle: Schema.String },
    success: WhitelistMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      return ({ handle }) =>
        storage
          .removeFromWhitelist(handle)
          .pipe(Effect.as(WhitelistMessage.CompletedRemove({ handle })));
    }),
  );
}

export class ImportWhitelistFile extends Command.Service<ImportWhitelistFile>()(
  "xblocker/options/whitelist/ImportFile",
  {
    args: { file: FileSchema },
    success: WhitelistMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      return ({ file }) =>
        Effect.gen(function* () {
          const raw = yield* Effect.promise(() => file.text());
          const parsed = parseWhitelistImport(raw);
          if (parsed.status === "invalid") {
            return WhitelistMessage.CompletedImport({
              status: { message: "That file isn't a whitelist export.", tone: "danger" },
              entries: null,
            });
          }
          if (parsed.status === "tooLarge") {
            return WhitelistMessage.CompletedImport({
              status: { message: WHITELIST_IMPORT_TOO_LARGE_MESSAGE, tone: "danger" },
              entries: null,
            });
          }
          const { added, skipped } = yield* storage.addManyToWhitelist(parsed.usernames);
          const entries = yield* storage.getWhitelist;
          return WhitelistMessage.CompletedImport({
            status: {
              message: `Imported ${added}, skipped ${skipped} duplicates.`,
              tone: "default",
            },
            entries,
          });
        });
    }),
  );
}

export class ExportWhitelistCommand extends Command.Service<ExportWhitelistCommand>()(
  "xblocker/options/whitelist/Export",
  {
    args: { entries: Schema.Array(Schema.String) },
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ entries }) =>
      Effect.sync(() => {
        exportWhitelist([...entries]);
      }),
    ),
  );
}

export const DebounceWhitelistSearch = Command.make(
  "xblocker/options/whitelist/DebounceSearch",
  { args: { value: Schema.String }, mode: "switch" },
  ({ value }) =>
    Effect.sleep(Duration.millis(WHITELIST_SEARCH_DEBOUNCE_MS)).pipe(
      Effect.as(WhitelistMessage.AppliedSearch({ query: value.trim() })),
    ),
);

const ExpireWhitelistConfirm = Command.make(
  "xblocker/options/whitelist/ExpireConfirm",
  { args: { handle: Schema.String }, mode: "switch" },
  ({ handle }) =>
    Effect.sleep(Duration.millis(WHITELIST_CONFIRM_WINDOW_MS)).pipe(
      Effect.as(WhitelistMessage.ExpiredConfirm({ handle })),
    ),
);

const OpenWhitelistFilePicker = Command.make("xblocker/options/whitelist/OpenFilePicker", {}, () =>
  Effect.gen(function* () {
    const refs = yield* Renderer.Refs;
    const found = yield* refs.lookup(ImportFileInputRef);
    if (Option.isSome(found) && typeof found.value.click === "function") {
      found.value.value = "";
      found.value.click();
    }
    return Component.noop;
  }),
);

export const WhitelistPaneLayer = Layer.mergeAll(
  AddWhitelistHandle.layer,
  RemoveWhitelistHandle.layer,
  ImportWhitelistFile.layer,
  ExportWhitelistCommand.layer,
);

const WhitelistModelSchema = Schema.Struct({
  entries: Schema.Array(Schema.String),
  confirmRequired: Schema.Boolean,
  addDraft: Schema.String,
  addError: Schema.NullOr(Schema.String),
  searchDraft: Schema.String,
  searchQuery: Schema.String,
  confirmingHandle: Schema.NullOr(Schema.String),
  removingHandles: Schema.Array(Schema.String),
  importStatus: Schema.NullOr(WhitelistImportStatusSchema),
  scrollSeq: Schema.Number,
  scrollTo: Schema.optional(WhitelistScrollToSchema),
});

function errorTextForAddResult(result: Exclude<WhitelistAddResult, "added">): string {
  return result === "invalid"
    ? "Not a valid handle."
    : result === "exists"
      ? "That handle is already whitelisted."
      : "Something went wrong. Try again.";
}

function filterEntries(entries: ReadonlyArray<string>, searchQuery: string): ReadonlyArray<string> {
  if (!searchQuery) return entries;
  const needle = searchQuery.toLowerCase();
  return entries.filter((entry) => entry.toLowerCase().includes(needle));
}

function renderTableHeader(h: Html.H<typeof WhitelistMessage.Type>) {
  return h.div
    .class(cx(stylex.props(styles.tableHead), "xb-opt-table-head"))
    .style({ gridTemplateColumns: ROW_GRID })
    .children(h.span("Handle"), h.span());
}

export const WhitelistPane = Html.component({
  name: "WhitelistPane",
  props: Schema.Struct({
    initialEntries: Schema.Array(Schema.String),
    confirmRequired: Schema.Boolean,
  }),
  model: WhitelistModelSchema,
  message: WhitelistMessage,
}).make({
  init: ($) =>
    $.set({
      entries: $.props.initialEntries,
      confirmRequired: $.props.confirmRequired,
      addDraft: "",
      addError: null,
      searchDraft: "",
      searchQuery: "",
      confirmingHandle: null,
      removingHandles: [],
      importStatus: null,
      scrollSeq: 0,
      scrollTo: undefined,
    }),
  update: ($, message) =>
    WhitelistMessage.match(message, {
      UpdatedAddDraft: ({ value }) => $.evolve({ addDraft: value }),
      SubmittedAdd: () => $.set($.model).run(AddWhitelistHandle.make({ raw: $.model.addDraft })),
      CompletedAdd: ({ raw, result }) => {
        if (result !== "added") {
          return $.evolve({ addError: errorTextForAddResult(result) });
        }
        const username = normalizeUsername(raw);
        const nextEntries = username ? [...$.model.entries, username] : $.model.entries;
        const nextSeq = $.model.scrollSeq + 1;
        return $.evolve({
          entries: nextEntries,
          addDraft: "",
          addError: null,
          scrollSeq: nextSeq,
          scrollTo: $.model.searchQuery
            ? undefined
            : { target: VirtualListScrollTarget.End(), id: nextSeq },
        }).run(HtmlCommand.focus(AddInputRef, () => Component.noop));
      },
      UpdatedSearchDraft: ({ value }) =>
        $.evolve({ searchDraft: value }).run(DebounceWhitelistSearch.make({ value })),
      AppliedSearch: ({ query }) => $.evolve({ searchQuery: query }),
      ClickedRemove: ({ handle }) => {
        if ($.model.removingHandles.includes(handle)) return $.model;
        if (!$.model.confirmRequired || $.model.confirmingHandle === handle) {
          return $.evolve({
            confirmingHandle: null,
            removingHandles: [...$.model.removingHandles, handle],
          }).run(RemoveWhitelistHandle.make({ handle }), Command.interrupt(ExpireWhitelistConfirm));
        }
        return $.evolve({ confirmingHandle: handle }).run(ExpireWhitelistConfirm.make({ handle }));
      },
      ExpiredConfirm: ({ handle }) =>
        $.model.confirmingHandle === handle ? $.evolve({ confirmingHandle: null }) : $.model,
      CompletedRemove: ({ handle }) => {
        const lower = handle.toLowerCase();
        return $.evolve({
          entries: $.model.entries.filter((entry) => entry.toLowerCase() !== lower),
          removingHandles: $.model.removingHandles.filter((item) => item !== handle),
        });
      },
      ClickedExport: () =>
        $.set($.model).run(ExportWhitelistCommand.make({ entries: $.model.entries })),
      ClickedImport: () => $.set($.model).run(OpenWhitelistFilePicker.make()),
      SelectedImportFile: ({ file }) =>
        file ? $.set($.model).run(ImportWhitelistFile.make({ file })) : $.model,
      CompletedImport: ({ status, entries }) =>
        $.evolve({
          importStatus: status,
          entries: entries ?? $.model.entries,
        }),
    }),
  view: (h, model) => {
    const visible = filterEntries(model.entries, model.searchQuery);
    const total = model.entries.length;
    const noun = total === 1 ? "handle" : "handles";
    const footerText =
      visible.length === total ? `${total} ${noun}` : `${visible.length} of ${total} ${noun}`;

    const scrollToProp: VirtualListScrollTo | undefined = model.scrollTo;

    const tableSection =
      total === 0
        ? h.div
            .class(cx(stylex.props(shellStyles.empty), "xb-opt-empty"))
            .children(
              h.p("No whitelisted handles yet."),
              h.p("Add a handle above to exclude it from bulk block and mute runs."),
            )
        : visible.length === 0
          ? h.div.class(cx(stylex.props(styles.table), "xb-opt-table")).children(
              renderTableHeader(h),
              h.p
                .class(cx(stylex.props(styles.fieldCaption), "xb-opt-field-caption"))
                .style({ padding: "16px" })
                .children(`No handles match "${model.searchQuery}".`),
            )
          : h.div.class(cx(stylex.props(styles.table), "xb-opt-table")).children(
              renderTableHeader(h),
              VirtualList(h, {
                key: "whitelist-vlist",
                props: {
                  keys: visible,
                  itemSize: WHITELIST_ROW_HEIGHT,
                  initialCount: 20,
                  measure: false,
                  scrollTo: scrollToProp,
                },
                view: (vl) =>
                  vl
                    .viewport(
                      vl.list(
                        h.div.class(cx(stylex.props(styles.tableScroll), "xb-opt-table-scroll")),
                      ),
                    )
                    .children(
                      vl.items.map((index) => {
                        const handle = visible[index]!;
                        const confirming = model.confirmingHandle === handle;
                        return vl
                          .item({
                            element: h.div
                              .key(handle)
                              .class(cx(stylex.props(styles.tableRow), "xb-opt-table-row"))
                              .style({ gridTemplateColumns: ROW_GRID })
                              .attr("tabindex", "0"),
                            index,
                          })
                          .children(
                            h.span
                              .class(cx(stylex.props(styles.cellHandle), "xb-opt-cell-handle"))
                              .children(`@${handle}`),
                            Button(h, {
                              onPress: WhitelistMessage.ClickedRemove({ handle }),
                            })
                              .class(cx(stylex.props(styles.ghostIcon), "xb-opt-ghost-icon"))
                              .attrs({
                                "aria-label": `Remove ${handle} from whitelist`,
                                "data-handle": handle,
                                "data-confirming": confirming ? "true" : "false",
                              })
                              .children(confirming ? "Confirm?" : renderUiIcon(h, "cross", 14)),
                          );
                      }),
                    ),
              }),
            );

    return h.div.class(cx(stylex.props(styles.paneTable), "xb-opt-pane-table")).children(
      h.div
        .class(cx(stylex.props(shellStyles.paneHeader), "xb-opt-pane-header"))
        .children(
          h.h1.class(cx(stylex.props(shellStyles.paneHeaderH1))).children("Whitelist"),
          h.p
            .class(cx(stylex.props(shellStyles.paneHeaderP)))
            .children("Handles excluded from bulk block and mute runs."),
        ),
      h.div.class(cx(stylex.props(styles.toolbar), "xb-opt-toolbar")).children(
        Field(h, {
          key: "whitelist-add-field",
          props: { invalid: model.addError !== null },
          view: (field) =>
            field
              .root(
                h.form
                  .style({ display: "flex", gap: "8px" })
                  .on("submit", () => WhitelistMessage.SubmittedAdd(), { preventDefault: true }),
              )
              .children(
                Input(h, {
                  element: field.control(h.input.ref(AddInputRef)),
                  props: { value: model.addDraft },
                  onUpdate: ({ value }) => WhitelistMessage.UpdatedAddDraft({ value }),
                })
                  .class(cx(stylex.props(styles.input), "xb-opt-input"))
                  .attrs({
                    placeholder: "@handle",
                    autocomplete: "off",
                    "aria-label": "Add handle to whitelist",
                    "data-invalid": model.addError ? "true" : undefined,
                  }),
                Button(h, { props: { type: "submit" } })
                  .class(cx(stylex.props(styles.btn, styles.btnPrimary), "xb-opt-btn"))
                  .attr("data-variant", "primary")
                  .children("Add"),
              ),
        }),
        Input(h, {
          props: { value: model.searchDraft },
          onUpdate: ({ value }) => WhitelistMessage.UpdatedSearchDraft({ value }),
        })
          .class(cx(stylex.props(styles.input), "xb-opt-input"))
          .attrs({
            type: "search",
            placeholder: "Search whitelist",
            "aria-label": "Search whitelist",
          }),
        h.div.class(cx(stylex.props(styles.toolbarSpacer), "xb-opt-toolbar-spacer")),
        Button(h, { onPress: WhitelistMessage.ClickedImport() })
          .class(cx(stylex.props(styles.btn, styles.btnSecondary), "xb-opt-btn"))
          .attr("data-variant", "secondary")
          .children("Import JSON"),
        Button(h, { onPress: WhitelistMessage.ClickedExport() })
          .class(cx(stylex.props(styles.btn, styles.btnSecondary), "xb-opt-btn"))
          .attr("data-variant", "secondary")
          .children("Export JSON"),
        h.input
          .ref(ImportFileInputRef)
          .attrs({ type: "file", accept: "application/json", hidden: "" })
          .on("change", ({ files }) =>
            WhitelistMessage.SelectedImportFile({ file: files[0] ?? null }),
          ),
      ),
      h.p
        .class(
          cx(
            stylex.props(styles.fieldCaption, model.addError !== null && styles.fieldCaptionDanger),
            "xb-opt-field-caption",
          ),
        )
        .attrs({
          hidden: model.addError === null ? "" : undefined,
          "data-tone": model.addError !== null ? "danger" : undefined,
        })
        .children(model.addError ?? ""),
      h.p
        .class(
          cx(
            stylex.props(
              styles.fieldCaption,
              model.importStatus?.tone === "danger" && styles.fieldCaptionDanger,
            ),
            "xb-opt-field-caption",
          ),
        )
        .attrs({
          hidden: model.importStatus === null ? "" : undefined,
          "data-tone": model.importStatus?.tone === "danger" ? "danger" : undefined,
        })
        .children(model.importStatus?.message ?? ""),
      tableSection,
      h.div
        .class(cx(stylex.props(styles.footer), "xb-opt-footer"))
        .style({ display: total === 0 ? "none" : "" })
        .children(h.span.class("xb-opt-footer-count").children(footerText)),
    );
  },
});
