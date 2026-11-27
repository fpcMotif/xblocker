import { Command, Component, Mount, UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Context, Duration, Effect, Exit, Layer, Schema, Scope } from "effect";

import {
  addToWhitelist,
  blockTweet,
  extractUsernameFromTweet,
  getConversationReplies,
  muteTweet,
  type DirectActionType,
} from "./actions";
import { showToast } from "./overlays";
import { detectTheme } from "./theme";
import { ActionButtonStateSchema, FEEDBACK_RESET_MS, renderUiActionButton } from "./ui-buttons";
import { CONFIRMATION_SHEET_CONFIRM_SELECTOR, intentFromClick } from "./x-dom";

export type QuickBlockMode = "inline" | "auto-confirm" | "off";

export const DEFAULT_QUICK_BLOCK_MODE: QuickBlockMode = "auto-confirm";

const CONSOLE_CLASS = "xb-console";
const AUTO_CONFIRM_WINDOW_MS = 2000;
const THEME_SCHEMA = Schema.Literals(["dark", "light"]);
export const CursorConsoleActionSchema = Schema.Literals(["block", "mute", "whitelist"]);
export type CursorConsoleAction = typeof CursorConsoleActionSchema.Type;

export function normalizeQuickBlockMode(raw: unknown): QuickBlockMode {
  if (raw === "inline" || raw === "auto-confirm" || raw === "off") {
    return raw;
  }
  return DEFAULT_QUICK_BLOCK_MODE;
}

export function resolveQuickBlockMode(): QuickBlockMode {
  return normalizeQuickBlockMode(import.meta.env["VITE_QUICK_BLOCK_MODE"]);
}

export type QuickBlockOptions = {
  mode: QuickBlockMode;
  onActed?: (kind: DirectActionType) => void;
  now?: () => number;
};

export interface CursorConsoleActionsShape {
  readonly runAction: (action: CursorConsoleAction, username: string) => Effect.Effect<boolean>;
}

export class CursorConsoleActionsService extends Context.Service<
  CursorConsoleActionsService,
  CursorConsoleActionsShape
>()("xblocker/CursorConsoleActionsService") {}

export const CursorConsoleMessage = UiSchema.TaggedEnum({
  ClickedAction: { action: CursorConsoleActionSchema },
  ActionCompleted: { action: CursorConsoleActionSchema, ok: Schema.Boolean },
  FeedbackReset: { action: CursorConsoleActionSchema },
});

export class ExecuteCursorAction extends Command.Service<ExecuteCursorAction>()(
  "xblocker/ExecuteCursorAction",
  {
    args: { action: CursorConsoleActionSchema, username: Schema.String },
    success: CursorConsoleMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const actions = yield* CursorConsoleActionsService;
      return ({ action, username }) =>
        actions
          .runAction(action, username)
          .pipe(Effect.map((ok) => CursorConsoleMessage.ActionCompleted({ action, ok })));
    }),
  );
}

export const WaitCursorFeedbackReset = Command.make(
  "WaitCursorFeedbackReset",
  { args: { action: CursorConsoleActionSchema } },
  ({ action }) =>
    Effect.sleep(Duration.millis(FEEDBACK_RESET_MS)).pipe(
      Effect.as(CursorConsoleMessage.FeedbackReset({ action })),
    ),
);

export const CursorConsoleLayer = ExecuteCursorAction.layer;

const StopConsoleClickMount = Mount.make("StopConsoleClick", {}, (node: HTMLDivElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onClick = (event: Event) => {
        event.stopPropagation();
      };
      node.addEventListener("click", onClick);
      return () => {
        node.removeEventListener("click", onClick);
      };
    }),
    (cleanup) => Effect.sync(cleanup),
  ).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop)),
);

export const CursorConsolePropsSchema = Schema.Struct({
  username: Schema.String,
  theme: THEME_SCHEMA,
});

const STATE_FIELD = {
  block: "blockState",
  mute: "muteState",
  whitelist: "whitelistState",
} as const;

