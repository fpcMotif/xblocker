import { Command, Component, Mount, type Renderer, UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Button } from "@effect/ui-kit";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";

import {
  blockReplies,
  countConversationReplies,
  isBatchRunning,
  isReplyArticle,
  muteReplies,
  type BatchProgress,
} from "./actions";
import { OPEN_OPTIONS_MESSAGE_TYPE } from "../lib/messaging";
import { type DockPosition, StorageService } from "../lib/storage-service";
import { renderUiIcon } from "../lib/ui-icons";
import { showToast, showWhitelistModal } from "./overlays";
import {
  computeRailY,
  exceedsJitter,
  FOLLOW_FACTOR,
  lerp,
  VIEWPORT_MARGIN,
  type Point,
  type Size,
} from "./position";
import { detectTheme } from "./theme";
import {
  ActionButtonStateSchema,
  FEEDBACK_RESET_MS,
  renderUiActionButton,
  renderUiLabeledButton,
} from "./ui-buttons";
import { TWEET_ARTICLE_SELECTOR } from "./x-dom";

export const DWELL_MS = 1000;
export const COLLAPSE_GRACE_MS = 600;

const RAIL_EDGE_OFFSET = 24;
const PUCK_SIZE = 48;
const FALLBACK_WIDTH = 48;
const FALLBACK_HEIGHT = 280;

export type RailStateName = "collapsed" | "tracking" | "settled";
export type RailState = { state: RailStateName; rendered: Point; cursor: Point };

export type ReplyRailOptions = {
  isBatchRunning?: () => boolean;
};

export const RailBatchKindSchema = Schema.Literals(["block", "mute"]);
export type RailBatchKind = typeof RailBatchKindSchema.Type;

export const RailFeedbackTargetSchema = Schema.Literals(["block", "mute", "whitelist", "settings"]);
export type RailFeedbackTarget = typeof RailFeedbackTargetSchema.Type;

export const BatchProgressSchema = Schema.Struct({
  done: Schema.Number,
  total: Schema.Number,
});

export const ReplyRailMessage = UiSchema.TaggedEnum({
  ClickedBatch: { kind: RailBatchKindSchema },
  ClickedWhitelist: {},
  OpenedWhitelist: {},
  ClickedSettings: {},
  CompletedSettings: { ok: Schema.Boolean },
  ExpandedFromPuck: {},
  ResetFeedback: { target: RailFeedbackTargetSchema },
  LoadedReplyCounts: { count: Schema.Number },
  RequestedRefreshCounts: {},
  RequestedLoadDock: {},
  IncrementedBlocked: { by: Schema.Number },
  UpdatedBatchProgress: { progress: Schema.Option(BatchProgressSchema) },
  CompletedBatch: {
    kind: RailBatchKindSchema,
    outcome: Schema.Literals(["ok", "refused", "failed", "aborted"]),
    confirmed: Schema.Number,
    skipped: Schema.Number,
    unconfirmed: Schema.Number,
  },
  FinishedDrag: {
    x: Schema.Number,
    y: Schema.Number,
  },
});
export type ReplyRailMessageType = typeof ReplyRailMessage.Type;

export interface ReplyRailActionsShape {
  readonly runBatch: (kind: RailBatchKind) => Stream.Stream<ReplyRailMessageType>;
  readonly countReplies: () => Effect.Effect<number>;
  readonly openWhitelist: () => Effect.Effect<void>;
  readonly openSettings: () => Effect.Effect<boolean>;
  readonly applyPosition: (position: DockPosition) => DockPosition | null;
  readonly expandFromPuck: () => void;
  readonly updateSide: () => void;
  readonly isDestroyed: () => boolean;
}

export class ReplyRailActionsService extends Context.Service<
  ReplyRailActionsService,
  ReplyRailActionsShape
>()("xblocker/ReplyRailActionsService") {}

export class RefreshRailCounts extends Command.Service<RefreshRailCounts>()(
  "xblocker/RefreshRailCounts",
  {
    args: {},
    success: ReplyRailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      const actions = yield* ReplyRailActionsService;
      return () =>
        Effect.gen(function* () {
          const [settings, replyTotal] = yield* Effect.all([
            storage.readSettings,
            actions.countReplies(),
          ]);
          return ReplyRailMessage.LoadedReplyCounts({
            count: Math.min(replyTotal, settings.maxReplies),
          });
        });
    }),
  );
}

