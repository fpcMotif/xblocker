import { Command, Component, UiSchema } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import { Button, Input, Switch } from "@effect/ui-kit";
import * as stylex from "@stylexjs/stylex";
import { Clock, Effect, Layer, Option, Schema } from "effect";

import { formatSyncAge } from "../../../packages/sync/cloud-session";
import { CloudSyncService } from "../../lib/cloud-sync-service";
import { cx } from "../../lib/cx";
import { StorageService } from "../../lib/storage-service";
import { optionsShellStyles as shellStyles } from "../options-shell.stylex";
import { optionsTableStyles as tableStyles } from "../options-table.stylex";

export const WIPE_CONFIRM_WORD = "WIPE";
export { formatSyncAge };

const PANE_DESC = "Mirror your blocked list and whitelist to your private Convex project.";

export const CloudCollectionDisplaySchema = Schema.Struct({
  lastSyncAt: Schema.optional(Schema.Number),
  pendingCount: Schema.Number,
});

export type CloudCollectionDisplay = typeof CloudCollectionDisplaySchema.Type;

export function toCloudCollectionDisplay(display: {
  readonly meta: { readonly lastSyncAt?: number | undefined };
  readonly pendingCount: number;
}): CloudCollectionDisplay {
  return {
    ...(display.meta.lastSyncAt !== undefined
      ? { lastSyncAt: display.meta.lastSyncAt }
      : undefined),
    pendingCount: display.pendingCount,
  };
}

const WipeButtonRef = Html.ref("CloudWipeButton", "button");
const WipeInputRef = Html.ref("CloudWipeInput", "input");

export const CloudPaneMessage = UiSchema.TaggedEnum({
  ToggledBackup: { checked: Schema.Boolean },
  ClickedSyncNow: {},
  CompletedSyncNow: {
    synced: Schema.Boolean,
    blocked: Schema.Option(CloudCollectionDisplaySchema),
    whitelist: Schema.Option(CloudCollectionDisplaySchema),
    nowMs: Schema.Number,
  },
  FailedSyncNow: {},
  ClickedOpenWipe: {},
  ClickedCancelWipe: {},
  PressedEscapeInWipe: {},
  UpdatedWipeDraft: { value: Schema.String },
  ClickedConfirmWipe: {},
  CompletedWipe: { pendingCount: Schema.Number },
  FailedWipe: { message: Schema.String },
});

export class SetCloudBackupFlag extends Command.Service<SetCloudBackupFlag>()(
  "xblocker/options/cloud/SetBackupFlag",
  {
    args: { enabled: Schema.Boolean },
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      return ({ enabled }) => storage.writeCloudBackupEnabled(enabled);
    }),
  );
}

export class SyncCloudNow extends Command.Service<SyncCloudNow>()(
  "xblocker/options/cloud/SyncNow",
  {
    mode: "queue",
    success: CloudPaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const cloud = yield* CloudSyncService;
      return () =>
        Effect.gen(function* () {
          const result = yield* cloud.runManual;
          if (result?.outcome.status === "synced") {
            const [blocked, whitelist] = yield* Effect.all([
              cloud.readDisplayState("blocked"),
              cloud.readDisplayState("whitelist"),
            ]);
            return CloudPaneMessage.CompletedSyncNow({
              synced: true,
              blocked: Option.some(toCloudCollectionDisplay(blocked)),
              whitelist: Option.some(toCloudCollectionDisplay(whitelist)),
              nowMs: result.outcome.at,
            });
          }
          const nowMs = yield* Clock.currentTimeMillis;
          return CloudPaneMessage.CompletedSyncNow({
            synced: false,
            blocked: Option.none(),
            whitelist: Option.none(),
            nowMs,
          });
        }).pipe(Effect.catch(() => Effect.succeed(CloudPaneMessage.FailedSyncNow())));
    }),
  );
}

export class WipeCloudData extends Command.Service<WipeCloudData>()(
  "xblocker/options/cloud/WipeData",
  {
    success: CloudPaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const cloud = yield* CloudSyncService;
      return () =>
        cloud.wipeCloud.pipe(
          Effect.match({
            onSuccess: ({ pendingCount }) => CloudPaneMessage.CompletedWipe({ pendingCount }),
            onFailure: (error) => CloudPaneMessage.FailedWipe({ message: error.message }),
          }),
        );
    }),
  );
}