export const CursorConsoleComponent = Html.component({
  name: "CursorConsoleComponent",
  props: CursorConsolePropsSchema,
  model: Schema.Struct({
    username: Schema.String,
    theme: THEME_SCHEMA,
    blockState: ActionButtonStateSchema,
    muteState: ActionButtonStateSchema,
    whitelistState: ActionButtonStateSchema,
  }),
  message: CursorConsoleMessage,
}).make({
  init: ({ props }) => ({
    username: props.username,
    theme: props.theme,
    blockState: "idle" as const,
    muteState: "idle" as const,
    whitelistState: "idle" as const,
  }),
  update: {
    ClickedAction: ($, { action }) => {
      const field = STATE_FIELD[action];
      if ($.model[field] !== "idle") {
        return $.model;
      }
      return $.evolve({ [field]: "busy" as const }).run(
        ExecuteCursorAction.make({ action, username: $.model.username }),
      );
    },
    ActionCompleted: ($, { action, ok }) =>
      $.evolve({
        [STATE_FIELD[action]]: ok ? ("success" as const) : ("error" as const),
      }).run(WaitCursorFeedbackReset.make({ action })),
    FeedbackReset: ($, { action }) => $.evolve({ [STATE_FIELD[action]]: "idle" as const }),
  },
  view: (h, model) =>
    h.div
      .class(`xb-root ${CONSOLE_CLASS}`)
      .attrs({
        "data-xb-theme": model.theme,
        role: "group",
        "aria-label": `XBlocker quick actions for @${model.username}`,
      })
      .onMount(StopConsoleClickMount())
      .children(
        renderUiActionButton(h, {
          action: "block",
          icon: "block",
          label: `Block @${model.username}`,
          state: model.blockState,
          onPress: CursorConsoleMessage.ClickedAction({ action: "block" }),
        }),
        renderUiActionButton(h, {
          action: "mute",
          icon: "mute",
          label: `Mute @${model.username}`,
          state: model.muteState,
          onPress: CursorConsoleMessage.ClickedAction({ action: "mute" }),
        }),
        renderUiActionButton(h, {
          action: "whitelist",
          icon: "whitelist",
          label: `Whitelist @${model.username}`,
          state: model.whitelistState,
          onPress: CursorConsoleMessage.ClickedAction({ action: "whitelist" }),
        }),
      ),
});

let consoleSeq = 0;

export class QuickBlock {
  private readonly mode: QuickBlockMode;
  private readonly onActed: (kind: DirectActionType) => void;
  private readonly now: () => number;
  private observer: MutationObserver | null = null;
  private sheetWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingNativeAction: { kind: DirectActionType; at: number } | null = null;
  private readonly mountedConsoles = new Map<HTMLElement, { readonly scope: Scope.Closeable }>();

