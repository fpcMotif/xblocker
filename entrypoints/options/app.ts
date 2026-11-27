import { Command, Component, Head, Mount, Router, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as stylex from "@stylexjs/stylex";
import { Context, Effect, Layer, Queue, Schema, Stream } from "effect";

import { CloudSyncService } from "../lib/cloud-sync-service";
import { cx } from "../lib/cx";
import { SettingsSchema, StorageService } from "../lib/storage-service";
import { renderUiIcon } from "../lib/ui-icons";
import { optionsShellStyles as styles } from "./options-shell.stylex";
import { AboutPane } from "./panes/about";
import { BlockedLogPane, BlockedLogRowSchema, buildBlockedLogRows } from "./panes/blocked-log";
import { CloudCollectionDisplaySchema, CloudPane, toCloudCollectionDisplay } from "./panes/cloud";
import { GeneralPane } from "./panes/general";
import { WhitelistPane } from "./panes/whitelist";
import {
  labelForRouteId,
  OPTIONS_ROUTES,
  OptionsRoute,
  type OptionsRouteId,
  routeFromId,
  routeIdFromRoute,
} from "./routes";

const PANE_ENTER_MS = 200;
const PANE_ENTER_EASING = "cubic-bezier(0.23, 1, 0.32, 1)";

export const OptionsRouteIdSchema = Schema.Literals([
  "about",
  "blocked-log",
  "cloud",
  "general",
  "whitelist",
]);

export const OptionsPaneDataSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("general"),
    settings: SettingsSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("whitelist"),
    entries: Schema.Array(Schema.String),
    confirmRequired: Schema.Boolean,
  }),
  Schema.Struct({
    _tag: Schema.Literal("blocked-log"),
    rows: Schema.Array(BlockedLogRowSchema),
    nowMs: Schema.Number,
  }),
  Schema.Struct({
    _tag: Schema.Literal("cloud"),
    configured: Schema.Boolean,
    enabled: Schema.Boolean,
    blocked: CloudCollectionDisplaySchema,
    whitelist: CloudCollectionDisplaySchema,
    nowMs: Schema.Number,
  }),
  Schema.Struct({
    _tag: Schema.Literal("about"),
    version: Schema.NullOr(Schema.String),
  }),
]);

export type OptionsPaneData = typeof OptionsPaneDataSchema.Type;

export interface OptionsAppClockShape {
  readonly now: () => number;
  readonly readVersion: () => string | null;
}

export class OptionsAppClockService extends Context.Service<
  OptionsAppClockService,
  OptionsAppClockShape
>()("xblocker/OptionsAppClockService") {
  static makeLayer(partial?: Partial<OptionsAppClockShape>): Layer.Layer<OptionsAppClockService> {
    return Layer.succeed(OptionsAppClockService, {
      now: partial?.now ?? (() => Date.now()),
      readVersion: partial?.readVersion ?? (() => chrome.runtime?.getManifest?.().version ?? null),
    });
  }

  static readonly layer: Layer.Layer<OptionsAppClockService> = OptionsAppClockService.makeLayer();
}

