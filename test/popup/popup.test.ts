// Catalog: PU-* (renderPopup shell, stat strip, toggles, footer). The sync-age formatter
// moved to sync-engine (formatSyncAge, tested there as OC-01); the popup's sync-row
// wiring lives in cloud-backup.test.ts (PU-CB-*).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, Story, TestHost } from "@effect/ui/testing";
import { Effect, Layer } from "effect";

import { CloudSyncService } from "../../entrypoints/lib/cloud-sync-service.ts";
import { ANIMATE_MS, type LiveNumberClock } from "../../entrypoints/lib/live-number.ts";
import { LiveNumberClockService } from "../../entrypoints/lib/live-number-mount.ts";
import { StorageService } from "../../entrypoints/lib/storage-service.ts";
import { accountItemKey } from "../../packages/storage/blocked-store.ts";
import {
  PopupApp,
  PopupCommandLayers,
  PopupMessage,
  RunAutoSync,
  RunManualSync,
  SyncPhase,
} from "../../entrypoints/popup/app.ts";
import {
  mountPopupIfPresent,
  renderPopup as renderPopupBase,
  unmountPopup,
  type RenderPopupOptions,
} from "../../entrypoints/popup/main.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

function cloudTestOptions(overrides: RenderPopupOptions = {}): RenderPopupOptions {
  return {
    probeConfigured: async () => false,
    loadAdapter: async () => {
      throw new Error("test must not load the cloud adapter");
    },
    ...overrides,
  };
}

function renderPopup(root: HTMLElement, opts: RenderPopupOptions = {}): Promise<void> {
  return renderPopupBase(root, cloudTestOptions(opts));
}

/** A fully injected fake clock (mirrors test/live-number.test.ts's): requestFrame/
 *  setTimeout just queue callbacks for the test to fire explicitly, so a storage-driven
 *  delta's 100ms debounce + 180ms animation never depends on real timers. */
function createFakeClock(): {
  clock: LiveNumberClock;
  frames: FrameRequestCallback[];
  timeouts: Array<{ id: number; run: () => void }>;
} {
  const frames: FrameRequestCallback[] = [];
  const timeouts: Array<{ id: number; run: () => void }> = [];
  let frameId = 0;
  let timeoutId = 0;
  const clock: LiveNumberClock = {
    requestFrame: (callback) => {
      frames.push(callback);
      return ++frameId;
    },
    cancelFrame: () => {},
    setTimeout: (callback) => {
      const id = ++timeoutId;
      timeouts.push({ id, run: callback });
      return id;
    },
    clearTimeout: () => {},
  };
  return { clock, frames, timeouts };
}

/** A minimal active BlockedAccount map entry for stat-strip tests. */
function seedAccount(key: string, counts: { blockCount: number; muteCount: number }): unknown {
  return {
    key,
    handle: `user_${key}`,
    idUnknown: false,
    xUserId: key,
    firstActionAt: 1,
    lastActionAt: 1,
    status: "active",
    actions: [],
    ...counts,
  };
}

function statValues(): string[] {
  return Array.from(document.querySelectorAll(".xb-stat-value")).map(
    (node) => node.textContent ?? "",
  );
}

function seedSettings(overrides: {
  confirmDestructiveActions?: boolean;
  keyboardMode?: boolean;
  maxReplies?: unknown;
  protectWhitelist?: boolean;
  autoBlockSpam?: boolean;
}): void {
  storageFake.data["settings"] = overrides;
}

/** Reads the persisted `settings.maxReplies`, narrowing the storage fake's
 *  untyped record instead of asserting its shape. */
function storedMaxReplies(): number {
  const settings = storageFake.data["settings"];
  if (typeof settings === "object" && settings !== null && "maxReplies" in settings) {
    const { maxReplies } = settings;
    if (typeof maxReplies === "number") return maxReplies;
  }
  throw new Error("settings.maxReplies missing or not a number");
}