class LoadRailDockPosition extends Command.Service<LoadRailDockPosition>()(
  "xblocker/LoadRailDockPosition",
  { args: {} },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      const actions = yield* ReplyRailActionsService;
      return () =>
        Effect.gen(function* () {
          const maybePosition = yield* storage.readDockPosition;
          if (Option.isSome(maybePosition) && !actions.isDestroyed()) {
            actions.applyPosition(maybePosition.value);
          }
        });
    }),
  );
}

class SaveRailDockPosition extends Command.Service<SaveRailDockPosition>()(
  "xblocker/SaveRailDockPosition",
  {
    args: { x: Schema.Number, y: Schema.Number },
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      return ({ x, y }) => storage.writeDockPosition({ x, y });
    }),
  );
}

export class OpenRailWhitelist extends Command.Service<OpenRailWhitelist>()(
  "xblocker/OpenRailWhitelist",
  {
    args: {},
    success: ReplyRailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const actions = yield* ReplyRailActionsService;
      return () => actions.openWhitelist().pipe(Effect.as(ReplyRailMessage.OpenedWhitelist()));
    }),
  );
}

class ExpandRailFromPuck extends Command.Service<ExpandRailFromPuck>()(
  "xblocker/ExpandRailFromPuck",
  { args: {} },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const actions = yield* ReplyRailActionsService;
      return () =>
        Effect.sync(() => {
          actions.expandFromPuck();
        });
    }),
  );
}

export class OpenRailSettings extends Command.Service<OpenRailSettings>()(
  "xblocker/OpenRailSettings",
  {
    args: {},
    success: ReplyRailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const actions = yield* ReplyRailActionsService;
      return () =>
        actions.openSettings().pipe(Effect.map((ok) => ReplyRailMessage.CompletedSettings({ ok })));
    }),
  );
}

export class RunRailBatch extends Command.Service<RunRailBatch>()("xblocker/RunRailBatch", {
  args: { kind: RailBatchKindSchema },
  stream: true,
  success: ReplyRailMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const actions = yield* ReplyRailActionsService;
      return ({ kind }) => actions.runBatch(kind);
    }),
  );
}

export const WaitRailFeedbackReset = Command.make(
  "WaitRailFeedbackReset",
  { args: { target: RailFeedbackTargetSchema } },
  ({ target }) =>
    Effect.sleep(Duration.millis(FEEDBACK_RESET_MS)).pipe(
      Effect.as(ReplyRailMessage.ResetFeedback({ target })),
    ),
);

export const ReplyRailLayer = Layer.mergeAll(
  RefreshRailCounts.layer,
  LoadRailDockPosition.layer,
  SaveRailDockPosition.layer,
  OpenRailWhitelist.layer,
  ExpandRailFromPuck.layer,
  OpenRailSettings.layer,
  RunRailBatch.layer,
);

const RailDragMount = Mount.makeStream(
  "RailDragMount",
  { args: { isPuck: Schema.Boolean } },
  (handle: HTMLButtonElement, { isPuck }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const actions = yield* ReplyRailActionsService;
        return Stream.callback<{
          readonly _tag: "save";
          readonly x: number;
          readonly y: number;
        }>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              let dragging = false;
              let offsetX = 0;
              let offsetY = 0;
              let downPoint: Point = { x: 0, y: 0 };

              const onPointerDown = (event: PointerEvent) => {
                if (dragging) return;
                dragging = true;
                downPoint = { x: event.clientX, y: event.clientY };
                const railEl = handle.closest<HTMLElement>(".xb-rail");
                const rect = railEl?.getBoundingClientRect();
                offsetX = rect ? event.clientX - rect.left : 0;
                offsetY = rect ? event.clientY - rect.top : 0;
                if (typeof handle.setPointerCapture === "function") {
                  handle.setPointerCapture(event.pointerId);
                }
              };

              const onPointerMove = (event: PointerEvent) => {
                if (!dragging) return;
                actions.applyPosition({ x: event.clientX - offsetX, y: event.clientY - offsetY });
              };

              const onPointerEnd = (event: PointerEvent) => {
                if (!dragging) return;
                dragging = false;
                if (typeof handle.releasePointerCapture === "function") {
                  handle.releasePointerCapture(event.pointerId);
                }
                const saved = actions.applyPosition({
                  x: event.clientX - offsetX,
                  y: event.clientY - offsetY,
                });
                actions.updateSide();
                if (saved) {
                  Queue.offerUnsafe(queue, { _tag: "save", x: saved.x, y: saved.y });
                }
                if (
                  isPuck &&
                  event.type === "pointerup" &&
                  !exceedsJitter(downPoint, { x: event.clientX, y: event.clientY })
                ) {
                  actions.expandFromPuck();
                }
              };

              handle.addEventListener("pointerdown", onPointerDown);
              handle.addEventListener("pointermove", onPointerMove);
              handle.addEventListener("pointerup", onPointerEnd);
              handle.addEventListener("pointercancel", onPointerEnd);

              return () => {
                handle.removeEventListener("pointerdown", onPointerDown);
                handle.removeEventListener("pointermove", onPointerMove);
                handle.removeEventListener("pointerup", onPointerEnd);
                handle.removeEventListener("pointercancel", onPointerEnd);
              };
            }),
            (cleanup) => Effect.sync(cleanup),
          ),
        );
      }),
    ),
);