export function routeIdFromHash(hash: string | undefined): OptionsRouteId {
  const raw = (hash ?? "").replace(/^#\/?/, "");
  const match = OPTIONS_ROUTES.find((entry) => entry.id === raw);
  return match ? match.id : "general";
}

export function loadPaneDataFrom(
  routeId: OptionsRouteId,
  storage: StorageService["Service"],
  cloud: CloudSyncService["Service"],
  clock: OptionsAppClockShape,
) {
  return Effect.gen(function* () {
    switch (routeId) {
      case "general": {
        const settings = yield* storage.readSettings;
        return { _tag: "general" as const, settings };
      }
      case "whitelist": {
        const [entries, settings] = yield* Effect.all([storage.getWhitelist, storage.readSettings]);
        return {
          _tag: "whitelist" as const,
          entries,
          confirmRequired: settings.confirmDestructiveActions,
        };
      }
      case "blocked-log": {
        const [accounts, pending, cloudEnabled] = yield* Effect.all([
          storage.listBlockedAccounts,
          storage.pendingBlockedOutbox,
          storage.readCloudBackupEnabled,
        ]);
        const pendingKeys = new Set(pending.map((item) => item.accountKey));
        return {
          _tag: "blocked-log" as const,
          rows: buildBlockedLogRows(accounts, pendingKeys, cloudEnabled),
          nowMs: clock.now(),
        };
      }
      case "cloud": {
        const configured = yield* cloud.isBuildConfigured;
        if (!configured) {
          return {
            _tag: "cloud" as const,
            configured: false,
            enabled: false,
            blocked: { pendingCount: 0 },
            whitelist: { pendingCount: 0 },
            nowMs: clock.now(),
          };
        }
        const [enabled, blocked, whitelist] = yield* Effect.all([
          storage.readCloudBackupEnabled,
          cloud.readDisplayState("blocked"),
          cloud.readDisplayState("whitelist"),
        ]);
        return {
          _tag: "cloud" as const,
          configured: true,
          enabled,
          blocked: toCloudCollectionDisplay(blocked),
          whitelist: toCloudCollectionDisplay(whitelist),
          nowMs: clock.now(),
        };
      }
      case "about":
      default:
        return {
          _tag: "about" as const,
          version: clock.readVersion(),
        };
    }
  });
}

export function loadPaneData(routeId: OptionsRouteId) {
  return Effect.gen(function* () {
    const storage = yield* StorageService;
    const cloud = yield* CloudSyncService;
    const clock = yield* OptionsAppClockService;
    return yield* loadPaneDataFrom(routeId, storage, cloud, clock);
  });
}

export const OptionsMessage = UiSchema.TaggedEnum({
  ClickedNavItem: { routeId: OptionsRouteIdSchema },
  RouteChanged: { route: OptionsRoute },
  HashChanged: { routeId: OptionsRouteIdSchema },
  ClickedRetry: {},
  LoadedPane: { routeId: OptionsRouteIdSchema, pane: OptionsPaneDataSchema },
  FailedPane: { routeId: OptionsRouteIdSchema },
});

export class LoadOptionsPane extends Command.Service<LoadOptionsPane>()(
  "xblocker/options/LoadPane",
  {
    args: { routeId: OptionsRouteIdSchema },
    mode: "switch",
    success: OptionsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      const cloud = yield* CloudSyncService;
      const clock = yield* OptionsAppClockService;
      return ({ routeId }) =>
        loadPaneDataFrom(routeId, storage, cloud, clock).pipe(
          Effect.match({
            onSuccess: (pane) => OptionsMessage.LoadedPane({ routeId, pane }),
            onFailure: () => OptionsMessage.FailedPane({ routeId }),
          }),
        );
    }),
  );
}

