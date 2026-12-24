import { Router } from "@effect/ui";
import { HtmlPlay } from "@effect/ui/html/testing";
import { Locator, Story, TestHost } from "@effect/ui/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";

import { LiveNumberClockService } from "../../entrypoints/lib/live-number-mount.ts";
import {
  LoadOptionsPane,
  OptionsApp,
  OptionsMessage,
  routeIdFromHash,
} from "../../entrypoints/options/app.ts";
import {
  mountOptionsIfPresent,
  renderOptions,
  unmountOptions,
} from "../../entrypoints/options/main.ts";
import { CloudPaneLayer } from "../../entrypoints/options/panes/cloud.ts";
import { GeneralPaneLayer } from "../../entrypoints/options/panes/general.ts";
import { WhitelistPaneLayer } from "../../entrypoints/options/panes/whitelist.ts";
import { OPTIONS_ROUTES, OptionsRoute, routeFromId } from "../../entrypoints/options/routes.ts";
import { blockedStore } from "../../packages/storage/blocked-store.ts";
import {
  SYNC_META_KEY,
  WHITELIST_SYNC_META_KEY,
  type CloudAdapter,
} from "../../packages/sync/sync-engine.ts";
import { CLOUD_BACKUP_KEY, storageSet } from "../../packages/storage/chrome-storage.ts";
import {
  makeFakeCloudSyncService,
  makeFakeStorageService,
  makeNoopHtmlHostLayer,
  makeOptionsClockLayer,
} from "../helpers/service-fakes.ts";
import { resetTestEnvironment } from "../setup.ts";

async function settleAsync(): Promise<void> {
  await Bun.sleep(20);
}

function navLink(id: string): HTMLAnchorElement {
  const link = document.querySelector<HTMLAnchorElement>(`.xb-opt-nav-item[data-route="${id}"]`);
  if (!link) throw new Error(`no nav link for route "${id}"`);
  return link;
}

function contentPane(): HTMLElement {
  const el = document.querySelector<HTMLElement>(".xb-opt-content");
  if (!el) throw new Error("no .xb-opt-content");
  return el;
}

function installFakeStorageOnChanged() {
  const listeners: Array<() => void> = [];
  Object.defineProperty(chrome.storage, "onChanged", {
    configurable: true,
    value: {
      addListener: (fn: () => void) => listeners.push(fn),
      removeListener: (fn: () => void) => {
        const idx = listeners.indexOf(fn);
        if (idx !== -1) listeners.splice(idx, 1);
      },
    },
  });
  return {
    listeners,
    uninstall: () => Reflect.deleteProperty(chrome.storage, "onChanged"),
  };
}

describe("routeIdFromHash and routeFromId", () => {
  test("OS-01 normalizes empty, slash-prefixed, valid, and unknown hashes and round-trips every route id", () => {
    expect(routeIdFromHash(undefined)).toBe("general");
    expect(routeIdFromHash("")).toBe("general");
    expect(routeIdFromHash("#")).toBe("general");
    expect(routeIdFromHash("#/")).toBe("general");
    expect(routeIdFromHash("#whitelist")).toBe("whitelist");
    expect(routeIdFromHash("#/blocked-log")).toBe("blocked-log");
    expect(routeIdFromHash("#bogus")).toBe("general");

    for (const entry of OPTIONS_ROUTES) {
      expect(routeFromId(entry.id)._tag).toBe(entry.id);
    }
  });
});