const BumpOnIncrementMount = Mount.make(
  "BumpOnIncrement",
  { args: { bumpSeq: Schema.Number } },
  (node: HTMLSpanElement, _initialArgs, changes) =>
    Stream.runForEach(changes, ({ bumpSeq }) =>
      Effect.sync(() => {
        if (bumpSeq > 0 && typeof node.getBoundingClientRect === "function") {
          node.dataset.bump = "false";
          node.getBoundingClientRect();
          node.dataset.bump = "true";
        }
      }),
    ).pipe(Effect.as(Component.noop)),
);

export const ReplyRailPropsSchema = Schema.Struct({});

const RAIL_FEEDBACK_FIELD = {
  block: "blockState",
  mute: "muteState",
  whitelist: "whitelistState",
  settings: "settingsState",
} as const;

export const RailBatchPhase = UiSchema.TaggedEnum({
  Idle: {},
  Running: {
    kind: RailBatchKindSchema,
    progress: Schema.Option(BatchProgressSchema),
  },
});
export type RailBatchPhase = typeof RailBatchPhase.Type;

const ReplyRailModelSchema = Schema.Struct({
  blockedCount: Schema.Number,
  bumpSeq: Schema.Number,
  replyCount: Schema.Number,
  blockState: ActionButtonStateSchema,
  muteState: ActionButtonStateSchema,
  whitelistState: ActionButtonStateSchema,
  settingsState: ActionButtonStateSchema,
  batchPhase: RailBatchPhase,
});

type ReplyRailModel = typeof ReplyRailModelSchema.Type;

function renderRailPuck(h: Html.H<ReplyRailMessageType>, model: ReplyRailModel) {
  const blockedText = String(model.blockedCount);
  const emptyBlocked = model.blockedCount === 0;
  return Button(h)
    .class("xb-puck")
    .attrs({
      "data-action": "drag",
      "aria-label": `XBlocker — ${blockedText} blocked this session`,
    })
    .onMount(RailDragMount({ isPuck: true }).pipe(Mount.map(mapDragFinished)))
    .on(
      "keydown",
      (event) =>
        event.key === "Enter" || event.key === " "
          ? ReplyRailMessage.ExpandedFromPuck()
          : undefined,
      { preventDefault: true },
    )
    .children(
      renderUiIcon(h, "shield", 22),
      h.span
        .class("xb-puck-count")
        .attrs(emptyBlocked ? { hidden: "" } : {})
        .onMount(BumpOnIncrementMount({ bumpSeq: model.bumpSeq }))
        .children(blockedText),
    );
}

