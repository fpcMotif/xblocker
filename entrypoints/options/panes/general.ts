import { Command, Subscription, UiSchema, UiStruct } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Input, Switch } from "@effect/ui-kit";
import * as stylex from "@stylexjs/stylex";
import { Effect, Schema, Stream } from "effect";

import { clampMaxReplies, MAX_REPLIES_LIMIT } from "../../../packages/storage/settings";
import { cx } from "../../lib/cx";
import { SettingsSchema, StorageService } from "../../lib/storage-service";
import { optionsShellStyles as styles } from "../options-shell.stylex";

const BooleanSettingKeySchema = Schema.Literals([
  "protectWhitelist",
  "protectThreadAuthor",
  "protectResearchLinks",
  "confirmDestructiveActions",
  "keyboardMode",
  "autoBlockSpam",
]);

type BooleanSettingKey = typeof BooleanSettingKeySchema.Type;

const SWITCH_ROWS: ReadonlyArray<{
  readonly key: BooleanSettingKey;
  readonly label: string;
  readonly caption: string;
}> = [
  {
    key: "protectWhitelist",
    label: "Protect whitelist",
    caption: "Whitelisted handles are skipped during bulk actions.",
  },
  {
    key: "protectThreadAuthor",
    label: "Protect thread author",
    caption: "Thread author replies are skipped during bulk actions.",
  },
  {
    key: "protectResearchLinks",
    label: "Protect arXiv and GitHub posters",
    caption: "Replies containing links to arxiv.org or github.com are skipped during bulk actions.",
  },
  {
    key: "confirmDestructiveActions",
    label: "Confirm destructive actions",
    caption: "Ask before removing whitelist entries.",
  },
  {
    key: "keyboardMode",
    label: "Keyboard mode",
    caption: "Reserved for upcoming j/k navigation in the reply rail.",
  },
  {
    key: "autoBlockSpam",
    label: "Auto-block spam replies (Bot Sentry)",
    caption:
      "Off by default. Blocks replies that match known spam and bot patterns. A block is hard to reverse, so review the blocked log after you turn this on.",
  },
];

export const GeneralMessage = UiSchema.TaggedEnum({
  ToggledSetting: { key: BooleanSettingKeySchema, checked: Schema.Boolean },
  UpdatedMaxReplies: { raw: Schema.String },
  SyncedExternalSettings: { settings: SettingsSchema },
});

export class SaveGeneralSettings extends Command.Service<SaveGeneralSettings>()(
  "xblocker/options/general/SaveSettings",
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

export const GeneralPaneLayer = SaveGeneralSettings.layer;

export const GeneralPane = Html.component({
  name: "GeneralPane",
  props: Schema.Struct({ initialSettings: SettingsSchema }),
  model: Schema.Struct({ settings: SettingsSchema }),
  message: GeneralMessage,
}).make({
  init: ($) => $.set({ settings: $.props.initialSettings }),
  update: ($, message) =>
    GeneralMessage.match(message, {
      ToggledSetting: ({ key, checked }) => {
        const nextSettings = UiStruct.evolve($.model.settings, {
          [key]: checked,
        } as globalThis.Partial<globalThis.Record<BooleanSettingKey, boolean>>);
        return $.evolve({ settings: nextSettings }).run(
          SaveGeneralSettings.make({ settings: nextSettings }),
        );
      },
      UpdatedMaxReplies: ({ raw }) => {
        const clamped = clampMaxReplies(raw);
        const nextSettings = UiStruct.evolve($.model.settings, { maxReplies: clamped });
        return $.evolve({ settings: nextSettings }).run(
          SaveGeneralSettings.make({ settings: nextSettings }),
        );
      },
      SyncedExternalSettings: ({ settings }) => $.evolve({ settings }),
    }),
  subscriptions: () => [
    Subscription.make(
      "general-settings-watch",
      Stream.unwrap(Effect.map(StorageService, (storage) => storage.watchSettings)).pipe(
        Stream.map((settings) => GeneralMessage.SyncedExternalSettings({ settings })),
      ),
    ),
  ],
  view: (h, { settings }) =>
    h.div.class(cx(stylex.props(styles.paneForm), "xb-opt-pane-form")).children(
      h.div
        .class(cx(stylex.props(styles.paneHeader), "xb-opt-pane-header"))
        .children(
          h.h1.class(cx(stylex.props(styles.paneHeaderH1))).children("General"),
          h.p
            .class(cx(stylex.props(styles.paneHeaderP)))
            .children("Core behavior for block and mute runs from the reply rail."),
        ),
      h.div.class(cx(stylex.props(styles.card), "xb-opt-card")).children(
        ...SWITCH_ROWS.map((row) =>
          Switch(h, {
            props: { checked: settings[row.key] },
            onToggle: ({ checked }) => GeneralMessage.ToggledSetting({ key: row.key, checked }),
            view: (parts) =>
              h.label
                .key(row.key)
                .class(cx(stylex.props(styles.row), "xb-opt-row"))
                .children(
                  h.span
                    .class(cx(stylex.props(styles.rowCopy), "xb-opt-row-copy"))
                    .children(
                      h.span
                        .class(cx(stylex.props(styles.rowTitle), "xb-opt-row-title"))
                        .children(row.label),
                      h.span
                        .class(cx(stylex.props(styles.rowCaption), "xb-opt-row-caption"))
                        .children(row.caption),
                    ),
                  parts
                    .root(
                      h.button
                        .class(cx(stylex.props(styles.switchInput), "xb-opt-switch"))
                        .attr("aria-label", row.label),
                    )
                    .children(parts.thumb(h.span.class("xb-opt-switch-thumb"))),
                ),
          }),
        ),
      ),
      h.div.class(cx(stylex.props(styles.card, styles.cardNext), "xb-opt-card")).children(
        h.div.class(cx(stylex.props(styles.row, styles.rowLast), "xb-opt-row")).children(
          h.span
            .class(cx(stylex.props(styles.rowCopy), "xb-opt-row-copy"))
            .children(
              h.span
                .class(cx(stylex.props(styles.rowTitle), "xb-opt-row-title"))
                .children("Max replies per run"),
              h.span
                .class(cx(stylex.props(styles.rowCaption), "xb-opt-row-caption"))
                .children(`Cap on accounts processed per bulk action, 1–${MAX_REPLIES_LIMIT}.`),
            ),
          h.div.class(cx(stylex.props(styles.sliderRow), "xb-opt-slider-row")).children(
            h.input
              .class(cx(stylex.props(styles.slider), "xb-opt-slider"))
              .attrs({
                type: "range",
                min: "1",
                max: String(MAX_REPLIES_LIMIT),
                "aria-label": "Max replies per run (slider)",
              })
              .value(String(settings.maxReplies))
              .on("input", ({ value }) => GeneralMessage.UpdatedMaxReplies({ raw: value })),
            Input(h, { props: { value: String(settings.maxReplies) } })
              .class(cx(stylex.props(styles.numberInput), "xb-opt-number"))
              .attrs({
                type: "number",
                min: "1",
                max: String(MAX_REPLIES_LIMIT),
                "aria-label": "Max replies per run",
              })
              .on("change", ({ value }) => GeneralMessage.UpdatedMaxReplies({ raw: value })),
          ),
        ),
      ),
    ),
});
