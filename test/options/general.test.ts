import { Component } from "@effect/ui";
import { describe, expect, test } from "bun:test";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Story, TestHost } from "@effect/ui/testing";
import { Effect, Layer } from "effect";

import {
  GeneralMessage,
  GeneralPane,
  GeneralPaneLayer,
  SaveGeneralSettings,
} from "../../entrypoints/options/panes/general.ts";
import { DEFAULT_SETTINGS, MAX_REPLIES_LIMIT } from "../../packages/storage/settings.ts";
import { makeFakeStorageService } from "../helpers/service-fakes.ts";

describe("GeneralPane", () => {
  test("OG-01 Story toggles settings and clamps maxReplies cleanly", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const story = yield* Story.make(GeneralPane, {
          initialSettings: { ...DEFAULT_SETTINGS },
        });

        expect(story.subscriptions).toEqual(["general-settings-watch"]);

        story.send(GeneralMessage.ToggledSetting({ key: "protectWhitelist", checked: false }));
        story.expectExact(SaveGeneralSettings);
        expect(story.pending[0]?.command.args).toEqual({
          settings: { ...DEFAULT_SETTINGS, protectWhitelist: false },
        });
        story.resolve(SaveGeneralSettings, Component.noop);

        story.send(GeneralMessage.UpdatedMaxReplies({ raw: "0" }));
        story.expectExact(SaveGeneralSettings);
        expect(story.model.settings.maxReplies).toBe(1);
        story.resolve(SaveGeneralSettings, Component.noop);

        story.send(GeneralMessage.UpdatedMaxReplies({ raw: String(MAX_REPLIES_LIMIT + 50) }));
        story.expectExact(SaveGeneralSettings);
        expect(story.model.settings.maxReplies).toBe(MAX_REPLIES_LIMIT);
        story.resolve(SaveGeneralSettings, Component.noop);

        const external = { ...DEFAULT_SETTINGS, keyboardMode: true, maxReplies: 42 };
        story.send(GeneralMessage.SyncedExternalSettings({ settings: external }));
        expect(story.model.settings).toEqual(external);
      }).pipe(Effect.scoped),
    );
  });

  test("OG-02 HtmlPlay toggles switches, updates maxReplies via inputs, and syncs external watch changes", async () => {
    const fakeStorage = makeFakeStorageService({
      initialSettings: { ...DEFAULT_SETTINGS, autoBlockSpam: false },
    });
    const appLayer = Layer.provideMerge(
      GeneralPaneLayer,
      Layer.mergeAll(fakeStorage.layer, TestHost.layer()),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(GeneralPane, {
          initialSettings: { ...DEFAULT_SETTINGS, autoBlockSpam: false },
        });

        const protectSwitch = HtmlLocator.role("switch", { name: "Protect whitelist" });
        const botSentrySwitch = HtmlLocator.role("switch", {
          name: "Auto-block spam replies (Bot Sentry)",
        });
        const numberInput = HtmlLocator.role("spinbutton", { name: "Max replies per run" });
        const sliderInput = HtmlLocator.role("slider", { name: "Max replies per run (slider)" });

        yield* play.expect(protectSwitch).toHaveAttributes({ "aria-checked": "true" });
        yield* play.expect(botSentrySwitch).toHaveAttributes({ "aria-checked": "false" });
        expect(fakeStorage.settingsListenerCount()).toBe(1);

        yield* play.click(botSentrySwitch);
        yield* play.expect(botSentrySwitch).toHaveAttributes({ "aria-checked": "true" });
        expect(fakeStorage.state.settings.autoBlockSpam).toBe(true);

        yield* play.change(numberInput, "999");
        yield* play.expect(numberInput).toHaveValue(String(MAX_REPLIES_LIMIT));
        expect(fakeStorage.state.settings.maxReplies).toBe(MAX_REPLIES_LIMIT);

        yield* play.type(sliderInput, "25");
        yield* play.expect(numberInput).toHaveValue("25");
        expect(fakeStorage.state.settings.maxReplies).toBe(25);

        fakeStorage.emitSettings({ ...DEFAULT_SETTINGS, keyboardMode: true, maxReplies: 17 });
        yield* play.expect(HtmlLocator.role("switch", { name: "Keyboard mode" })).toHaveAttributes({
          "aria-checked": "true",
        });
        yield* play.expect(numberInput).toHaveValue("17");
      }).pipe(Effect.scoped, Effect.provide(appLayer)),
    );

    expect(fakeStorage.settingsListenerCount()).toBe(0);
  });
});