function renderRailFooter(h: Html.H<ReplyRailMessageType>, model: ReplyRailModel) {
  const blockedText = String(model.blockedCount);
  const emptyBlocked = model.blockedCount === 0;
  return h.div.class("xb-rail-footer").children(
    h.div.class("xb-rail-footer-actions").children(
      renderUiActionButton(h, {
        action: "whitelist",
        icon: "whitelist",
        label: "Whitelist",
        state: model.whitelistState,
        onPress: ReplyRailMessage.ClickedWhitelist(),
      }),
      renderUiActionButton(h, {
        action: "settings",
        icon: "settings",
        label: "Open XBlocker settings",
        state: model.settingsState,
        onPress: ReplyRailMessage.ClickedSettings(),
      }),
    ),
    h.span
      .class("xb-session")
      .attrs({
        title: "Blocked this session",
        hidden: emptyBlocked ? "" : undefined,
      })
      .children(
        renderUiIcon(h, "shield", 14),
        h.span
          .class("xb-session-count")
          .onMount(BumpOnIncrementMount({ bumpSeq: model.bumpSeq }))
          .children(blockedText),
        "blocked",
      ),
    Button(h)
      .class("xb-btn xb-rail-handle")
      .attrs({
        "data-action": "drag",
        "aria-label": "Move XBlocker rail",
        title: "Move XBlocker rail",
      })
      .onMount(RailDragMount({ isPuck: false }).pipe(Mount.map(mapDragFinished)))
      .children(renderUiIcon(h, "drag", 16)),
  );
}

function renderRailBody(h: Html.H<ReplyRailMessageType>, model: ReplyRailModel) {
  const progressFor = (kind: RailBatchKind) =>
    RailBatchPhase.is("Running")(model.batchPhase) && model.batchPhase.kind === kind
      ? Option.getOrNull(model.batchPhase.progress)
      : null;

  return h.div.class("xb-rail-body").children(
    renderUiLabeledButton(h, {
      action: "block",
      icon: "block",
      label: "Block all replies",
      text: "Block all",
      variant: "hero",
      state: model.blockState,
      count: model.replyCount,
      disabled: RailBatchPhase.is("Running")(model.batchPhase) && model.batchPhase.kind !== "block",
      progress: progressFor("block"),
      onPress: ReplyRailMessage.ClickedBatch({ kind: "block" }),
    }),
    renderUiLabeledButton(h, {
      action: "mute",
      icon: "mute",
      label: "Mute all replies",
      text: "Mute all",
      variant: "secondary",
      state: model.muteState,
      count: model.replyCount,
      disabled: RailBatchPhase.is("Running")(model.batchPhase) && model.batchPhase.kind !== "mute",
      progress: progressFor("mute"),
      onPress: ReplyRailMessage.ClickedBatch({ kind: "mute" }),
    }),
    renderRailFooter(h, model),
  );
}

