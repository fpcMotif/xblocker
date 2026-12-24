import { Component } from "@effect/ui";
import { HtmlCommand } from "@effect/ui/html";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { describe, expect, test } from "bun:test";
import { Locator, Story, TestHost } from "@effect/ui/testing";
import { Effect, Layer, Option } from "effect";

import {
  CloudPane,
  CloudPaneLayer,
  CloudPaneMessage,
  formatSyncAge,
  SetCloudBackupFlag,
  SyncCloudNow,
  WIPE_CONFIRM_WORD,
  WipeCloudData,
} from "../../entrypoints/options/panes/cloud.ts";
import {
  makeFakeCloudSyncService,
  makeFakeStorageService,
  makeNoopHtmlHostLayer,
} from "../helpers/service-fakes.ts";

describe("CloudPane Story", () => {
  test("OC-01 formats sync ages and enforces exhaust/sync/wipe state transitions", async () => {
    expect(formatSyncAge({}, 10_000)).toBe("Never synced.");
    expect(formatSyncAge({ lastSyncAt: 9_000 }, 10_000)).toBe("Synced just now.");

    await Effect.runPromise(
      Effect.gen(function* () {
        const story = yield* Story.make(CloudPane, {
          configured: true,
          initialEnabled: false,
          initialBlocked: { pendingCount: 2 },
          initialWhitelist: { pendingCount: 1 },
          nowMs: 10_000,
        });

        story.send(CloudPaneMessage.ToggledBackup({ checked: true }));
        story.expectExact(SetCloudBackupFlag);
        story.resolve(SetCloudBackupFlag, Component.noop);
        expect(story.model.enabled).toBe(true);

        story.send(CloudPaneMessage.ClickedSyncNow());
        story.expectExact(SyncCloudNow);
        expect(story.model.syncing).toBe(true);

        story.send(CloudPaneMessage.ClickedSyncNow());
        expect(story.pending).toHaveLength(1);

        story.resolve(
          SyncCloudNow,
          CloudPaneMessage.CompletedSyncNow({
            synced: true,
            blocked: Option.some({ lastSyncAt: 50_000, pendingCount: 0 }),
            whitelist: Option.some({ lastSyncAt: 50_000, pendingCount: 0 }),
            nowMs: 50_000,
          }),
        );
        expect(story.model.syncing).toBe(false);
        expect(story.model.blocked.pendingCount).toBe(0);

        story.send(CloudPaneMessage.ClickedSyncNow());
        story.resolve(
          SyncCloudNow,
          CloudPaneMessage.CompletedSyncNow({
            synced: false,
            blocked: Option.none(),
            whitelist: Option.none(),
            nowMs: 51_000,
          }),
        );
        expect(story.model.syncFailed).toBe(false);

        story.send(CloudPaneMessage.ClickedSyncNow());
        story.resolve(SyncCloudNow, CloudPaneMessage.FailedSyncNow());
        expect(story.model.syncFailed).toBe(true);

        story.send(CloudPaneMessage.ClickedOpenWipe());
        story.resolve(HtmlCommand.Focus, { found: true });
        expect(story.model.wipeOpen).toBe(true);
        story.send(CloudPaneMessage.UpdatedWipeDraft({ value: WIPE_CONFIRM_WORD }));
        story.send(CloudPaneMessage.PressedEscapeInWipe());
        story.resolve(HtmlCommand.Focus, { found: true });
        expect(story.model.wipeOpen).toBe(false);

        story.send(CloudPaneMessage.ClickedOpenWipe());
        story.resolve(HtmlCommand.Focus, { found: true });
        story.send(CloudPaneMessage.ClickedConfirmWipe());
        story.expectExact(WipeCloudData);
        expect(story.model.wiping).toBe(true);
        story.keepPending(WipeCloudData);

        story.send(CloudPaneMessage.PressedEscapeInWipe());
        expect(story.model.wipeOpen).toBe(true);

        story.resolve(WipeCloudData, CloudPaneMessage.FailedWipe({ message: "network" }));
        expect(story.model.wipeError).toEqual(Option.some("Wipe failed: network"));

        story.send(CloudPaneMessage.ClickedConfirmWipe());
        story.resolve(WipeCloudData, CloudPaneMessage.CompletedWipe({ pendingCount: 5 }));
        expect(story.model.enabled).toBe(false);
        expect(story.model.wipeOpen).toBe(false);
        expect(story.model.blocked.pendingCount).toBe(5);

        story.send(CloudPaneMessage.ClickedOpenWipe());
        story.resolve(HtmlCommand.Focus, { found: true });
        story.send(CloudPaneMessage.ClickedCancelWipe());
        story.resolve(HtmlCommand.Focus, { found: true });
        expect(story.model.wipeOpen).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
    );
  });
});

describe("CloudPane HtmlPlay", () => {
  test("OC-02 shows unconfigured empty copy when build lacks Convex", async () => {
    const fakeStorage = makeFakeStorageService();
    const fakeCloud = makeFakeCloudSyncService({ isBuildConfigured: Effect.succeed(false) });
    const appLayer = Layer.provideMerge(
      CloudPaneLayer,
      Layer.mergeAll(
        fakeStorage.layer,
        fakeCloud.layer,
        makeNoopHtmlHostLayer().layer,
        TestHost.layer(),
      ),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CloudPane, {
          configured: false,
          initialEnabled: false,
          initialBlocked: { pendingCount: 0 },
          initialWhitelist: { pendingCount: 0 },
          nowMs: 10_000,
        });
        yield* play.expect(Locator.text("Cloud backup isn't configured for this build.")).toExist();
      }).pipe(Effect.scoped, Effect.provide(appLayer)),
    );
  });

  test("OC-03 toggles cloud backup, runs Sync now across outcome branches, and executes Danger Zone wipe flow", async () => {
    const fakeStorage = makeFakeStorageService({ initialCloudEnabled: false });
    let manualMode: "synced" | "skipped" | "error" | "no-meta" = "synced";
    let shouldFailWipe = true;
    const fakeCloud = makeFakeCloudSyncService({
      runManual: Effect.suspend(() => {
        if (manualMode === "error") return Effect.fail(new Error("boom"));
        if (manualMode === "skipped") return Effect.succeed(null);
        return Effect.succeed({
          state: "idle" as const,
          detail: "Synced just now.",
          outcome: { status: "synced" as const, pushed: 1, pulled: 0, at: 60_000 },
        });
      }),
      readDisplayState: () =>
        Effect.succeed({
          enabled: true,
          meta: manualMode === "no-meta" ? {} : { lastSyncAt: 60_000 },
          pendingCount: 0,
        }),
      wipeCloud: Effect.suspend(() =>
        shouldFailWipe ? Effect.fail(new Error("wipe boom")) : Effect.succeed({ pendingCount: 0 }),
      ),
    });
    const htmlHost = makeNoopHtmlHostLayer();
    const appLayer = Layer.provideMerge(
      CloudPaneLayer,
      Layer.mergeAll(fakeStorage.layer, fakeCloud.layer, htmlHost.layer, TestHost.layer()),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CloudPane, {
          configured: true,
          initialEnabled: false,
          initialBlocked: { pendingCount: 3 },
          initialWhitelist: { pendingCount: 1 },
          nowMs: 50_000,
        });

        const toggle = HtmlLocator.role("switch", {
          name: "Back up blocked list and whitelist",
        });
        yield* play.click(toggle);
        yield* play.expect(toggle).toHaveAttributes({ "aria-checked": "true" });
        expect(fakeStorage.state.writtenCloudEnabled).toEqual([true]);

        yield* play.click(HtmlLocator.role("button", { name: "Sync now" }));
        yield* play.expect(Locator.text("Synced just now.")).toExist();

        manualMode = "no-meta";
        yield* play.click(HtmlLocator.role("button", { name: "Sync now" }));

        manualMode = "skipped";
        yield* play.click(HtmlLocator.role("button", { name: "Sync now" }));

        manualMode = "error";
        yield* play.click(HtmlLocator.role("button", { name: "Sync now" }));
        yield* play.expect(Locator.text("Sync failed")).toExist();

        yield* play.click(HtmlLocator.role("button", { name: "Wipe cloud data" }));
        const confirmInput = HtmlLocator.role("textbox", { name: "Type WIPE to confirm" });
        yield* play.keydown(confirmInput, "Enter");
        yield* play.expectIgnored();
        yield* play.keydown(confirmInput, "Escape");

        yield* play.click(HtmlLocator.role("button", { name: "Wipe cloud data" }));
        yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));

        yield* play.click(HtmlLocator.role("button", { name: "Wipe cloud data" }));
        const confirmBtn = HtmlLocator.role("button", { name: "Confirm wipe" });
        yield* play.expect(confirmBtn).toBeDisabled();
        yield* play.type(confirmInput, "wipe");
        yield* play.expect(confirmBtn).toBeDisabled(false);

        yield* play.click(confirmBtn);
        yield* play.expect(Locator.text("Wipe failed: wipe boom")).toExist();

        shouldFailWipe = false;
        yield* play.click(confirmBtn);
        yield* play.expect(toggle).toHaveAttributes({ "aria-checked": "false" });
      }).pipe(Effect.scoped, Effect.provide(appLayer)),
    );
  });
});