const PaneEnterMount = Mount.make(
  "OptionsPaneEnter",
  { args: { seq: Schema.Number } },
  (node: HTMLElement, _initial, changes) =>
    Stream.runForEach(changes, ({ seq }) =>
      Effect.sync(() => {
        if (seq <= 0) return;
        if (typeof node.animate !== "function") return;
        if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
        node.animate(
          [
            { opacity: 0, transform: "translateY(6px)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: PANE_ENTER_MS, easing: PANE_ENTER_EASING },
        );
      }),
    ).pipe(Effect.as(Component.noop)),
);

const SyncHashMount = Mount.make(
  "OptionsSyncHash",
  { args: { routeId: OptionsRouteIdSchema, seq: Schema.Number } },
  (_node: HTMLElement, _initial, changes) =>
    Stream.runForEach(changes, ({ routeId, seq }) =>
      Effect.sync(() => {
        if (seq <= 0 || typeof window === "undefined") return;
        const expected = `#${routeId}`;
        if ((window.location.hash ?? "") !== expected) {
          window.location.hash = expected;
        }
      }),
    ).pipe(Effect.as(Component.noop)),
);

const OptionsPropsSchema = Schema.Struct({
  initialRouteId: OptionsRouteIdSchema,
  initialPane: Schema.NullOr(OptionsPaneDataSchema),
  initialError: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
});

export type OptionsAppProps = typeof OptionsPropsSchema.Type;

const OptionsModelSchema = Schema.Struct({
  route: OptionsRoute,
  activeRouteId: OptionsRouteIdSchema,
  pane: Schema.NullOr(OptionsPaneDataSchema),
  loadError: Schema.Boolean,
  paneSeq: Schema.Number,
  enterSeq: Schema.Number,
  version: Schema.NullOr(Schema.String),
});

function hashchangeSubscription() {
  return Subscription.make(
    "options-hashchange",
    Stream.callback<typeof OptionsMessage.Type>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = () => {
            Queue.offerUnsafe(
              queue,
              OptionsMessage.HashChanged({ routeId: routeIdFromHash(window.location.hash) }),
            );
          };
          window.addEventListener("hashchange", listener);
          return () => window.removeEventListener("hashchange", listener);
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    ),
  );
}

function renderActivePane(
  h: Html.H<typeof OptionsMessage.Type>,
  pane: OptionsPaneData | null,
  paneSeq: number,
  activeRouteId: OptionsRouteId,
  loadError: boolean,
) {
  if (loadError) {
    return h.div.class(cx(stylex.props(styles.empty), "xb-opt-empty")).children(
      h.p("Couldn't load this page."),
      h.a
        .class(cx(stylex.props(styles.linkRow), "xb-opt-link-row"))
        .attr("href", `#${activeRouteId}`)
        .on("click", () => OptionsMessage.ClickedRetry(), { preventDefault: true })
        .children("Try again"),
    );
  }
  if (!pane) return undefined;

  const key = `${pane._tag}-${paneSeq}`;
  switch (pane._tag) {
    case "general":
      return GeneralPane(h, { key, props: { initialSettings: pane.settings } });
    case "whitelist":
      return WhitelistPane(h, {
        key,
        props: { initialEntries: pane.entries, confirmRequired: pane.confirmRequired },
      });
    case "blocked-log":
      return BlockedLogPane(h, { key, props: { rows: pane.rows, nowMs: pane.nowMs } });
    case "cloud":
      return CloudPane(h, {
        key,
        props: {
          configured: pane.configured,
          initialEnabled: pane.enabled,
          initialBlocked: pane.blocked,
          initialWhitelist: pane.whitelist,
          nowMs: pane.nowMs,
        },
      });
    case "about":
    default:
      return AboutPane(h, { version: pane.version });
  }
}

export const OptionsApp = Html.component({
  name: "OptionsApp",
  props: OptionsPropsSchema,
  model: OptionsModelSchema,
  message: OptionsMessage,
}).make({
  init: ($) =>
    $.set({
      route: routeFromId($.props.initialRouteId),
      activeRouteId: $.props.initialRouteId,
      pane: $.props.initialPane,
      loadError: $.props.initialError,
      paneSeq: 0,
      enterSeq: 0,
      version: $.props.version,
    }),
  head: ({ model }) => [Head.title(`${labelForRouteId(model.activeRouteId)} · XBlocker settings`)],
  update: ($, message) => {
    const navigateToRoute = (routeId: OptionsRouteId) => {
      if (routeId === $.model.activeRouteId) {
        return $.model.loadError
          ? $.evolve({ loadError: false }).run(LoadOptionsPane.make({ routeId }))
          : $.model;
      }
      const nextRoute = routeFromId(routeId);
      return $.evolve({
        route: nextRoute,
        activeRouteId: routeId,
        loadError: false,
        enterSeq: $.model.enterSeq + 1,
      }).run(
        Router.push(OptionsRoute, nextRoute).pipe(Command.asNoop),
        LoadOptionsPane.make({ routeId }),
      );
    };

    return OptionsMessage.match(message, {
      ClickedNavItem: ({ routeId }) => navigateToRoute(routeId),
      RouteChanged: ({ route }) => {
        const routeId = routeIdFromRoute(route);
        if (routeId === $.model.activeRouteId) {
          return $.model.loadError
            ? $.evolve({ loadError: false }).run(LoadOptionsPane.make({ routeId }))
            : $.model;
        }
        return $.evolve({
          route,
          activeRouteId: routeId,
          loadError: false,
          enterSeq: $.model.enterSeq + 1,
        }).run(LoadOptionsPane.make({ routeId }));
      },
      HashChanged: ({ routeId }) => navigateToRoute(routeId),
      ClickedRetry: () =>
        $.evolve({ loadError: false }).run(
          LoadOptionsPane.make({ routeId: $.model.activeRouteId }),
        ),
      LoadedPane: ({ routeId, pane }) =>
        routeId !== $.model.activeRouteId
          ? $.model
          : $.evolve({
              pane,
              loadError: false,
              paneSeq: $.model.paneSeq + 1,
            }),
      FailedPane: ({ routeId }) =>
        routeId !== $.model.activeRouteId
          ? $.model
          : $.evolve({
              pane: null,
              loadError: true,
              paneSeq: $.model.paneSeq + 1,
            }),
    });
  },
  subscriptions: ({ model }) => [
    Router.subscription(OptionsRoute, model.route, (route) =>
      OptionsMessage.RouteChanged({ route }),
    ),
    hashchangeSubscription(),
  ],
  view: (h, model) => {
    const activeIndex = OPTIONS_ROUTES.findIndex((entry) => entry.id === model.activeRouteId);

    return h.div
      .class(cx(stylex.props(styles.root), "xb-opt-root"))
      .attr("data-xb-surface", "options")
      .onMount(SyncHashMount({ routeId: model.activeRouteId, seq: model.enterSeq }))
      .children(
        h.aside.class(cx(stylex.props(styles.rail), "xb-opt-rail")).children(
          h.div
            .class(cx(stylex.props(styles.brand), "xb-opt-brand"))
            .children(
              h.span
                .class(cx(stylex.props(styles.brandMark), "xb-opt-brand-mark"))
                .children(renderUiIcon(h, "shield", 14)),
              h.span
                .class(cx(stylex.props(styles.brandName), "xb-opt-brand-name"))
                .children("XBlocker"),
            ),
          h.nav
            .class(cx(stylex.props(styles.nav), "xb-opt-nav"))
            .attr("aria-label", "Settings sections")
            .children(
              h.span
                .class(cx(stylex.props(styles.navIndicator), "xb-opt-nav-indicator"))
                .attr("aria-hidden", "true")
                .style({ transform: `translateY(${Math.max(0, activeIndex) * 38}px)` }),
              ...OPTIONS_ROUTES.map((entry) => {
                const active = entry.id === model.activeRouteId;
                return h.a
                  .key(entry.id)
                  .class(
                    cx(
                      stylex.props(styles.navItem, active && styles.navItemActive),
                      "xb-opt-nav-item",
                    ),
                  )
                  .attrs({
                    href: `#${entry.id}`,
                    "data-route": entry.id,
                    "aria-current": active ? "page" : undefined,
                  })
                  .on("click", () => OptionsMessage.ClickedNavItem({ routeId: entry.id }), {
                    preventDefault: true,
                  })
                  .children(renderUiIcon(h, entry.icon, 18), h.span(entry.label));
              }),
            ),
          h.div
            .class(cx(stylex.props(styles.version), "xb-opt-version"))
            .children(model.version ? `v${model.version}` : ""),
        ),
        h.main
          .class(cx(stylex.props(styles.content), "xb-opt-content"))
          .onMount(PaneEnterMount({ seq: model.enterSeq }))
          .children(
            renderActivePane(h, model.pane, model.paneSeq, model.activeRouteId, model.loadError),
          ),
      );
  },
});