describe("renderPopup structure", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("PU-01 renders the shell: brand, status, stat labels, toggle labels, footer", async () => {
    await renderPopup(document.body);
    const popup = document.querySelector('[data-xb-surface="popup"]')!;
    expect(popup.querySelector("h1")?.textContent).toBe("XBlocker");
    expect(popup.textContent).toContain("Protecting x.com");
    expect(popup.textContent).toContain("Blocked");
    expect(popup.textContent).toContain("Muted");
    expect(popup.textContent).toContain("Whitelisted");
    expect(popup.textContent).toContain("Protect whitelist");
    expect(popup.textContent).toContain("Whitelisted handles are skipped during bulk actions.");
    expect(popup.textContent).toContain("Confirm destructive actions");
    expect(popup.textContent).toContain("Ask before removing whitelist entries.");
    expect(popup.textContent).toContain("Open settings");
  });

  test("PU-02 injects popup styles exactly once across renders", async () => {
    await renderPopup(document.body);
    await renderPopup(document.body);
    expect(document.querySelectorAll("#xblocker-popup-styles")).toHaveLength(1);
  });

  test("PU-03 replaces previous content on re-render (no duplicate popups)", async () => {
    await renderPopup(document.body);
    await renderPopup(document.body);
    expect(document.querySelectorAll('[data-xb-surface="popup"]')).toHaveLength(1);
  });

  test("PU-04 the sync button's reserved width is shipped in the stylesheet", async () => {
    await renderPopup(document.body);
    const css = document.getElementById("xblocker-popup-styles")?.textContent ?? "";
    // "Sync now" <-> "Syncing…" must never reflow neighbors — pin the reserved-width rule.
    expect(css).toContain("min-width: 9ch");
  });

  test("PU-05 mounts synchronously with no entrance animation (no rAF/timer scheduled)", async () => {
    let rafCalls = 0;
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafCalls += 1;
      return originalRaf.call(window, cb);
    };
    try {
      storageFake.data[accountItemKey("1")] = seedAccount("1", { blockCount: 3, muteCount: 2 });
      await renderPopup(document.body);
      // The first set() on each stat's live number renders instantly (mount contract),
      // so no animation frame is ever scheduled for the initial paint.
      expect(rafCalls).toBe(0);
      // stats() rolls up DISTINCT ACTIVE ACCOUNTS with a nonzero count, not raw action
      // counts (see summarizeAccounts in blocked-merge.ts) — one account with
      // blockCount 3 / muteCount 2 is still exactly one blocked + one muted account.
      expect(statValues()).toEqual(["1", "1", "0"]);
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });
});

describe("popup stat strip", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("PU-07 shows the real blocked/muted/whitelisted counts on mount", async () => {
    storageFake.data[accountItemKey("1")] = seedAccount("1", { blockCount: 2, muteCount: 0 });
    storageFake.data[accountItemKey("2")] = seedAccount("2", { blockCount: 0, muteCount: 1 });
    storageFake.data[accountItemKey("3")] = seedAccount("3", { blockCount: 1, muteCount: 1 });
    storageFake.data["whitelist"] = ["trusted_user"];

    await renderPopup(document.body);

    // blocked: accounts 1+3, muted: accounts 2+3, whitelist: 1 entry.
    expect(statValues()).toEqual(["2", "2", "1"]);
  });

  test("PU-08 falls back to zero counts with nothing stored", async () => {
    await renderPopup(document.body);
    expect(statValues()).toEqual(["0", "0", "0"]);
  });

  afterEach(async () => {
    await unmountPopup(document.body);
  });

  test("PU-09 a block recorded while the popup is open updates the blocked/muted cards live", async () => {
    type ChangeListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;
    const listeners: ChangeListener[] = [];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- install a runtime onChanged fake the static chrome typings don't model.
    const chromeStorage = chrome.storage as unknown as Record<string, unknown>;
    const originalOnChanged = chromeStorage["onChanged"];
    chromeStorage["onChanged"] = {
      addListener: (fn: ChangeListener) => listeners.push(fn),
      removeListener: () => {},
    };
    try {
      const { clock, frames, timeouts } = createFakeClock();
      await renderPopup(document.body, { clock });
      await Bun.sleep(0);
      expect(statValues()).toEqual(["0", "0", "0"]);

      for (const listener of listeners) {
        listener({ blockedStats: { newValue: { accounts: 1, blocked: 1, muted: 0 } } }, "local");
      }
      await Bun.sleep(0);

      // A real delta never repaints synchronously (see live-number.ts): it debounces
      // 100ms then animates 180ms. The blocked cell moved 0 -> 1 (one timeout); the
      // muted cell stayed at 0, a no-op that schedules nothing.
      expect(statValues()).toEqual(["0", "0", "0"]);
      expect(timeouts).toHaveLength(1);
      timeouts[0]?.run();
      frames[0]?.(0);
      frames[1]?.(ANIMATE_MS);

      expect(statValues()).toEqual(["1", "0", "0"]);
    } finally {
      chromeStorage["onChanged"] = originalOnChanged;
    }
  });

  test("PU-09b a whitelist change while the popup is open updates the whitelist card live", async () => {
    type ChangeListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;
    const listeners: ChangeListener[] = [];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- install a runtime onChanged fake the static chrome typings don't model.
    const chromeStorage = chrome.storage as unknown as Record<string, unknown>;
    const originalOnChanged = chromeStorage["onChanged"];
    chromeStorage["onChanged"] = {
      addListener: (fn: ChangeListener) => listeners.push(fn),
      removeListener: () => {},
    };
    try {
      const { clock, frames, timeouts } = createFakeClock();
      await renderPopup(document.body, { clock });
      await Bun.sleep(0);
      expect(statValues()).toEqual(["0", "0", "0"]);

      for (const listener of listeners) {
        listener({ whitelist: { newValue: ["a", "b", "c"] } }, "local");
      }
      await Bun.sleep(0);

      expect(timeouts).toHaveLength(1);
      timeouts[0]?.run();
      frames[0]?.(0);
      frames[1]?.(ANIMATE_MS);

      expect(statValues()).toEqual(["0", "0", "3"]);
    } finally {
      chromeStorage["onChanged"] = originalOnChanged;
    }
  });
});