export const CloudPaneLayer = Layer.mergeAll(
  SetCloudBackupFlag.layer,
  SyncCloudNow.layer,
  WipeCloudData.layer,
);

const CloudPaneModelSchema = Schema.Struct({
  configured: Schema.Boolean,
  enabled: Schema.Boolean,
  blocked: CloudCollectionDisplaySchema,
  whitelist: CloudCollectionDisplaySchema,
  syncFailed: Schema.Boolean,
  syncing: Schema.Boolean,
  nowMs: Schema.Number,
  wipeOpen: Schema.Boolean,
  wipeDraft: Schema.String,
  wiping: Schema.Boolean,
  wipeError: Schema.Option(Schema.String),
});

type CloudPaneModel = typeof CloudPaneModelSchema.Type;

function renderCollectionBlock(
  h: Html.H<typeof CloudPaneMessage.Type>,
  params: {
    readonly title: string;
    readonly enabled: boolean;
    readonly syncFailed: boolean;
    readonly block: CloudCollectionDisplay;
    readonly nowMs: number;
  },
) {
  const statusLabel = params.syncFailed ? "Sync failed" : params.enabled ? "On" : "Off";
  const statusState = params.syncFailed ? "error" : params.enabled ? "on" : "off";

  const row = (label: string, value: string, state?: string) =>
    h.div
      .class(
        cx(stylex.props(shellStyles.row, shellStyles.rowMeta), "xb-opt-row", "xb-opt-row-meta"),
      )
      .children(
        h.span.class(cx(stylex.props(shellStyles.rowTitle), "xb-opt-row-title")).children(label),
        h.span
          .class(cx(stylex.props(shellStyles.rowValue), "xb-opt-row-value"))
          .attr("data-state", state)
          .children(value),
      );

  return h.div
    .class("xb-opt-collection")
    .children(
      row(params.title, statusLabel, statusState),
      row(
        "Last synced",
        formatSyncAge(
          params.block.lastSyncAt !== undefined ? { lastSyncAt: params.block.lastSyncAt } : {},
          params.nowMs,
        ),
      ),
      row("Pending actions", String(params.block.pendingCount)),
    );
}

function renderCloudSyncCard(h: Html.H<typeof CloudPaneMessage.Type>, model: CloudPaneModel) {
  return h.div.class(cx(stylex.props(shellStyles.card), "xb-opt-card")).children(
    Switch(h, {
      props: { checked: model.enabled },
      onToggle: ({ checked }) => CloudPaneMessage.ToggledBackup({ checked }),
      view: (parts) =>
        h.label
          .class(cx(stylex.props(shellStyles.row), "xb-opt-row"))
          .children(
            h.span
              .class(cx(stylex.props(shellStyles.rowCopy), "xb-opt-row-copy"))
              .children(
                h.span
                  .class(cx(stylex.props(shellStyles.rowTitle), "xb-opt-row-title"))
                  .children("Back up blocked list and whitelist"),
                h.span
                  .class(cx(stylex.props(shellStyles.rowCaption), "xb-opt-row-caption"))
                  .children("One switch mirrors both lists to your Convex project."),
              ),
            parts
              .root(
                h.button
                  .class(cx(stylex.props(shellStyles.switchInput), "xb-opt-switch"))
                  .attr("aria-label", "Back up blocked list and whitelist"),
              )
              .children(parts.thumb(h.span.class("xb-opt-switch-thumb"))),
          ),
    }),
    renderCollectionBlock(h, {
      title: "Blocked list",
      enabled: model.enabled,
      syncFailed: model.syncFailed,
      block: model.blocked,
      nowMs: model.nowMs,
    }),
    renderCollectionBlock(h, {
      title: "Whitelist",
      enabled: model.enabled,
      syncFailed: model.syncFailed,
      block: model.whitelist,
      nowMs: model.nowMs,
    }),
    h.div.class(cx(stylex.props(shellStyles.row, shellStyles.rowLast), "xb-opt-row")).children(
      Button(h, {
        props: { disabled: model.syncing },
        onPress: CloudPaneMessage.ClickedSyncNow(),
      })
        .class(cx(stylex.props(tableStyles.btn, tableStyles.btnSecondary), "xb-opt-btn"))
        .attr("data-variant", "secondary")
        .style({ minWidth: "96px" })
        .children(model.syncing ? "Syncing…" : "Sync now"),
    ),
  );
}