  private readonly nativeActionListener = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const intent = intentFromClick(target);
    if (intent) {
      this.pendingNativeAction = { kind: intent, at: this.now() };
      this.startSheetWatch();
    } else if (!target.closest(CONFIRMATION_SHEET_CONFIRM_SELECTOR)) {
      this.pendingNativeAction = null;
      this.stopSheetWatch();
    }
  };

  constructor(options: QuickBlockOptions) {
    this.mode = options.mode;
    this.onActed = options.onActed ?? (() => {});
    this.now = options.now ?? (() => performance.now());
  }

  mount(): void {
    if (this.mode === "off") {
      return;
    }
    if (this.mode === "inline") {
      this.observer = new MutationObserver(() => {
        this.scan();
      });
      this.observer.observe(document.body, { childList: true, subtree: true });
      this.scan();
      return;
    }
    document.addEventListener("click", this.nativeActionListener, true);
  }

  destroy(): void {
    this.stopSheetWatch();
    this.observer?.disconnect();
    this.observer = null;
    document.removeEventListener("click", this.nativeActionListener, true);
    for (const [stage, entry] of this.mountedConsoles) {
      stage.remove();
      Effect.runSync(Scope.close(entry.scope, Exit.void));
    }
    this.mountedConsoles.clear();
  }

  private startSheetWatch(): void {
    if (!this.observer) {
      this.observer = new MutationObserver(() => {
        this.scan();
      });
      this.observer.observe(document.body, { childList: true, subtree: true });
    }
    if (this.sheetWatchTimer !== null) {
      clearTimeout(this.sheetWatchTimer);
    }
    this.sheetWatchTimer = setTimeout(() => {
      this.sheetWatchTimer = null;
      this.stopSheetWatch();
    }, AUTO_CONFIRM_WINDOW_MS);
    this.scan();
  }

  private stopSheetWatch(): void {
    if (this.sheetWatchTimer !== null) {
      clearTimeout(this.sheetWatchTimer);
      this.sheetWatchTimer = null;
    }
    if (this.mode === "auto-confirm") {
      this.observer?.disconnect();
      this.observer = null;
    }
  }

  scan(): void {
    if (this.mode === "inline") {
      this.injectConsoles();
    } else if (this.mode === "auto-confirm") {
      this.tryAutoConfirm();
    }
  }

  private injectConsoles(): void {
    for (const article of getConversationReplies()) {
      if (article.querySelector(`.${CONSOLE_CLASS}`)) {
        continue;
      }
      const username = extractUsernameFromTweet(article);
      if (!username) {
        continue;
      }
      if (article instanceof HTMLElement && !article.style.position) {
        article.style.position = "relative";
      }
      const stage = document.createElement("div");
      stage.style.display = "contents";
      article.appendChild(stage);
      const scope = Effect.runSync(Scope.make());
      this.mountedConsoles.set(stage, { scope });

      const actionsLayer = Layer.succeed(CursorConsoleActionsService, {
        runAction: (action, targetUsername) =>
          action === "whitelist"
            ? Effect.promise(() => this.whitelistOnly(targetUsername))
            : Effect.promise(() => this.act(action, article)),
      });
      const appLayer = Layer.provideMerge(CursorConsoleLayer, actionsLayer);
      const key = `console-${++consoleSeq}`;

      Effect.runSync(
        BrowserHost.mountEffect(CursorConsoleComponent, { username, theme: detectTheme() }, stage, {
          head: false,
          key,
        }).pipe(Effect.provide(appLayer), Scope.provide(scope)),
      );
    }
  }

  private async act(kind: DirectActionType, article: Element): Promise<boolean> {
    const result = await (kind === "block" ? blockTweet(article) : muteTweet(article));

    if (result.status === "blocked" || result.status === "muted") {
      if (article instanceof HTMLElement) {
        article.dataset.xbBlocked = "true";
      }
      this.onActed(kind);
      showToast(`${kind === "block" ? "Blocked" : "Muted"} @${result.username}`, "success");
      return true;
    }
    if (result.status === "skipped") {
      showToast(`@${result.username} is whitelisted`, "info");
      return true;
    }
    showToast(`Could not ${kind}. Stay signed in to X and retry.`, "warning");
    return false;
  }

  private async whitelistOnly(username: string): Promise<boolean> {
    const result = await addToWhitelist(username);
    if (result === "added") {
      showToast(`Added @${username} to whitelist`, "success");
      return true;
    }
    if (result === "exists") {
      showToast(`@${username} is already in the whitelist`, "warning");
      return true;
    }
    showToast("Could not update the whitelist. Try again.", "warning");
    return false;
  }

  private tryAutoConfirm(): void {
    const confirm = document.querySelector(CONFIRMATION_SHEET_CONFIRM_SELECTOR);
    if (!(confirm instanceof HTMLElement) || confirm.dataset.xbAutoConfirmed === "true") {
      return;
    }
    const pending = this.pendingNativeAction;
    if (!pending || this.now() - pending.at > AUTO_CONFIRM_WINDOW_MS) {
      return;
    }
    this.pendingNativeAction = null;
    confirm.dataset.xbAutoConfirmed = "true";
    confirm.click();
    this.stopSheetWatch();
  }
}
