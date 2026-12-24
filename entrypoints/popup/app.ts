import { Command, Subscription, UiSchema, UiStruct } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Button, Switch } from "@effect/ui-kit";
import * as stylex from "@stylexjs/stylex";
import { Effect, Exit, Layer, Queue, Schema, Stream } from "effect";

import { CloudSyncService } from "../lib/cloud-sync-service";
import { cx } from "../lib/cx";
import { LiveNumberMount } from "../lib/live-number-mount";
import { SettingsSchema, StorageService } from "../lib/storage-service";
import { renderUiIcon } from "../lib/ui-icons";
import { popupStyles as styles } from "./popup.stylex";

export type SyncRowState = "error" | "idle" | "off" | "syncing" | "unconfigured";

export const SyncRowStateSchema = Schema.Literals([
  "error",
  "idle",
  "off",
  "syncing",
  "unconfigured",
]);

export const PopupPropsSchema = Schema.Struct({
  blocked: Schema.Number,
  muted: Schema.Number,
  whitelistCount: Schema.Number,
  cloudBackupEnabled: Schema.Boolean,
  settings: SettingsSchema,
});

export type PopupProps = typeof PopupPropsSchema.Type;

export const PopupMessage = UiSchema.TaggedEnum({
  ReceivedBlockedStats: { blocked: Schema.Number, muted: Schema.Number },
  ReceivedWhitelistCount: { count: Schema.Number },
  ToggledProtectWhitelist: { checked: Schema.Boolean },
  ToggledConfirmDestructive: { checked: Schema.Boolean },
  ClickedManualSync: {},
  CompletedManualSync: { state: SyncRowStateSchema, detail: Schema.String },
  SkippedManualSync: {},
  FailedManualSync: {},
  ResolvedAutoUnconfigured: {},
  ResolvedAutoOff: {},
  StartedAutoSync: {},
  CompletedAutoSync: { state: SyncRowStateSchema, detail: Schema.String },
  FailedAutoSync: {},
  ClickedOpenSettings: {},
});

export class SavePopupSettings extends Command.Service<SavePopupSettings>()(
  "xblocker/popup/SaveSettings",
  {
    args: { settings: SettingsSchema },
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      return ({ settings }) => storage.writeSettings(settings);
    }),
  );
}

export class OpenOptionsPage extends Command.Service<OpenOptionsPage>()(
  "xblocker/popup/OpenOptionsPage",
  {},
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sync(() => {
        void chrome.runtime.openOptionsPage?.();
      }),
    ),
  );
}

export class RunManualSync extends Command.Service<RunManualSync>()(
  "xblocker/popup/RunManualSync",
  {
    mode: "queue",
    success: PopupMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const cloud = yield* CloudSyncService;
      return () =>
        cloud.runManual.pipe(
          Effect.match({
            onSuccess: (result) =>
              result
                ? PopupMessage.CompletedManualSync({
                    state: result.state,
                    detail: result.detail,
                  })
                : PopupMessage.SkippedManualSync(),
            onFailure: () => PopupMessage.FailedManualSync(),
          }),
        );
    }),
  );
}

export class RunAutoSync extends Command.Service<RunAutoSync>()("xblocker/popup/RunAutoSync", {
  args: { cloudBackupEnabled: Schema.Boolean },
  stream: true,
  mode: "switch",
  success: PopupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const cloud = yield* CloudSyncService;
      return ({ cloudBackupEnabled }) =>
        Stream.callback<typeof PopupMessage.Type>((queue) =>
          Effect.forkScoped(
            Effect.gen(function* () {
              const configured = yield* cloud.isBuildConfigured;
              if (!configured) {
                Queue.offerUnsafe(queue, PopupMessage.ResolvedAutoUnconfigured());
                Queue.endUnsafe(queue);
                return;
              }
              if (!cloudBackupEnabled) {
                Queue.offerUnsafe(queue, PopupMessage.ResolvedAutoOff());
                Queue.endUnsafe(queue);
                return;
              }
              const exit = yield* Effect.exit(
                cloud.runAutoOnOpen(true, {
                  onSyncStart: () => {
                    Queue.offerUnsafe(queue, PopupMessage.StartedAutoSync());
                  },
                }),
              );
              if (Exit.isSuccess(exit)) {
                Queue.offerUnsafe(
                  queue,
                  PopupMessage.CompletedAutoSync({
                    state: exit.value.state,
                    detail: exit.value.detail,
                  }),
                );
              } else {
                Queue.offerUnsafe(queue, PopupMessage.FailedAutoSync());
              }
              Queue.endUnsafe(queue);
            }),
          ),
        );
    }),
  );
}