function renderCloudDangerCard(h: Html.H<typeof CloudPaneMessage.Type>, model: CloudPaneModel) {
  const confirmReady = !model.wiping && model.wipeDraft.trim().toUpperCase() === WIPE_CONFIRM_WORD;

  return h.div
    .class(
      cx(
        stylex.props(shellStyles.card, shellStyles.cardNext, shellStyles.cardDanger),
        "xb-opt-card",
      ),
    )
    .attr("data-danger", "true")
    .children(
      h.div
        .class(cx(stylex.props(shellStyles.cardHeader), "xb-opt-card-header"))
        .children(
          h.h2
            .class(cx(stylex.props(shellStyles.cardHeaderH2, shellStyles.cardHeaderH2Danger)))
            .children("Danger zone"),
        ),
      h.p
        .class(cx(stylex.props(shellStyles.dangerBody), "xb-opt-danger-body"))
        .children(
          "Permanently delete every account this owner has synced to the cloud. This cannot be undone and does not touch your local block/mute list or your cloud-mirrored whitelist. Turns cloud backup off.",
        ),
      h.div.class(cx(stylex.props(shellStyles.dangerActions), "xb-opt-danger-actions")).children(
        Button(h, { onPress: CloudPaneMessage.ClickedOpenWipe() })
          .ref(WipeButtonRef)
          .class(cx(stylex.props(tableStyles.btn, tableStyles.btnDanger), "xb-opt-btn"))
          .attrs({
            "data-variant": "danger",
            "aria-expanded": String(model.wipeOpen),
          })
          .children("Wipe cloud data"),
      ),
      h.div
        .class(cx(stylex.props(shellStyles.wipePanel), "xb-opt-wipe-panel"))
        .attrs({
          "data-open": String(model.wipeOpen),
          inert: model.wipeOpen ? undefined : "",
        })
        .on("keydown", (event) =>
          event.key === "Escape" ? CloudPaneMessage.PressedEscapeInWipe() : undefined,
        )
        .children(
          h.p
            .class(cx(stylex.props(tableStyles.fieldCaption), "xb-opt-field-caption"))
            .children(`Type ${WIPE_CONFIRM_WORD} to confirm.`),
          h.div.class(cx(stylex.props(shellStyles.wipeRow), "xb-opt-wipe-row")).children(
            Input(h, {
              element: h.input.ref(WipeInputRef),
              props: { value: model.wipeDraft },
              onUpdate: ({ value }) => CloudPaneMessage.UpdatedWipeDraft({ value }),
            })
              .class(cx(stylex.props(tableStyles.input), "xb-opt-input"))
              .attr("aria-label", "Type WIPE to confirm"),
            Button(h, {
              props: { disabled: model.wiping },
              onPress: CloudPaneMessage.ClickedCancelWipe(),
            })
              .class(cx(stylex.props(tableStyles.btn, tableStyles.btnSecondary), "xb-opt-btn"))
              .attr("data-variant", "secondary")
              .children("Cancel"),
            Button(h, {
              props: { disabled: !confirmReady },
              onPress: CloudPaneMessage.ClickedConfirmWipe(),
            })
              .class(cx(stylex.props(tableStyles.btn, tableStyles.btnDanger), "xb-opt-btn"))
              .attr("data-variant", "danger")
              .children("Confirm wipe"),
          ),
          h.p
            .class(
              cx(
                stylex.props(tableStyles.fieldCaption, tableStyles.fieldCaptionDanger),
                "xb-opt-field-caption",
              ),
            )
            .attrs({
              hidden: Option.isNone(model.wipeError) ? "" : undefined,
              "data-tone": Option.isSome(model.wipeError) ? "danger" : undefined,
            })
            .children(Option.getOrElse(model.wipeError, () => "")),
        ),
    );
}