export const ReplyRailComponent = Html.component({
  name: "ReplyRailComponent",
  props: ReplyRailPropsSchema,
  model: ReplyRailModelSchema,
  message: ReplyRailMessage,
}).make({
  init: () => ({
    blockedCount: 0,
    bumpSeq: 0,
    replyCount: 0,
    blockState: "idle" as const,
    muteState: "idle" as const,
    whitelistState: "idle" as const,
    settingsState: "idle" as const,
    batchPhase: RailBatchPhase.Idle(),
  }),
  update: {
    ClickedBatch: ($, { kind }) => {
      if ($.model.blockState !== "idle" || $.model.muteState !== "idle") {
        return $.model;
      }
      return $.evolve({
        batchPhase: RailBatchPhase.Running({ kind, progress: Option.none() }),
        blockState: kind === "block" ? ("busy" as const) : ("idle" as const),
        muteState: kind === "mute" ? ("busy" as const) : ("idle" as const),
      }).run(RunRailBatch.make({ kind }));
    },
    UpdatedBatchProgress: ($, { progress }) => {
      if (!RailBatchPhase.is("Running")($.model.batchPhase)) return $.model;
      return $.evolve({
        batchPhase: RailBatchPhase.Running({ kind: $.model.batchPhase.kind, progress }),
      });
    },
    CompletedBatch: ($, { kind, outcome, confirmed }) => {
      if (outcome === "aborted") {
        return $.evolve({
          batchPhase: RailBatchPhase.Idle(),
          blockState: "idle" as const,
          muteState: "idle" as const,
        });
      }
      const nextState =
        outcome === "failed" || outcome === "refused" ? ("error" as const) : ("success" as const);
      const addedBlocked = kind === "block" && outcome === "ok" ? confirmed : 0;
      return $.evolve({
        batchPhase: RailBatchPhase.Idle(),
        blockedCount: $.model.blockedCount + addedBlocked,
        bumpSeq: addedBlocked > 0 ? $.model.bumpSeq + 1 : $.model.bumpSeq,
        blockState: kind === "block" ? nextState : ("idle" as const),
        muteState: kind === "mute" ? nextState : ("idle" as const),
      }).run(WaitRailFeedbackReset.make({ target: kind }), RefreshRailCounts.make({}));
    },
    ClickedWhitelist: ($) => {
      if ($.model.whitelistState !== "idle") {
        return $.model;
      }
      return $.evolve({ whitelistState: "busy" as const }).run(OpenRailWhitelist.make({}));
    },
    OpenedWhitelist: ($) =>
      $.evolve({ whitelistState: "success" as const }).run(
        WaitRailFeedbackReset.make({ target: "whitelist" }),
      ),
    ClickedSettings: ($) => {
      if ($.model.settingsState !== "idle") {
        return $.model;
      }
      return $.evolve({ settingsState: "busy" as const }).run(OpenRailSettings.make({}));
    },
    CompletedSettings: ($, { ok }) =>
      $.evolve({ settingsState: ok ? ("success" as const) : ("error" as const) }).run(
        WaitRailFeedbackReset.make({ target: "settings" }),
      ),
    ResetFeedback: ($, { target }) => $.evolve({ [RAIL_FEEDBACK_FIELD[target]]: "idle" as const }),
    LoadedReplyCounts: ($, { count }) => $.evolve({ replyCount: count }),
    RequestedRefreshCounts: ($) => $.run(RefreshRailCounts.make({})),
    RequestedLoadDock: ($) => $.run(LoadRailDockPosition.make({})),
    IncrementedBlocked: ($, { by }) =>
      $.evolve({
        blockedCount: $.model.blockedCount + by,
        bumpSeq: by > 0 ? $.model.bumpSeq + 1 : $.model.bumpSeq,
      }),
    ExpandedFromPuck: ($) => $.run(ExpandRailFromPuck.make({})),
    FinishedDrag: ($, { x, y }) => $.run(SaveRailDockPosition.make({ x, y })),
  },
  view: (h, model) =>
    h.div
      .style({ display: "contents" })
      .children(renderRailPuck(h, model), renderRailBody(h, model)),
});

export class ReplyRail {
  root: HTMLDivElement;
  private state: RailStateName = "collapsed";
  private cursor: Point = { x: 0, y: 0 };
  private rendered: Point = { x: 0, y: 0 };
  private anchorPoint: Point = { x: 0, y: 0 };
  private anchorTime: number | null = null;
  private needAnchor = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private rafId: number | null = null;
  private homePos: DockPosition | null = null;
  private lastArticle: Element | null = null;
  private lastArticleIsReply = false;
  private scrollRafId: number | null = null;
  private resizeRafId: number | null = null;
  private destroyed = false;
  private readonly scope: Scope.Closeable;
  private readonly uiRoot: Renderer.Root<
    unknown,
    ReplyRailMessageType,
    globalThis.Record<string, never>
  >;
  private readonly isBatchRunning: () => boolean;

  constructor(options: ReplyRailOptions = {}) {
    this.isBatchRunning = options.isBatchRunning ?? isBatchRunning;
    this.root = document.createElement("div");
    this.root.id = "xblocker-reply-rail";
    this.root.className = "xb-root xb-rail";
    this.root.dataset.xbSurface = "reply-rail";
    this.root.dataset.xbTheme = detectTheme();
    this.root.dataset.state = "collapsed";
    this.root.dataset.side = "right";
    this.root.setAttribute("role", "group");
    this.root.setAttribute("aria-label", "XBlocker reply actions");
    this.root.style.right = "16px";
    this.root.style.top = "30%";

    this.scope = Effect.runSync(Scope.make());

    const actionsLayer = Layer.succeed(ReplyRailActionsService, {
      runBatch: (kind) => this.runBatchStream(kind),
      countReplies: () => Effect.sync(() => countConversationReplies()),
      openWhitelist: () => Effect.sync(() => showWhitelistModal()),
      openSettings: () =>
        Effect.promise(async () => {
          try {
            await chrome.runtime.sendMessage({ type: OPEN_OPTIONS_MESSAGE_TYPE });
            return true;
          } catch {
            showToast("Open XBlocker settings from your browser's extensions menu.", "info");
            return false;
          }
        }),
      applyPosition: (position) => {
        this.applyPosition(position);
        return this.homePos;
      },
      expandFromPuck: () => this.expandFromPuck(),
      updateSide: () => this.updateSide(),
      isDestroyed: () => this.destroyed,
    });

    const baseLayer = Layer.mergeAll(StorageService.layer, actionsLayer);
    const appLayer = Layer.provideMerge(ReplyRailLayer, baseLayer);

    this.uiRoot = Effect.runSync(
      BrowserHost.mountEffect(ReplyRailComponent, {}, this.root, { head: false }).pipe(
        Effect.provide(appLayer),
        Scope.provide(this.scope),
      ),
    );
  }