export const PopupCommandLayers = Layer.mergeAll(
  SavePopupSettings.layer,
  OpenOptionsPage.layer,
  RunManualSync.layer,
  RunAutoSync.layer,
);

export const SyncPhase = UiSchema.TaggedEnum({
  Unconfigured: {},
  Off: {},
  Idle: { detail: Schema.String },
  Syncing: { manual: Schema.Boolean },
  Error: {},
});
export type SyncPhase = typeof SyncPhase.Type;

const STATIC_SYNC_PHASES: globalThis.Record<Exclude<SyncRowState, "idle">, SyncPhase> = {
  unconfigured: SyncPhase.Unconfigured(),
  off: SyncPhase.Off(),
  syncing: SyncPhase.Syncing({ manual: false }),
  error: SyncPhase.Error(),
};

function syncPhaseForRowState(state: SyncRowState, detail: string): SyncPhase {
  return state === "idle" ? SyncPhase.Idle({ detail }) : STATIC_SYNC_PHASES[state];
}

const PopupModelSchema = Schema.Struct({
  blocked: Schema.Number,
  muted: Schema.Number,
  whitelistCount: Schema.Number,
  settings: SettingsSchema,
  syncPhase: SyncPhase,
  idleDetail: Schema.String,
});

const PopupDef = Html.component({
  name: "PopupApp",
  props: PopupPropsSchema,
  model: PopupModelSchema,
  message: PopupMessage,
});

const STAT_TICK_STYLES = {
  danger: styles.statTickDanger,
  warning: styles.statTickWarning,
  success: styles.statTickSuccess,
} as const;

function renderStatCell(
  h: Html.H<typeof PopupMessage.Type>,
  label: string,
  tone: "danger" | "success" | "warning",
  value: number,
  hero: boolean,
) {
  const tickToneStyle = STAT_TICK_STYLES[tone];

  return h.div
    .class(
      cx(stylex.props(styles.card, styles.statCell, hero && styles.statCellHero), "xb-stat-cell"),
    )
    .attrs({ role: "group", "aria-label": label })
    .children(
      h.span
        .class(cx(stylex.props(styles.statValue, hero && styles.statValueHero), "xb-stat-value"))
        .onMount(LiveNumberMount({ value })),
      h.span
        .class(cx(stylex.props(styles.statTick, tickToneStyle), "xb-stat-tick"))
        .attr("data-tone", tone),
      h.span
        .class(cx(stylex.props(styles.statLabel, hero && styles.statLabelHero), "xb-stat-label"))
        .children(label),
    );
}

function renderToggleRow(
  h: Html.H<typeof PopupMessage.Type>,
  title: string,
  caption: string,
  checked: boolean,
  onToggle: (checked: boolean) => typeof PopupMessage.Type,
) {
  return Switch(h, {
    props: { checked },
    onToggle: (event) => onToggle(event.checked),
    view: (parts) =>
      h.label
        .class(cx(stylex.props(styles.toggleRow), "xb-toggle-row"))
        .children(
          h.span
            .class(cx(stylex.props(styles.toggleCopy), "xb-toggle-copy"))
            .children(
              h.span.class(cx(stylex.props(styles.toggleTitle), "xb-toggle-title")).children(title),
              h.span
                .class(cx(stylex.props(styles.toggleCaption), "xb-toggle-caption"))
                .children(caption),
            ),
          parts
            .root(
              h.button
                .class(cx(stylex.props(styles.switchInput), "xb-switch"))
                .attr("aria-label", title),
            )
            .children(parts.thumb(h.span.class("xb-switch-thumb"))),
        ),
  });
}

function renderSyncActionButton(h: Html.H<typeof PopupMessage.Type>, busy: boolean) {
  return Button(h, {
    props: { disabled: busy },
    onPress: PopupMessage.ClickedManualSync(),
  })
    .key("sync-button")
    .class(cx(stylex.props(styles.syncButton), "xb-sync-button"))
    .children(
      renderUiIcon(h, "loading", 12).style({ display: busy ? "block" : "none" }),
      h.span(busy ? "Syncing…" : "Sync now"),
    );
}