describe("popup settings toggles", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  function toggles(): HTMLButtonElement[] {
    return Array.from(document.querySelectorAll<HTMLButtonElement>(".xb-switch"));
  }

  function isChecked(toggle: HTMLButtonElement): boolean {
    return toggle.getAttribute("aria-checked") === "true";
  }

  test("PU-10 reflects stored setting values on the toggles", async () => {
    seedSettings({ confirmDestructiveActions: false, protectWhitelist: false });
    await renderPopup(document.body);
    expect(toggles().map(isChecked)).toEqual([false, false]);
  });

  test("PU-11 falls back to default settings when none are stored", async () => {
    await renderPopup(document.body);
    expect(toggles().map(isChecked)).toEqual([true, true]);
  });

  test("PU-12 toggling protectWhitelist persists the full settings object", async () => {
    await renderPopup(document.body);
    const [protectToggle] = toggles();
    protectToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Bun.sleep(0);

    expect(storageFake.data["settings"]).toEqual({
      confirmDestructiveActions: true,
      keyboardMode: false,
      maxReplies: 50,
      protectWhitelist: false,
      protectThreadAuthor: true,
      protectResearchLinks: true,
      autoBlockSpam: false,
    });
  });

  test("PU-13 toggling confirmDestructiveActions persists the full settings object", async () => {
    await renderPopup(document.body);
    const [, confirmToggle] = toggles();
    confirmToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Bun.sleep(0);

    expect(storageFake.data["settings"]).toEqual({
      confirmDestructiveActions: false,
      keyboardMode: false,
      maxReplies: 50,
      protectWhitelist: true,
      protectThreadAuthor: true,
      protectResearchLinks: true,
      autoBlockSpam: false,
    });
  });

  test("PU-14 a stored keyboardMode/maxReplies/autoBlockSpam pass through untouched when a toggle saves", async () => {
    seedSettings({ keyboardMode: true, maxReplies: 75, autoBlockSpam: true });
    await renderPopup(document.body);
    const [protectToggle] = toggles();
    protectToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Bun.sleep(0);

    expect(storageFake.data["settings"]).toEqual({
      confirmDestructiveActions: true,
      keyboardMode: true,
      maxReplies: 75,
      protectWhitelist: false,
      protectThreadAuthor: true,
      protectResearchLinks: true,
      autoBlockSpam: true,
    });
  });

  test("PU-15 an out-of-range stored maxReplies is clamped before it's ever resaved", async () => {
    seedSettings({ maxReplies: 999 });
    await renderPopup(document.body);
    const [protectToggle] = toggles();
    protectToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Bun.sleep(0);

    expect(storedMaxReplies()).toBe(200);
  });

  test("PU-15b unmountPopup closes subscriptions cleanly and HtmlPlay drives Switch + Sync now", async () => {
    type ChangeListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;
    const listeners: ChangeListener[] = [];
    Object.defineProperty(chrome.storage, "onChanged", {
      configurable: true,
      value: {
        addListener: (fn: ChangeListener) => listeners.push(fn),
        removeListener: (fn: ChangeListener) => {
          const index = listeners.indexOf(fn);
          if (index !== -1) listeners.splice(index, 1);
        },
      },
    });
    try {
      await renderPopup(document.body);
      await Bun.sleep(0);
      expect(listeners).toHaveLength(2);
      await unmountPopup(document.body);
      expect(listeners).toHaveLength(0);
    } finally {
      Reflect.deleteProperty(chrome.storage, "onChanged");
    }

    const baseLayer = Layer.mergeAll(
      StorageService.layer,
      CloudSyncService.makeLayer(cloudTestOptions()),
      LiveNumberClockService.layer,
    );
    const commandLayer = Layer.provideMerge(PopupCommandLayers, baseLayer);
    const testLayer = Layer.mergeAll(commandLayer, TestHost.layer());

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(PopupApp, {
          blocked: 4,
          muted: 1,
          whitelistCount: 2,
          cloudBackupEnabled: false,
          settings: {
            protectWhitelist: true,
            protectThreadAuthor: true,
            protectResearchLinks: true,
            confirmDestructiveActions: true,
            keyboardMode: false,
            maxReplies: 50,
            autoBlockSpam: false,
          },
        });
        yield* play.expect(Locator.text("Protect whitelist")).toExist();
        yield* play
          .expect(HtmlLocator.role("switch", { name: /Protect whitelist/ }))
          .toHaveAttribute("aria-checked", "true");
        yield* play.click(HtmlLocator.role("switch", { name: /Protect whitelist/ }));
        yield* play
          .expect(HtmlLocator.role("switch", { name: /Protect whitelist/ }))
          .toHaveAttribute("aria-checked", "false");
        yield* play.click(HtmlLocator.role("button", { name: /Open settings/ }));
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  test("PU-15c Story handles null runManual result and duplicate sync clicks cleanly", async () => {
    const nullCloudLayer = Layer.succeed(CloudSyncService, {
      isBuildConfigured: Effect.succeed(true),
      isInFlight: Effect.succeed(false),
      runManual: Effect.succeed(null),
      runAutoOnOpen: () => Effect.succeed({ state: "idle", detail: "Synced just now." }),
      wipeCloud: Effect.succeed({ pendingCount: 0 }),
      readDisplayState: () => Effect.succeed({ enabled: true, meta: {}, pendingCount: 0 }),
    });
    const commandLayer = Layer.provideMerge(
      PopupCommandLayers,
      Layer.mergeAll(StorageService.layer, nullCloudLayer, LiveNumberClockService.layer),
    );
    const testLayer = Layer.mergeAll(commandLayer, TestHost.layer());

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(PopupApp, {
          blocked: 0,
          muted: 0,
          whitelistCount: 0,
          cloudBackupEnabled: true,
          settings: {
            protectWhitelist: true,
            protectThreadAuthor: true,
            protectResearchLinks: true,
            confirmDestructiveActions: true,
            keyboardMode: false,
            maxReplies: 50,
            autoBlockSpam: false,
          },
        });
        yield* play.click(HtmlLocator.role("button", { name: "Sync now" }));
        yield* play.expect(Locator.text("Sync now")).toExist();
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    storageFake.data["cloudBackup"] = true;
    const deferredManual = Promise.withResolvers<{ state: "idle"; detail: string }>();
    await renderPopup(document.body, {
      probeConfigured: async () => true,
      loadAdapter: async () => ({
        isConfigured: () => true,
        push: async () => [],
        pull: async () => deferredManual.promise.then(() => []),
      }),
    });
    await Bun.sleep(0);
    const syncBtn = document.querySelector<HTMLButtonElement>(".xb-sync-button")!;
    syncBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Bun.sleep(0);
    syncBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    deferredManual.resolve({ state: "idle", detail: "Synced just now." });
    await Bun.sleep(0);
    await unmountPopup(document.body);
  });

  test("PU-15d Story verifies auto-sync vs manual-sync guards and error states", async () => {
    Effect.gen(function* () {
      const story = yield* Story.make(PopupApp, {
        blocked: 1,
        muted: 0,
        whitelistCount: 0,
        cloudBackupEnabled: true,
        settings: {
          protectWhitelist: true,
          protectThreadAuthor: true,
          protectResearchLinks: true,
          confirmDestructiveActions: true,
          keyboardMode: false,
          maxReplies: 50,
          autoBlockSpam: false,
        },
      });
      story.expectExact(RunAutoSync.make({ cloudBackupEnabled: true }));
      story.send(PopupMessage.ClickedManualSync());
      story.expectExact(RunAutoSync.make({ cloudBackupEnabled: true }), RunManualSync.make());
      expect(story.model.syncPhase).toEqual(SyncPhase.Syncing({ manual: true }));

      story.send(PopupMessage.ClickedManualSync());
      story.send(PopupMessage.ResolvedAutoUnconfigured());
      story.send(PopupMessage.ResolvedAutoOff());
      story.send(PopupMessage.StartedAutoSync());
      story.send(PopupMessage.CompletedAutoSync({ state: "idle", detail: "Stale" }));
      story.send(PopupMessage.FailedAutoSync());
      expect(story.model.syncPhase).toEqual(SyncPhase.Syncing({ manual: true }));

      story.resolve(
        RunManualSync,
        PopupMessage.CompletedManualSync({ state: "idle", detail: "OK" }),
      );
      expect(story.model.syncPhase).toEqual(SyncPhase.Idle({ detail: "OK" }));

      story.send(PopupMessage.CompletedAutoSync({ state: "syncing", detail: "" }));
      expect(story.model.syncPhase).toEqual(SyncPhase.Idle({ detail: "OK" }));
      story.send(PopupMessage.FailedAutoSync());
      expect(story.model.syncPhase).toEqual(SyncPhase.Error());
      story.resolve(RunAutoSync, PopupMessage.ResolvedAutoOff());
      expect(story.model.syncPhase).toEqual(SyncPhase.Off());
    }).pipe(Effect.scoped, Effect.runSync);

    const failAutoLayer = Layer.succeed(CloudSyncService, {
      isBuildConfigured: Effect.succeed(true),
      isInFlight: Effect.succeed(false),
      runManual: Effect.succeed(null),
      runAutoOnOpen: () => Effect.fail(new Error("auto storage crash")),
      wipeCloud: Effect.succeed({ pendingCount: 0 }),
      readDisplayState: () => Effect.succeed({ enabled: true, meta: {}, pendingCount: 0 }),
    });
    const commandLayer = Layer.provideMerge(
      PopupCommandLayers,
      Layer.mergeAll(StorageService.layer, failAutoLayer, LiveNumberClockService.layer),
    );
    const testLayer = Layer.mergeAll(commandLayer, TestHost.layer());

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(PopupApp, {
          blocked: 0,
          muted: 0,
          whitelistCount: 0,
          cloudBackupEnabled: true,
          settings: {
            protectWhitelist: true,
            protectThreadAuthor: true,
            protectResearchLinks: true,
            confirmDestructiveActions: true,
            keyboardMode: false,
            maxReplies: 50,
            autoBlockSpam: false,
          },
        });
        yield* play.expect(Locator.text("Sync failed. Try again.")).toExist();
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });
});

describe("popup footer", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  afterEach(() => {
    delete (chrome.runtime as { openOptionsPage?: () => void }).openOptionsPage;
  });

  test("PU-16 clicking 'Open settings' calls chrome.runtime.openOptionsPage when present", async () => {
    let calls = 0;
    (chrome.runtime as { openOptionsPage?: () => void }).openOptionsPage = () => {
      calls += 1;
    };
    await renderPopup(document.body);
    document
      .querySelector<HTMLButtonElement>(".xb-footer-button")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Bun.sleep(0);

    expect(calls).toBe(1);
  });

  test("PU-17 clicking 'Open settings' never throws when openOptionsPage is absent (test mock)", async () => {
    await renderPopup(document.body);
    expect(() => {
      document
        .querySelector<HTMLButtonElement>(".xb-footer-button")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }).not.toThrow();
  });
});

describe("mountPopupIfPresent", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("PU-18 auto-renders into #app when mounted", async () => {
    const app = document.createElement("div");
    app.id = "app";
    document.body.appendChild(app);

    mountPopupIfPresent(cloudTestOptions());
    await Bun.sleep(0);

    expect(app.querySelector('[data-xb-surface="popup"]')).toBeTruthy();
  });

  test("PU-19 does nothing when #app is absent", () => {
    expect(() => mountPopupIfPresent(cloudTestOptions())).not.toThrow();
    expect(document.querySelector('[data-xb-surface="popup"]')).toBeNull();
  });
});