  private runBatchStream(kind: RailBatchKind): Stream.Stream<ReplyRailMessageType> {
    if (this.isBatchRunning()) {
      showToast("A bulk action is already running. Wait for it to finish.", "info");
      return Stream.make(
        ReplyRailMessage.CompletedBatch({
          kind,
          outcome: "refused",
          confirmed: 0,
          skipped: 0,
          unconfirmed: 0,
        }),
      );
    }

    return Stream.unwrap(
      Effect.sync(() => {
        const run = kind === "block" ? blockReplies : muteReplies;
        return Stream.callback<ReplyRailMessageType>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              let cancelled = false;
              void (async () => {
                try {
                  const summary = await run((progress) => {
                    if (!cancelled && !this.destroyed) {
                      Queue.offerUnsafe(
                        queue,
                        ReplyRailMessage.UpdatedBatchProgress({ progress: Option.some(progress) }),
                      );
                    }
                  });
                  if (cancelled || this.destroyed) {
                    return;
                  }
                  if (!summary) {
                    Queue.offerUnsafe(
                      queue,
                      ReplyRailMessage.CompletedBatch({
                        kind,
                        outcome: "aborted",
                        confirmed: 0,
                        skipped: 0,
                        unconfirmed: 0,
                      }),
                    );
                    return;
                  }
                  if (summary.confirmed > 0) {
                    const verb = kind === "block" ? "Blocked" : "Muted";
                    const noun = summary.confirmed === 1 ? "reply" : "replies";
                    const skipped = summary.skipped ? `, skipped ${summary.skipped}` : "";
                    showToast(`${verb} ${summary.confirmed} ${noun}${skipped}`, "success");
                    Queue.offerUnsafe(
                      queue,
                      ReplyRailMessage.CompletedBatch({
                        kind,
                        outcome: "ok",
                        confirmed: summary.confirmed,
                        skipped: summary.skipped,
                        unconfirmed: summary.unconfirmed,
                      }),
                    );
                  } else if (summary.unconfirmed > 0) {
                    showToast(
                      `Direct ${kind} failed. Please stay signed in to X and retry.`,
                      "warning",
                    );
                    Queue.offerUnsafe(
                      queue,
                      ReplyRailMessage.CompletedBatch({
                        kind,
                        outcome: "failed",
                        confirmed: 0,
                        skipped: summary.skipped,
                        unconfirmed: summary.unconfirmed,
                      }),
                    );
                  } else {
                    if (summary.skipped > 0) {
                      const noun = summary.skipped === 1 ? "reply" : "replies";
                      showToast(`Skipped ${summary.skipped} protected ${noun}`, "info");
                    }
                    Queue.offerUnsafe(
                      queue,
                      ReplyRailMessage.CompletedBatch({
                        kind,
                        outcome: "ok",
                        confirmed: 0,
                        skipped: summary.skipped,
                        unconfirmed: 0,
                      }),
                    );
                  }
                } finally {
                  Queue.endUnsafe(queue);
                }
              })();
              return () => {
                cancelled = true;
              };
            }),
            (cancel) => Effect.sync(cancel),
          ),
        );
      }),
    );
  }

  mount(): void {
    this.destroyed = false;
    if (!this.root.isConnected) {
      document.body.appendChild(this.root);
    }
    const viewport = this.viewport();
    const { width } = this.measure();
    this.rendered = {
      x: Math.max(VIEWPORT_MARGIN, viewport.width - width - RAIL_EDGE_OFFSET),
      y: Math.max(VIEWPORT_MARGIN, viewport.height * 0.3),
    };
    this.applyTransform();
    this.refreshReplyCounts();
    this.uiRoot.send(ReplyRailMessage.RequestedLoadDock());
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelCollapse();
    this.stopFollowLoop();
    if (this.scrollRafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
    if (this.resizeRafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = null;
    }
    this.root.remove();
    Effect.runSync(Scope.close(this.scope, Exit.void));
  }

  getState(): RailState {
    return {
      state: this.state,
      rendered: { ...this.rendered },
      cursor: { ...this.cursor },
    };
  }

  incrementBlocked(by = 1): void {
    if (this.destroyed) return;
    this.uiRoot.send(ReplyRailMessage.IncrementedBlocked({ by }));
  }

  setProgress(progress: BatchProgress | null): void {
    if (this.destroyed) return;
    this.uiRoot.send(
      ReplyRailMessage.UpdatedBatchProgress({ progress: Option.fromNullishOr(progress) }),
    );
  }

  refreshReplyCounts(): void {
    if (this.destroyed) return;
    this.uiRoot.send(ReplyRailMessage.RequestedRefreshCounts());
  }

  handleMouseMove(event: MouseEvent): void {
    this.cursor = { x: event.clientX, y: event.clientY };

    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    if (this.root.contains(target)) {
      this.cancelCollapse();
      if (this.state !== "collapsed") {
        this.settle();
      }
      return;
    }

    if (isSuppressedTarget(target)) {
      this.collapseNow();
      return;
    }

    if (this.isBatchRunning()) {
      if (this.state !== "collapsed") {
        this.cancelCollapse();
        this.settle();
      }
      return;
    }

    const article = target.closest(TWEET_ARTICLE_SELECTOR);
    if (article && this.isReplyArticleCached(article)) {
      if (hasOpenModalDialog()) {
        this.collapseNow();
        return;
      }
      this.cancelCollapse();
      if (this.state === "collapsed") {
        this.anchorPoint = { ...this.cursor };
        this.needAnchor = true;
        this.setState("tracking");
        this.startFollowLoop();
        this.refreshReplyCounts();
      } else if (exceedsJitter(this.anchorPoint, this.cursor)) {
        this.anchorPoint = { ...this.cursor };
        this.needAnchor = true;
        if (this.state === "settled") {
          this.setState("tracking");
          this.startFollowLoop();
        }
      }
      return;
    }

    if (this.state !== "collapsed") {
      this.settle();
      this.scheduleCollapse();
    }
  }

  handleKeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape") {
      return;
    }
    if (event.target instanceof Element && event.target.closest(".xb-modal-backdrop")) {
      return;
    }
    const focusWasInside = this.root.contains(document.activeElement);
    this.collapseNow();
    if (focusWasInside) {
      this.root.querySelector<HTMLButtonElement>(".xb-puck")?.focus();
    }
  }

  handleScroll(): void {
    if (this.state === "collapsed") {
      return;
    }
    if (typeof window.requestAnimationFrame !== "function") {
      this.clampToViewport();
      return;
    }
    if (this.scrollRafId !== null) {
      return;
    }
    this.scrollRafId = window.requestAnimationFrame(() => {
      this.scrollRafId = null;
      this.clampToViewport();
    });
  }

  handleResize(): void {
    if (typeof window.requestAnimationFrame !== "function") {
      this.clampToViewport();
      return;
    }
    if (this.resizeRafId !== null) {
      return;
    }
    this.resizeRafId = window.requestAnimationFrame(() => {
      this.resizeRafId = null;
      this.clampToViewport();
    });
  }

  private clampToViewport(): void {
    if (this.homePos) {
      this.applyPosition(this.homePos);
    }
    if (this.state === "collapsed") {
      return;
    }
    const viewport = this.viewport();
    const { height } = this.measure();
    this.rendered.y = clampY(this.rendered.y, height, viewport);
    this.applyTransform();
  }

  private isReplyArticleCached(article: Element): boolean {
    if (article !== this.lastArticle) {
      this.lastArticle = article;
      this.lastArticleIsReply = isReplyArticle(article);
    }
    return this.lastArticleIsReply;
  }

  step(nowMs?: number): void {
    const now = nowMs ?? performance.now();

    if (this.state === "tracking") {
      if (this.needAnchor || this.anchorTime === null) {
        this.anchorTime = now;
        this.needAnchor = false;
      } else if (now - this.anchorTime >= DWELL_MS) {
        this.settle();
      }
    }

    const viewport = this.viewport();
    const { height } = this.measure();
    if (this.state === "tracking") {
      const target = computeRailY(this.cursor.y, height, viewport);
      this.rendered.y = prefersReducedMotion()
        ? target
        : lerp(this.rendered.y, target, FOLLOW_FACTOR);
    } else if (this.state === "settled") {
      this.rendered.y = clampY(this.rendered.y, height, viewport);
    }
    this.applyTransform();
  }

  private updateSide(): void {
    const opensRight =
      this.homePos !== null && this.homePos.x + PUCK_SIZE / 2 < this.viewport().width / 2;
    this.root.dataset.side = opensRight ? "left" : "right";
  }

  private applyPosition(position: DockPosition): void {
    const { width, height } = this.measure();
    const viewport = this.viewport();
    const maxX = Math.max(VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, viewport.height - height - VIEWPORT_MARGIN);
    const x = Math.min(Math.max(position.x, VIEWPORT_MARGIN), maxX);
    const y = Math.min(Math.max(position.y, VIEWPORT_MARGIN), maxY);
    this.homePos = { x, y };
    this.rendered.x = x;
    if (this.state === "collapsed") {
      this.rendered.y = y;
    }
    this.root.style.right = "auto";
    this.root.style.left = `${x}px`;
    this.root.style.top = `${y}px`;
  }

  private expandFromPuck(): void {
    this.cancelCollapse();
    this.settle();
  }

  private setState(state: RailStateName): void {
    if (this.state === "collapsed" && state !== "collapsed") {
      this.updateSide();
    }
    this.state = state;
    this.root.dataset.state = state;
  }

  private settle(): void {
    if (this.state !== "settled") {
      this.setState("settled");
    }
    this.stopFollowLoop();
  }

  private collapseNow(): void {
    this.cancelCollapse();
    if (this.state !== "collapsed") {
      this.setState("collapsed");
    }
    this.stopFollowLoop();
    this.anchorTime = null;
    this.needAnchor = false;
    this.applyTransform();
  }

  private scheduleCollapse(): void {
    this.cancelCollapse();
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.collapseNow();
    }, COLLAPSE_GRACE_MS);
  }

  private cancelCollapse(): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private applyTransform(): void {
    if (this.state === "collapsed") {
      this.root.style.transform = "";
      return;
    }
    const homeY = this.homePos ? this.homePos.y : this.viewport().height * 0.3;
    this.root.style.transform = `translate3d(0, ${this.rendered.y - homeY}px, 0)`;
  }

  private measure(): Size {
    const rect = this.root.getBoundingClientRect();
    return {
      width: rect.width || this.root.offsetWidth || FALLBACK_WIDTH,
      height: rect.height || this.root.offsetHeight || FALLBACK_HEIGHT,
    };
  }

  private viewport(): Size {
    return { width: window.innerWidth || 0, height: window.innerHeight || 0 };
  }

  private startFollowLoop(): void {
    if (this.rafId !== null || typeof window.requestAnimationFrame !== "function") {
      return;
    }
    const tick = () => {
      if (this.state !== "tracking") {
        this.rafId = null;
        return;
      }
      this.step();
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private stopFollowLoop(): void {
    if (this.rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
  }
}

function mapDragFinished(event: { readonly x: number; readonly y: number }): ReplyRailMessageType {
  return ReplyRailMessage.FinishedDrag({ x: event.x, y: event.y });
}

function clampY(y: number, height: number, viewport: Size): number {
  const max = Math.max(VIEWPORT_MARGIN, viewport.height - height - VIEWPORT_MARGIN);
  return Math.min(Math.max(y, VIEWPORT_MARGIN), max);
}

function isSuppressedTarget(target: Element): boolean {
  return (
    target.closest(
      'input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="dialog"][aria-modal="true"]',
    ) !== null
  );
}

function hasOpenModalDialog(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