describe("OptionsApp Story and Play", () => {
  test("OS-02 drives navigation, stale-load rejection, retry recovery, and hashchange state transitions", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const story = yield* Story.make(OptionsApp, {
          initialRouteId: "general",
          initialPane: Option.some({
            _tag: "general" as const,
            settings: {
              protectWhitelist: true,
              protectThreadAuthor: true,
              protectResearchLinks: true,
              confirmDestructiveActions: true,
              keyboardMode: false,
              maxReplies: 50,
              autoBlockSpam: false,
            },
          }),
          initialError: false,
          version: Option.some("1.2.3"),
        });

        story.send(OptionsMessage.ClickedNavItem({ routeId: "general" }));
        expect(story.pending).toHaveLength(0);

        story.send(OptionsMessage.ClickedNavItem({ routeId: "whitelist" }));
        story.expectExact(Router.Push, LoadOptionsPane);
        story.resolve(Router.Push, "navigated");

        story.send(
          OptionsMessage.LoadedPane({
            routeId: "general",
            pane: { _tag: "about", version: Option.some("0") },
          }),
        );
        expect(Option.map(story.model.pane, (p) => p._tag)).toEqual(Option.some("general"));

        story.resolve(
          LoadOptionsPane,
          OptionsMessage.LoadedPane({
            routeId: "whitelist",
            pane: { _tag: "whitelist", entries: ["alice"], confirmRequired: true },
          }),
        );
        expect(Option.map(story.model.pane, (p) => p._tag)).toEqual(Option.some("whitelist"));

        story.send(OptionsMessage.HashChanged({ routeId: "about" }));
        story.resolve(Router.Push, "navigated");
        story.resolve(LoadOptionsPane, OptionsMessage.FailedPane({ routeId: "about" }));
        expect(story.model.loadError).toBe(true);

        story.send(OptionsMessage.ClickedNavItem({ routeId: "about" }));
        story.resolve(
          LoadOptionsPane,
          OptionsMessage.LoadedPane({
            routeId: "about",
            pane: { _tag: "about", version: Option.some("1.2.3") },
          }),
        );
        expect(story.model.loadError).toBe(false);

        story.send(OptionsMessage.HashChanged({ routeId: "about" }));
        expect(story.pending).toHaveLength(0);

        story.send(OptionsMessage.RouteChanged({ route: OptionsRoute.about() }));
        expect(story.pending).toHaveLength(0);

        story.send(OptionsMessage.RouteChanged({ route: OptionsRoute.cloud() }));
        story.expectExact(LoadOptionsPane);
        story.resolve(
          LoadOptionsPane,
          OptionsMessage.LoadedPane({
            routeId: "cloud",
            pane: {
              _tag: "cloud",
              configured: false,
              enabled: false,
              blocked: { pendingCount: 0 },
              whitelist: { pendingCount: 0 },
              nowMs: 1000,
            },
          }),
        );
        expect(story.model.activeRouteId).toBe("cloud");

        story.send(OptionsMessage.ClickedRetry());
        story.send(OptionsMessage.FailedPane({ routeId: "general" }));
        expect(story.model.loadError).toBe(false);
        story.resolve(LoadOptionsPane, OptionsMessage.FailedPane({ routeId: "cloud" }));
        expect(story.model.loadError).toBe(true);

        story.send(OptionsMessage.RouteChanged({ route: OptionsRoute.cloud() }));
        story.resolve(LoadOptionsPane, OptionsMessage.FailedPane({ routeId: "cloud" }));
        expect(story.model.loadError).toBe(true);

        story.send(OptionsMessage.HashChanged({ routeId: "cloud" }));
        story.resolve(
          LoadOptionsPane,
          OptionsMessage.LoadedPane({
            routeId: "cloud",
            pane: {
              _tag: "cloud",
              configured: false,
              enabled: false,
              blocked: { pendingCount: 0 },
              whitelist: { pendingCount: 0 },
              nowMs: 1000,
            },
          }),
        );
        expect(story.model.loadError).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
    );
  });

  test("OS-02b HtmlPlay handles null initial pane before load completes", async () => {
    const fakeStorage = makeFakeStorageService();
    const fakeCloud = makeFakeCloudSyncService();
    const baseLayer = Layer.mergeAll(
      fakeStorage.layer,
      fakeCloud.layer,
      makeOptionsClockLayer(),
      LiveNumberClockService.layer,
      makeNoopHtmlHostLayer().layer,
      Router.memory({ routes: OptionsRoute, url: "/about" }),
      TestHost.layer(),
    );
    const commandLayer = Layer.mergeAll(
      LoadOptionsPane.layer,
      GeneralPaneLayer,
      WhitelistPaneLayer,
      CloudPaneLayer,
    );
    const appLayer = Layer.mergeAll(baseLayer, Layer.provideMerge(commandLayer, baseLayer));

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(OptionsApp, {
          initialRouteId: "about",
          initialPane: Option.none(),
          initialError: false,
          version: Option.none(),
        });
        yield* play.expect(Locator.text("XBlocker")).toExist();
        const router = yield* Router.Router;
        yield* router.push(OptionsRoute.general());
        yield* TestHost.settle;
      }).pipe(Effect.scoped, Effect.provide(appLayer)),
    );
  });
});

