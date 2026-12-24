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
import { Array, Duration, Effect, Layer, Option, Result, Schema } from "effect";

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
  if (!globalThis.Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    return { status: "invalid" };
  }
  if (parsed.length > WHITELIST_IMPORT_MAX) {
    return { status: "tooLarge" };
  }
  const validUsernames = Array.filterMap(parsed, (item) => {
    const username = normalizeUsername(item);
    return username === null ? Result.failVoid : Result.succeed(username);
  });
  if (validUsernames.length !== parsed.length) {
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
  SelectedImportFile: { file: Schema.Option(FileSchema) },
  CompletedImport: {
    status: WhitelistImportStatusSchema,
    entries: Schema.Option(Schema.Array(Schema.String)),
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
              entries: Option.none(),
            });
          }
          if (parsed.status === "tooLarge") {
            return WhitelistMessage.CompletedImport({
              status: { message: WHITELIST_IMPORT_TOO_LARGE_MESSAGE, tone: "danger" },
              entries: Option.none(),
            });
          }
          const { added, skipped } = yield* storage.addManyToWhitelist(parsed.usernames);
          const entries = yield* storage.getWhitelist;
          return WhitelistMessage.CompletedImport({
            status: {
              message: `Imported ${added}, skipped ${skipped} duplicates.`,
              tone: "default",
            },
            entries: Option.some(entries),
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
  addError: Schema.Option(Schema.String),
  searchDraft: Schema.String,
  searchQuery: Schema.String,
  confirmingHandle: Schema.Option(Schema.String),
  removingHandles: Schema.Array(Schema.String),
  importStatus: Schema.Option(WhitelistImportStatusSchema),
  scrollSeq: Schema.Number,
  scrollTo: Schema.optional(WhitelistScrollToSchema),
});

type WhitelistModel = typeof WhitelistModelSchema.Type;

const ADD_RESULT_ERRORS: globalThis.Record<Exclude<WhitelistAddResult, "added">, string> = {
  invalid: "Not a valid handle.",
  exists: "That handle is already whitelisted.",
  error: "Something went wrong. Try again.",
};

function errorTextForAddResult(result: Exclude<WhitelistAddResult, "added">): string {
  return ADD_RESULT_ERRORS[result];
}

function filterEntries(entries: ReadonlyArray<string>, searchQuery: string): ReadonlyArray<string> {
  if (!searchQuery) return entries;
  const needle = searchQuery.toLowerCase();
  return Array.filter(entries, (entry) => entry.toLowerCase().includes(needle));
}

function renderTableHeader(h: Html.H<typeof WhitelistMessage.Type>) {
  return h.div
    .class(cx(stylex.props(styles.tableHead), "xb-opt-table-head"))
    .style({ gridTemplateColumns: ROW_GRID })
    .children(h.span("Handle"), h.span());
}