function renderSyncRow(h: Html.H<typeof PopupMessage.Type>, syncPhase: SyncPhase) {
  const display = SyncPhase.match(syncPhase, {
    Unconfigured: () => ({
      state: "unconfigured" as const,
      title: "Cloud backup",
      detail: "Not configured for this build.",
      actionContent: h.span
        .class(cx(stylex.props(styles.syncNote), "xb-sync-note"))
        .children("Not configured"),
    }),
    Off: () => ({
      state: "off" as const,
      title: "Backup off",
      detail: "Lists stay on this device.",
      actionContent: Button(h, { onPress: PopupMessage.ClickedOpenSettings() })
        .key("turn-on-link")
        .class(cx(stylex.props(styles.ghostLink), "xb-ghost-link"))
        .children("Turn on in settings"),
    }),
    Idle: ({ detail }) => ({
      state: "idle" as const,
      title: "Backup on",
      detail,
      actionContent: renderSyncActionButton(h, false),
    }),
    Syncing: () => ({
      state: "syncing" as const,
      title: "Backup on",
      detail: "Syncing…",
      actionContent: renderSyncActionButton(h, true),
    }),
    Error: () => ({
      state: "error" as const,
      title: "Backup on",
      detail: "Sync failed. Try again.",
      actionContent: renderSyncActionButton(h, false),
    }),
  });

  return h.div
    .class(cx(stylex.props(styles.card, styles.syncRow), "xb-region", "xb-sync-row"))
    .children(
      h.div.class(cx(stylex.props(styles.syncLeft), "xb-sync-left")).children(
        h.span.class(cx(stylex.props(styles.telltale), "xb-telltale")).attrs({
          "aria-hidden": "true",
          "data-state": display.state,
        }),
        h.div
          .class(cx(stylex.props(styles.syncCopy), "xb-sync-copy"))
          .attrs({ "aria-live": "polite", "aria-atomic": "true" })
          .children(
            h.span
              .class(cx(stylex.props(styles.syncTitle), "xb-sync-title"))
              .children(display.title),
            h.span
              .class(cx(stylex.props(styles.syncDetail), "xb-sync-detail"))
              .children(display.detail),
          ),
      ),
      h.div
        .class(cx(stylex.props(styles.syncAction), "xb-sync-action"))
        .children(display.actionContent),
    );
}