describe("Options shell BrowserHost integration", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  afterEach(async () => {
    await unmountOptions(document.body);
  });

  test("OS-03 renders shell chrome, manifest version, active nav state, configured/unconfigured cloud pane, and document.title", async () => {
    chrome.runtime.getManifest = () => ({
      manifest_version: 3,
      name: "XBlocker",
      version: "2.5.0",
    });
    const fakeAdapter: CloudAdapter = {
      isConfigured: () => true,
      push: async () => [],
      pull: async () => [],
    };
    await blockedStore.record({ handle: "sample_user", kind: "block", source: "reply-bar" });
    await storageSet({
      [CLOUD_BACKUP_KEY]: true,
      [SYNC_META_KEY]: { lastSyncAt: 11_000 },
      [WHITELIST_SYNC_META_KEY]: { lastSyncAt: 11_000 },
    });

    await renderOptions(document.body, {
      cloud: {
        probeConfigured: async () => true,
        loadAdapter: async () => fakeAdapter,
        now: () => 12_000,
      },
    });

    expect(document.querySelector(".xb-opt-version")?.textContent).toBe("v2.5.0");
    expect(navLink("general").getAttribute("aria-current")).toBe("page");
    expect(document.title).toBe("General · XBlocker settings");

    navLink("whitelist").click();
    await settleAsync();
    expect(window.location.hash).toBe("#whitelist");
    expect(navLink("whitelist").getAttribute("aria-current")).toBe("page");
    expect(document.title).toBe("Whitelist · XBlocker settings");

    navLink("blocked-log").click();
    await settleAsync();
    expect(window.location.hash).toBe("#blocked-log");
    expect(navLink("blocked-log").getAttribute("aria-current")).toBe("page");
    expect(document.title).toBe("Blocked log · XBlocker settings");

    window.location.hash = "#about";
    window.dispatchEvent(new Event("hashchange"));
    await settleAsync();
    expect(navLink("about").getAttribute("aria-current")).toBe("page");
    expect(document.title).toBe("About · XBlocker settings");

    navLink("cloud").click();
    await settleAsync();
    expect(contentPane().textContent).toContain("Cloud backup");
    expect(contentPane().textContent).toContain("Synced just now.");

    await storageSet({
      [SYNC_META_KEY]: {},
      [WHITELIST_SYNC_META_KEY]: {},
    });
    await unmountOptions(document.body);
    window.location.hash = "#cloud";
    await renderOptions(document.body, {
      cloud: {
        probeConfigured: async () => true,
        loadAdapter: async () => fakeAdapter,
        now: () => 12_000,
      },
    });
    expect(contentPane().textContent).toContain("Never synced.");

    await unmountOptions(document.body);
    await renderOptions(document.body, {
      cloud: {
        probeConfigured: async () => false,
      },
    });
    expect(contentPane().textContent).toContain("Cloud backup isn't configured for this build.");
  });

  test("OS-04 interrupts superseded async pane loads and recovers from pane load failure via Try again", async () => {
    const listSpy = blockedStore.list;
    blockedStore.list = () => Promise.reject(new Error("corrupt store"));
    window.location.hash = "#blocked-log";

    try {
      await renderOptions(document.body);
      expect(contentPane().textContent).toContain("Couldn't load this page.");
      const retryLink = contentPane().querySelector<HTMLAnchorElement>(".xb-opt-link-row");
      expect(retryLink?.textContent).toBe("Try again");

      let releaseSlow!: () => void;
      blockedStore.list = () =>
        new Promise((resolve) => {
          releaseSlow = () => resolve([]);
        });

      retryLink?.click();
      await Bun.sleep(0);
      navLink("about").click();
      await settleAsync();
      releaseSlow();
      await settleAsync();
      expect(contentPane().textContent).toContain("About");

      blockedStore.list = () => Promise.reject(new Error("nav load failure"));
      navLink("blocked-log").click();
      await settleAsync();
      expect(contentPane().textContent).toContain("Couldn't load this page.");
    } finally {
      blockedStore.list = listSpy;
    }
  });

  test("OS-05 skips initial enter animation, animates subsequent navigations unless reduced-motion, and unmounts listeners", async () => {
    const animateCalls: number[] = [];
    const origAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      writable: true,
      value: () => {
        animateCalls.push(1);
        return { cancel() {} };
      },
    });
    const fakeChanged = installFakeStorageOnChanged();
    const origMatchMedia = window.matchMedia;
    window.matchMedia = () => ({
      matches: false,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });

    try {
      await renderOptions(document.body);
      await settleAsync();
      expect(animateCalls.length).toBe(0);
      expect(fakeChanged.listeners.length).toBe(1);

      navLink("about").click();
      await settleAsync();
      expect(animateCalls.length).toBe(1);

      window.matchMedia = () => ({
        matches: true,
        media: "(prefers-reduced-motion: reduce)",
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      });

      navLink("general").click();
      await settleAsync();
      expect(animateCalls.length).toBe(1);
      expect(fakeChanged.listeners.length).toBe(1);

      await unmountOptions(document.body);
      expect(fakeChanged.listeners.length).toBe(0);
    } finally {
      window.matchMedia = origMatchMedia;
      if (origAnimate) {
        Object.defineProperty(HTMLElement.prototype, "animate", origAnimate);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "animate");
      }
      fakeChanged.uninstall();
    }
  });

  test("OS-06 mountOptionsIfPresent auto-mounts when #app is present and skips when absent", async () => {
    mountOptionsIfPresent();
    expect(document.querySelector(".xb-opt-root")).toBeNull();

    const app = document.createElement("div");
    app.id = "app";
    document.body.appendChild(app);
    mountOptionsIfPresent();
    await settleAsync();
    expect(app.querySelector(".xb-opt-root")).not.toBeNull();
    await unmountOptions(app);
  });
});