function renderWhitelistToolbar(h: Html.H<typeof WhitelistMessage.Type>, model: WhitelistModel) {
  return h.div.class(cx(stylex.props(styles.toolbar), "xb-opt-toolbar")).children(
    Field(h, {
      key: "whitelist-add-field",
      props: { invalid: Option.isSome(model.addError) },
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
                "data-invalid": Option.isSome(model.addError) ? "true" : undefined,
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
        WhitelistMessage.SelectedImportFile({ file: Option.fromNullishOr(files[0]) }),
      ),
  );
}

function renderWhitelistCaptions(h: Html.H<typeof WhitelistMessage.Type>, model: WhitelistModel) {
  const dangerImport = Option.exists(model.importStatus, (s) => s.tone === "danger");
  return [
    h.p
      .class(
        cx(
          stylex.props(
            styles.fieldCaption,
            Option.isSome(model.addError) && styles.fieldCaptionDanger,
          ),
          "xb-opt-field-caption",
        ),
      )
      .attrs({
        hidden: Option.isNone(model.addError) ? "" : undefined,
        "data-tone": Option.isSome(model.addError) ? "danger" : undefined,
      })
      .children(Option.isSome(model.addError) ? model.addError.value : ""),
    h.p
      .class(
        cx(
          stylex.props(styles.fieldCaption, dangerImport && styles.fieldCaptionDanger),
          "xb-opt-field-caption",
        ),
      )
      .attrs({
        hidden: Option.isNone(model.importStatus) ? "" : undefined,
        "data-tone": dangerImport ? "danger" : undefined,
      })
      .children(
        Option.match(model.importStatus, { onNone: () => "", onSome: (status) => status.message }),
      ),
  ];
}

function renderWhitelistTable(
  h: Html.H<typeof WhitelistMessage.Type>,
  model: WhitelistModel,
  visible: ReadonlyArray<string>,
) {
  if (Array.isReadonlyArrayEmpty(model.entries)) {
    return h.div
      .class(cx(stylex.props(shellStyles.empty), "xb-opt-empty"))
      .children(
        h.p("No whitelisted handles yet."),
        h.p("Add a handle above to exclude it from bulk block and mute runs."),
      );
  }
  const scrollToProp: VirtualListScrollTo | undefined = model.scrollTo;
  return Array.match(visible, {
    onEmpty: () =>
      h.div.class(cx(stylex.props(styles.table), "xb-opt-table")).children(
        renderTableHeader(h),
        h.p
          .class(cx(stylex.props(styles.fieldCaption), "xb-opt-field-caption"))
          .style({ padding: "16px" })
          .children(`No handles match "${model.searchQuery}".`),
      ),
    onNonEmpty: (items) =>
      h.div.class(cx(stylex.props(styles.table), "xb-opt-table")).children(
        renderTableHeader(h),
        VirtualList(h, {
          key: "whitelist-vlist",
          props: {
            keys: items,
            itemSize: WHITELIST_ROW_HEIGHT,
            initialCount: 20,
            measure: false,
            scrollTo: scrollToProp,
          },
          view: (vl) =>
            vl
              .viewport(
                vl.list(h.div.class(cx(stylex.props(styles.tableScroll), "xb-opt-table-scroll"))),
              )
              .children(
                Array.getSomes(
                  Array.map(vl.items, (index) =>
                    Option.map(Array.get(items, index), (handle) => {
                      const confirming = Option.exists(
                        model.confirmingHandle,
                        (h0) => h0 === handle,
                      );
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
                ),
              ),
        }),
      ),
  });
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
      addError: Option.none(),
      searchDraft: "",
      searchQuery: "",
      confirmingHandle: Option.none(),
      removingHandles: [],
      importStatus: Option.none(),
      scrollSeq: 0,
      scrollTo: undefined,
    }),
  update: ($, message) =>
    WhitelistMessage.match(message, {
      UpdatedAddDraft: ({ value }) => $.evolve({ addDraft: value }),
      SubmittedAdd: () => $.set($.model).run(AddWhitelistHandle.make({ raw: $.model.addDraft })),
      CompletedAdd: ({ raw, result }) => {
        if (result !== "added") {
          return $.evolve({ addError: Option.some(errorTextForAddResult(result)) });
        }
        const maybeUsername = Option.fromNullishOr(normalizeUsername(raw));
        const nextEntries = [...$.model.entries, ...Array.fromOption(maybeUsername)];
        const nextSeq = $.model.scrollSeq + 1;
        return $.evolve({
          entries: nextEntries,
          addDraft: "",
          addError: Option.none(),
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
        if (
          !$.model.confirmRequired ||
          Option.exists($.model.confirmingHandle, (h) => h === handle)
        ) {
          return $.evolve({
            confirmingHandle: Option.none(),
            removingHandles: [...$.model.removingHandles, handle],
          }).run(RemoveWhitelistHandle.make({ handle }), Command.interrupt(ExpireWhitelistConfirm));
        }
        return $.evolve({ confirmingHandle: Option.some(handle) }).run(
          ExpireWhitelistConfirm.make({ handle }),
        );
      },
      ExpiredConfirm: ({ handle }) =>
        Option.exists($.model.confirmingHandle, (h) => h === handle)
          ? $.evolve({ confirmingHandle: Option.none() })
          : $.model,
      CompletedRemove: ({ handle }) => {
        const lower = handle.toLowerCase();
        return $.evolve({
          entries: Array.filter($.model.entries, (entry) => entry.toLowerCase() !== lower),
          removingHandles: Array.filter($.model.removingHandles, (item) => item !== handle),
        });
      },
      ClickedExport: () =>
        $.set($.model).run(ExportWhitelistCommand.make({ entries: $.model.entries })),
      ClickedImport: () => $.set($.model).run(OpenWhitelistFilePicker.make()),
      SelectedImportFile: ({ file: maybeFile }) =>
        Option.match(maybeFile, {
          onNone: () => $.model,
          onSome: (file) => $.set($.model).run(ImportWhitelistFile.make({ file })),
        }),
      CompletedImport: ({ status, entries: maybeEntries }) =>
        $.evolve({
          importStatus: Option.some(status),
          entries: Option.isSome(maybeEntries) ? maybeEntries.value : $.model.entries,
        }),
    }),
  view: (h, model) => {
    const visible = filterEntries(model.entries, model.searchQuery);
    const total = model.entries.length;
    const noun = total === 1 ? "handle" : "handles";
    const footerText =
      visible.length === total ? `${total} ${noun}` : `${visible.length} of ${total} ${noun}`;

    return h.div.class(cx(stylex.props(styles.paneTable), "xb-opt-pane-table")).children(
      h.div
        .class(cx(stylex.props(shellStyles.paneHeader), "xb-opt-pane-header"))
        .children(
          h.h1.class(cx(stylex.props(shellStyles.paneHeaderH1))).children("Whitelist"),
          h.p
            .class(cx(stylex.props(shellStyles.paneHeaderP)))
            .children("Handles excluded from bulk block and mute runs."),
        ),
      renderWhitelistToolbar(h, model),
      ...renderWhitelistCaptions(h, model),
      renderWhitelistTable(h, model, visible),
      h.div
        .class(cx(stylex.props(styles.footer), "xb-opt-footer"))
        .style({ display: Array.isReadonlyArrayEmpty(model.entries) ? "none" : "" })
        .children(h.span.class("xb-opt-footer-count").children(footerText)),
    );
  },
});