export const CloudPane = Html.component({
  name: "CloudPane",
  props: Schema.Struct({
    configured: Schema.Boolean,
    initialEnabled: Schema.Boolean,
    initialBlocked: CloudCollectionDisplaySchema,
    initialWhitelist: CloudCollectionDisplaySchema,
    nowMs: Schema.Number,
  }),
  model: CloudPaneModelSchema,
  message: CloudPaneMessage,
}).make({
  init: ($) =>
    $.set({
      configured: $.props.configured,
      enabled: $.props.initialEnabled,
      blocked: $.props.initialBlocked,
      whitelist: $.props.initialWhitelist,
      syncFailed: false,
      syncing: false,
      nowMs: $.props.nowMs,
      wipeOpen: false,
      wipeDraft: "",
      wiping: false,
      wipeError: Option.none(),
    }),
  update: ($, message) =>
    CloudPaneMessage.match(message, {
      ToggledBackup: ({ checked }) =>
        $.evolve({ enabled: checked, syncFailed: false }).run(
          SetCloudBackupFlag.make({ enabled: checked }),
        ),
      ClickedSyncNow: () =>
        $.model.syncing ? $.model : $.evolve({ syncing: true }).run(SyncCloudNow.make()),
      CompletedSyncNow: ({ synced, blocked: maybeBlocked, whitelist: maybeWhitelist, nowMs }) =>
        $.evolve({
          syncing: false,
          syncFailed: false,
          nowMs,
          blocked: synced && Option.isSome(maybeBlocked) ? maybeBlocked.value : $.model.blocked,
          whitelist:
            synced && Option.isSome(maybeWhitelist) ? maybeWhitelist.value : $.model.whitelist,
        }),
      FailedSyncNow: () => $.evolve({ syncing: false, syncFailed: true }),
      ClickedOpenWipe: () =>
        $.evolve({ wipeOpen: true, wipeError: Option.none() }).run(
          HtmlCommand.focus(WipeInputRef, () => Component.noop),
        ),
      ClickedCancelWipe: () =>
        $.evolve({ wipeOpen: false, wipeDraft: "", wipeError: Option.none() }).run(
          HtmlCommand.focus(WipeButtonRef, () => Component.noop),
        ),
      PressedEscapeInWipe: () =>
        $.model.wiping
          ? $.model
          : $.evolve({ wipeOpen: false, wipeDraft: "", wipeError: Option.none() }).run(
              HtmlCommand.focus(WipeButtonRef, () => Component.noop),
            ),
      UpdatedWipeDraft: ({ value }) => $.evolve({ wipeDraft: value }),
      ClickedConfirmWipe: () =>
        $.evolve({ wiping: true, wipeError: Option.none() }).run(WipeCloudData.make()),
      CompletedWipe: ({ pendingCount }) =>
        $.evolve({
          enabled: false,
          wiping: false,
          wipeOpen: false,
          wipeDraft: "",
          wipeError: Option.none(),
          syncFailed: false,
          blocked: { pendingCount },
        }),
      FailedWipe: ({ message: errorMessage }) =>
        $.evolve({
          wiping: false,
          wipeError: Option.some(`Wipe failed: ${errorMessage}`),
        }),
    }),
  view: (h, model) => {
    const header = h.div
      .class(cx(stylex.props(shellStyles.paneHeader), "xb-opt-pane-header"))
      .children(
        h.h1.class(cx(stylex.props(shellStyles.paneHeaderH1))).children("Cloud backup"),
        h.p.class(cx(stylex.props(shellStyles.paneHeaderP))).children(PANE_DESC),
      );

    if (!model.configured) {
      return h.div
        .class(cx(stylex.props(shellStyles.paneForm), "xb-opt-pane-form"))
        .children(
          header,
          h.div
            .class(cx(stylex.props(shellStyles.empty), "xb-opt-empty"))
            .children(
              h.p("Cloud backup isn't configured for this build."),
              h.p
                .class(cx(stylex.props(tableStyles.fieldCaption), "xb-opt-field-caption"))
                .children("Neither your blocked list nor your whitelist is syncing."),
            ),
        );
    }

    return h.div
      .class(cx(stylex.props(shellStyles.paneForm), "xb-opt-pane-form"))
      .children(header, renderCloudSyncCard(h, model), renderCloudDangerCard(h, model));
  },
});