export const PopupApp = PopupDef.make({
  init: ($) =>
    $.set({
      blocked: $.props.blocked,
      muted: $.props.muted,
      whitelistCount: $.props.whitelistCount,
      settings: $.props.settings,
      syncPhase: $.props.cloudBackupEnabled
        ? SyncPhase.Idle({ detail: "Never synced." })
        : SyncPhase.Off(),
      idleDetail: "Never synced.",
    }).run(RunAutoSync.make({ cloudBackupEnabled: $.props.cloudBackupEnabled })),
  update: ($, message) => {
    const manualSyncing = SyncPhase.is("Syncing")($.model.syncPhase) && $.model.syncPhase.manual;

    return PopupMessage.match(message, {
      ReceivedBlockedStats: ({ blocked, muted }) => $.evolve({ blocked, muted }),
      ReceivedWhitelistCount: ({ count }) => $.evolve({ whitelistCount: count }),
      ToggledProtectWhitelist: ({ checked }) => {
        const nextSettings = UiStruct.evolve($.model.settings, { protectWhitelist: checked });
        return $.evolve({ settings: nextSettings }).run(
          SavePopupSettings.make({ settings: nextSettings }),
        );
      },
      ToggledConfirmDestructive: ({ checked }) => {
        const nextSettings = UiStruct.evolve($.model.settings, {
          confirmDestructiveActions: checked,
        });
        return $.evolve({ settings: nextSettings }).run(
          SavePopupSettings.make({ settings: nextSettings }),
        );
      },
      ClickedManualSync: () =>
        manualSyncing
          ? $.model
          : $.evolve({ syncPhase: SyncPhase.Syncing({ manual: true }) }).run(RunManualSync.make()),
      CompletedManualSync: ({ state, detail }) =>
        $.evolve({
          syncPhase: syncPhaseForRowState(state, detail),
          idleDetail: detail,
        }),
      SkippedManualSync: () =>
        $.evolve({
          syncPhase: SyncPhase.Idle({ detail: $.model.idleDetail }),
        }),
      FailedManualSync: () =>
        $.evolve({
          syncPhase: SyncPhase.Error(),
        }),
      ResolvedAutoUnconfigured: () =>
        manualSyncing ? $.model : $.evolve({ syncPhase: SyncPhase.Unconfigured() }),
      ResolvedAutoOff: () => (manualSyncing ? $.model : $.evolve({ syncPhase: SyncPhase.Off() })),
      StartedAutoSync: () =>
        manualSyncing ? $.model : $.evolve({ syncPhase: SyncPhase.Syncing({ manual: false }) }),
      CompletedAutoSync: ({ state, detail }) =>
        manualSyncing || state === "syncing"
          ? $.model
          : $.evolve({ syncPhase: syncPhaseForRowState(state, detail), idleDetail: detail }),
      FailedAutoSync: () => (manualSyncing ? $.model : $.evolve({ syncPhase: SyncPhase.Error() })),
      ClickedOpenSettings: () => $.set($.model).run(OpenOptionsPage.make()),
    });
  },
  subscriptions: () => [
    Subscription.make(
      "blocked-stats",
      Stream.unwrap(Effect.map(StorageService, (storage) => storage.watchBlockedStats)).pipe(
        Stream.map((stats) =>
          PopupMessage.ReceivedBlockedStats({ blocked: stats.blocked, muted: stats.muted }),
        ),
      ),
    ),
    Subscription.make(
      "whitelist-count",
      Stream.unwrap(Effect.map(StorageService, (storage) => storage.watchWhitelistCount)).pipe(
        Stream.map((count) => PopupMessage.ReceivedWhitelistCount({ count })),
      ),
    ),
  ],
  view: (h, model) =>
    h.div
      .class(cx(stylex.props(styles.popup), "xb-popup"))
      .attr("data-xb-surface", "popup")
      .children(
        h.header
          .class(cx(stylex.props(styles.header), "xb-region", "xb-header"))
          .children(
            h.div
              .class(cx(stylex.props(styles.brand), "xb-brand"))
              .children(
                h.span
                  .class(cx(stylex.props(styles.brandMark), "xb-brand-mark"))
                  .children(renderUiIcon(h, "shield", 16)),
                h.h1.class(cx(stylex.props(styles.title))).children("XBlocker"),
              ),
            h.div
              .class(cx(stylex.props(styles.status), "xb-status"))
              .children(
                h.span
                  .class(cx(stylex.props(styles.statusDot), "xb-status-dot"))
                  .attr("aria-hidden", "true"),
                h.span("Protecting x.com"),
              ),
          ),
        h.main.class(cx(stylex.props(styles.popupMain), "xb-popup-main")).children(
          h.div
            .class(cx(stylex.props(styles.statStrip), "xb-region", "xb-stat-strip"))
            .children(
              renderStatCell(h, "Blocked", "danger", model.blocked, true),
              renderStatCell(h, "Muted", "warning", model.muted, false),
              renderStatCell(h, "Whitelisted", "success", model.whitelistCount, false),
            ),
          h.div
            .class(cx(stylex.props(styles.card, styles.toggles), "xb-region", "xb-toggles"))
            .children(
              renderToggleRow(
                h,
                "Protect whitelist",
                "Whitelisted handles are skipped during bulk actions.",
                model.settings.protectWhitelist,
                (checked) => PopupMessage.ToggledProtectWhitelist({ checked }),
              ),
              renderToggleRow(
                h,
                "Confirm destructive actions",
                "Ask before removing whitelist entries.",
                model.settings.confirmDestructiveActions,
                (checked) => PopupMessage.ToggledConfirmDestructive({ checked }),
              ),
            ),
          renderSyncRow(h, model.syncPhase),
        ),
        h.footer.class(cx(stylex.props(styles.footer), "xb-footer")).children(
          Button(h, { onPress: PopupMessage.ClickedOpenSettings() })
            .class(cx(stylex.props(styles.footerButton), "xb-footer-button"))
            .children(
              h.span.class(cx(stylex.props(styles.footerLabel))).children(
                h.span
                  .class(cx(stylex.props(styles.footerIcon)))
                  .attr("aria-hidden", "true")
                  .children(renderUiIcon(h, "settings", 15)),
                "Open settings",
              ),
              h.span
                .class(cx(stylex.props(styles.footerChevron), "xb-footer-chevron"))
                .attr("aria-hidden", "true")
                .children("›"),
            ),
        ),
      ),
});
