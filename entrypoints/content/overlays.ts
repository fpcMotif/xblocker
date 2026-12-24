import { Command, Component, Mount, Subscription, UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Button, Dialog, Field, Input, ToastProvider } from "@effect/ui-kit";
import {
  Array,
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

import { normalizeUsername } from "../../packages/storage/settings";
import { StorageService } from "../lib/storage-service";
import { renderUiIcon } from "../lib/ui-icons";
import { detectTheme, type ThemeName } from "./theme";

export const ToastTypeSchema = Schema.Literals(["info", "success", "warning"]);
export type ToastType = typeof ToastTypeSchema.Type;

export const TOAST_DURATION_MS = 3000;
export const MODAL_EXIT_MS = 200;

const MODAL_ID = "xblocker-modal";
const USERNAME_INPUT_ID = "xb-username-input";
const USERNAME_ERROR_ID = "xb-username-error";
const EMPTY_USERNAME_ERROR = "Enter a username, 1 to 15 letters, numbers or underscores.";
const THEME_SCHEMA = Schema.Literals(["dark", "light"]);

export const ToastRequestSchema = Schema.Struct({
  id: Schema.String,
  message: Schema.String,
  toastType: ToastTypeSchema,
});
export type ToastRequest = typeof ToastRequestSchema.Type;

export const ToastBusCommandSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("Add"),
    toast: ToastRequestSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Close"),
    id: Schema.String,
  }),
]);
export type ToastBusCommand = typeof ToastBusCommandSchema.Type;

export interface ToastBusShape {
  readonly commands: Stream.Stream<ToastBusCommand>;
  readonly dismiss: (id: string) => Effect.Effect<void>;
  readonly themes?: Stream.Stream<ThemeName>;
}

export class ToastBusService extends Context.Service<ToastBusService, ToastBusShape>()(
  "xblocker/ToastBusService",
) {}

export interface OverlayToastShape {
  readonly show: (message: string, toastType: ToastType) => Effect.Effect<void>;
}

export class OverlayToastService extends Context.Service<OverlayToastService, OverlayToastShape>()(
  "xblocker/OverlayToastService",
) {
  static makeLayer(showImpl: (message: string, toastType: ToastType) => void) {
    return Layer.succeed(OverlayToastService, {
      show: (message, toastType) => Effect.sync(() => showImpl(message, toastType)),
    });
  }
}

export interface OverlayDomShape {
  readonly focusUsernameInput: Effect.Effect<void>;
  readonly restoreFocus: Effect.Effect<void>;
  readonly scheduleModalDismissed: Effect.Effect<void>;
}

export class OverlayDomService extends Context.Service<OverlayDomService, OverlayDomShape>()(
  "xblocker/OverlayDomService",
) {
  static readonly noopLayer: Layer.Layer<OverlayDomService> = Layer.succeed(OverlayDomService, {
    focusUsernameInput: Effect.void,
    restoreFocus: Effect.void,
    scheduleModalDismissed: Effect.void,
  });
}

const ToastOutletMessage = UiSchema.TaggedEnum({
  Relay: { command: ToastBusCommandSchema },
});

const ToastOutlet = Html.component({
  name: "ToastOutlet",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: ToastOutletMessage,
}).make({
  init: () => ({}),
  subscriptions: () => [
    Subscription.make(
      "toast-bus",
      Stream.unwrap(
        Effect.gen(function* () {
          const bus = yield* ToastBusService;
          return bus.commands;
        }),
      ).pipe(Stream.map((command) => ToastOutletMessage.Relay({ command }))),
    ),
  ],
  update: {
    Relay: ($, { command }) =>
      command._tag === "Add"
        ? $.send(ToastProvider, {
            _tag: "RequestedAdd",
            toast: {
              id: command.toast.id,
              title: command.toast.message,
              type: command.toast.toastType,
              priority: command.toast.toastType === "warning" ? "high" : "low",
              timeout: TOAST_DURATION_MS,
            },
          })
        : $.send(ToastProvider, {
            _tag: "RequestedClose",
            id: command.id,
          }),
  },
  view: (h) => h.span.attr("hidden", ""),
});

export class DismissToast extends Command.Service<DismissToast>()("xblocker/DismissToast", {
  args: { id: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const bus = yield* ToastBusService;
      return ({ id }) => bus.dismiss(id);
    }),
  );
}

export const ToastHostMessage = UiSchema.TaggedEnum({
  ToastDismissRequested: { id: Schema.String },
  ThemeUpdated: { theme: THEME_SCHEMA },
});

export const ToastHostPropsSchema = Schema.Struct({
  theme: THEME_SCHEMA,
});

export const ToastHost = Html.component({
  name: "ToastHost",
  props: ToastHostPropsSchema,
  model: Schema.Struct({
    theme: THEME_SCHEMA,
  }),
  message: ToastHostMessage,
}).make({
  init: ({ props }) => ({ theme: props.theme }),
  subscriptions: () => [
    Subscription.make(
      "toast-theme",
      Stream.unwrap(Effect.map(ToastBusService, (bus) => bus.themes ?? Stream.empty)).pipe(
        Stream.map((theme) => ToastHostMessage.ThemeUpdated({ theme })),
      ),
    ),
  ],
  update: {
    ToastDismissRequested: ($, { id }) => $.run(DismissToast.make({ id })),
    ThemeUpdated: ($, { theme }) => $.evolve({ theme }),
  },
  view: (h, model) =>
    ToastProvider(h, {
      props: {
        topLayer: false,
        timeout: TOAST_DURATION_MS,
        limit: 8,
      },
      view: (toastProvider) =>
        toastProvider
          .viewport(
            h.div.class("xb-root xb-toast-region").attrs({
              "data-xb-theme": model.theme,
            }),
          )
          .children(
            ToastOutlet(h, {}),
            ...toastProvider.toasts.map((toast) => {
              const state =
                toast.transitionStatus === "ending" || toast.transitionStatus === "starting"
                  ? "closed"
                  : "open";
              return toastProvider
                .root({
                  element: h.div
                    .class("xb-root xb-toast")
                    .attrs({
                      "data-xb-theme": model.theme,
                      "data-state": state,
                    })
                    .on("click", () => ToastHostMessage.ToastDismissRequested({ id: toast.id }))
                    .on("keydown", (event) =>
                      event.key === "Enter"
                        ? ToastHostMessage.ToastDismissRequested({ id: toast.id })
                        : undefined,
                    ),
                  toast,
                })
                .children(
                  h.span.class("xb-toast-dot").attr("aria-hidden", "true"),
                  toastProvider.title({ element: h.span, toast }).children(toast.title ?? ""),
                );
            }),
          ),
    }),
});

export const WhitelistDialogMessage = UiSchema.TaggedEnum({
  OpenedFrame: {},
  ChangedInput: { value: Schema.String },
  SubmittedForm: {},
  CompletedSubmit: { result: Schema.Literals(["added", "exists", "failed"]) },
  DismissedDialog: {},
  ElapsedExit: {},
  SettledDialog: { open: Schema.Boolean },
});

export class SubmitWhitelistHandle extends Command.Service<SubmitWhitelistHandle>()(
  "xblocker/SubmitWhitelistHandle",
  {
    args: { username: Schema.String },
    success: WhitelistDialogMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      const toast = yield* OverlayToastService;
      return ({ username }) =>
        Effect.gen(function* () {
          const result = yield* storage.addToWhitelist(username);
          if (result === "added") {
            yield* toast.show(`Added @${username} to whitelist`, "success");
            return WhitelistDialogMessage.CompletedSubmit({ result: "added" });
          }
          if (result === "exists") {
            yield* toast.show(`@${username} is already in the whitelist`, "warning");
            return WhitelistDialogMessage.CompletedSubmit({ result: "exists" });
          }
          yield* toast.show("Could not update the whitelist. Try again.", "warning");
          return WhitelistDialogMessage.CompletedSubmit({ result: "failed" });
        });
    }),
  );
}

export class FocusInvalidUsername extends Command.Service<FocusInvalidUsername>()(
  "xblocker/FocusInvalidUsername",
  {},
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dom = yield* OverlayDomService;
      return () => dom.focusUsernameInput;
    }),
  );
}

export class RestoreOverlayFocus extends Command.Service<RestoreOverlayFocus>()(
  "xblocker/RestoreOverlayFocus",
  {},
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dom = yield* OverlayDomService;
      return () => dom.restoreFocus;
    }),
  );
}

export class ScheduleModalDismissed extends Command.Service<ScheduleModalDismissed>()(
  "xblocker/ScheduleModalDismissed",
  {},
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dom = yield* OverlayDomService;
      return () => dom.scheduleModalDismissed;
    }),
  );
}

export const WaitModalExit = Command.make("WaitModalExit", {}, () =>
  Effect.sleep(Duration.millis(MODAL_EXIT_MS)).pipe(
    Effect.as(WhitelistDialogMessage.ElapsedExit()),
  ),
);

export const WhitelistDialogLayer = Layer.mergeAll(
  DismissToast.layer,
  SubmitWhitelistHandle.layer,
  FocusInvalidUsername.layer,
  RestoreOverlayFocus.layer,
  ScheduleModalDismissed.layer,
);

const FocusInitialInputMount = Mount.make("FocusInitialInput", {}, (node: HTMLInputElement) =>
  Effect.sync(() => {
    if (typeof node.focus === "function") {
      node.focus();
    }
    return Component.noop;
  }),
);

const ModalFrameAndTrapMount = Mount.makeStream("ModalFrameAndTrap", {}, (node: HTMLDivElement) =>
  Stream.callback<null>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const frameId = requestAnimationFrame(() => {
          Queue.offerUnsafe(queue, null);
        });
        const doc = node.ownerDocument;
        const onKeydown = (event: KeyboardEvent) => {
          if (event.key !== "Tab" || !doc) return;
          if (node.hasAttribute("inert") || node.hasAttribute("data-closed")) return;
          const first = node.querySelector<HTMLElement>(`#${USERNAME_INPUT_ID}`);
          const last = node.querySelector<HTMLElement>(".xb-modal-confirm");
          if (!first || !last) return;
          const active = doc.activeElement;
          if (event.shiftKey) {
            if (active === first || !node.contains(active)) {
              event.preventDefault();
              last.focus();
            }
          } else if (active === last || !node.contains(active)) {
            event.preventDefault();
            first.focus();
          }
        };
        if (doc && typeof doc.addEventListener === "function") {
          doc.addEventListener("keydown", onKeydown);
        }
        return () => {
          cancelAnimationFrame(frameId);
          if (doc && typeof doc.removeEventListener === "function") {
            doc.removeEventListener("keydown", onKeydown);
          }
        };
      }),
      (cleanup) => Effect.sync(cleanup),
    ),
  ),
);

export const WhitelistDialogPropsSchema = Schema.Struct({
  theme: THEME_SCHEMA,
  initialEntered: Schema.optional(Schema.Boolean),
});

export const WhitelistDialogPhase = UiSchema.TaggedEnum({
  Open: {
    entered: Schema.Boolean,
    submitting: Schema.Boolean,
  },
  Closing: {},
  Closed: {},
});
export type WhitelistDialogPhase = typeof WhitelistDialogPhase.Type;

const WhitelistDialogModelSchema = Schema.Struct({
  theme: THEME_SCHEMA,
  phase: WhitelistDialogPhase,
  value: Schema.String,
  validationError: Schema.Option(Schema.String),
});

type WhitelistDialogModel = typeof WhitelistDialogModelSchema.Type;

function renderWhitelistField(
  h: Html.H<typeof WhitelistDialogMessage.Type>,
  model: WhitelistDialogModel,
) {
  return Field(h, {
    props: {
      id: USERNAME_INPUT_ID,
      invalid: Option.isSome(model.validationError) ? true : undefined,
    },
    view: (field) => {
      const errorNode = Option.isSome(model.validationError)
        ? field
            .error(h.p.class("xb-modal-error"))
            ?.children(h.span.attr("id", USERNAME_ERROR_ID).children(model.validationError.value))
        : undefined;
      return h.div.children(
        h.div.class("xb-modal-field").children(
          h.span.class("xb-modal-at").attr("aria-hidden", "true").children("@"),
          Input(h, {
            element: field
              .control(h.input)
              .attrs({
                id: USERNAME_INPUT_ID,
                type: "text",
                placeholder: "username",
                "aria-label": "Username",
                ...(Option.isNone(model.validationError)
                  ? { "aria-describedby": USERNAME_ERROR_ID }
                  : undefined),
                autocomplete: "off",
                spellcheck: "false",
              })
              .onMount(FocusInitialInputMount())
              .on("keydown", (event) =>
                event.key === "Enter" ? WhitelistDialogMessage.SubmittedForm() : undefined,
              ),
            props: { value: model.value },
            onUpdate: ({ value }) => WhitelistDialogMessage.ChangedInput({ value }),
          }),
        ),
        errorNode ??
          h.p
            .attr("id", USERNAME_ERROR_ID)
            .class("xb-modal-error")
            .attr("role", "alert")
            .attr("hidden", ""),
      );
    },
  });
}

function renderWhitelistActions(
  h: Html.H<typeof WhitelistDialogMessage.Type>,
  cancelButton: ReturnType<Html.H<typeof WhitelistDialogMessage.Type>["button"]["class"]>,
) {
  return h.div.class("xb-modal-actions").children(
    Button(h, { element: cancelButton }).children("Cancel"),
    Button(h, {
      onPress: WhitelistDialogMessage.SubmittedForm(),
    })
      .class("xb-modal-confirm")
      .children("Add to whitelist"),
  );
}

export const WhitelistDialog = Html.component({
  name: "WhitelistDialog",
  props: WhitelistDialogPropsSchema,
  model: WhitelistDialogModelSchema,
  message: WhitelistDialogMessage,
}).make({
  init: ({ props }) => ({
    theme: props.theme,
    phase: WhitelistDialogPhase.Open({
      entered: props.initialEntered ?? false,
      submitting: false,
    }),
    value: "",
    validationError: Option.none(),
  }),
  update: {
    OpenedFrame: ($) => {
      if (!WhitelistDialogPhase.is("Open")($.model.phase)) return $.model;
      return $.evolve({
        phase: WhitelistDialogPhase.Open({ entered: true, submitting: $.model.phase.submitting }),
      });
    },
    ChangedInput: ($, { value }) => $.evolve({ value, validationError: Option.none() }),
    SubmittedForm: ($) => {
      if (!WhitelistDialogPhase.is("Open")($.model.phase) || $.model.phase.submitting) {
        return $.model;
      }
      const { entered } = $.model.phase;
      const maybeUsername = Option.fromNullishOr(normalizeUsername($.model.value.trim()));
      return Option.match(maybeUsername, {
        onNone: () =>
          $.evolve({ validationError: Option.some(EMPTY_USERNAME_ERROR) }).run(
            FocusInvalidUsername.make({}),
          ),
        onSome: (username) =>
          $.evolve({
            phase: WhitelistDialogPhase.Open({ entered, submitting: true }),
            validationError: Option.none(),
          }).run(SubmitWhitelistHandle.make({ username })),
      });
    },
    CompletedSubmit: ($, { result }) => {
      if (!WhitelistDialogPhase.is("Open")($.model.phase)) {
        return $.model;
      }
      if (result === "failed") {
        return $.evolve({
          phase: WhitelistDialogPhase.Open({ entered: $.model.phase.entered, submitting: false }),
        });
      }
      return $.evolve({ phase: WhitelistDialogPhase.Closing() }).run(
        RestoreOverlayFocus.make({}),
        WaitModalExit.make({}),
      );
    },
    DismissedDialog: ($) => {
      if (!WhitelistDialogPhase.is("Open")($.model.phase)) {
        return $.model;
      }
      return $.evolve({ phase: WhitelistDialogPhase.Closing() }).run(
        RestoreOverlayFocus.make({}),
        WaitModalExit.make({}),
      );
    },
    ElapsedExit: ($) =>
      $.evolve({ phase: WhitelistDialogPhase.Closed() }).run(ScheduleModalDismissed.make({})),
    SettledDialog: ($, { open }) => (!open ? $.run(ScheduleModalDismissed.make({})) : $.model),
  },
  view: (h, model) =>
    Dialog(h, {
      props: {
        open: WhitelistDialogPhase.is("Open")(model.phase),
        topLayer: false,
        holdExit: WhitelistDialogPhase.is("Closing")(model.phase),
        disablePointerDismissal: false,
      },
      onEmit: (event) => {
        if (event._tag === "RequestedClose" && event.reason !== "focus-out") {
          return WhitelistDialogMessage.DismissedDialog();
        }
        if (event._tag === "Settled") {
          return WhitelistDialogMessage.SettledDialog({ open: event.open });
        }
        return undefined;
      },
      view: (dialog) =>
        h.div.style({ display: "contents" }).children(
          dialog.portal(h.dialog)?.children(
            dialog
              .viewport(
                h.div
                  .attr("id", MODAL_ID)
                  .class("xb-root xb-modal-backdrop")
                  .attrs({
                    "data-xb-theme": model.theme,
                    "data-state":
                      WhitelistDialogPhase.is("Open")(model.phase) && model.phase.entered
                        ? "open"
                        : "closed",
                  }),
              )
              .children(
                dialog
                  .popup(
                    h.div
                      .class("xb-modal")
                      .attrs({
                        role: "dialog",
                        "aria-modal": "true",
                        "aria-label": "Add user to whitelist",
                        "data-xb-theme": model.theme,
                      })
                      .onMount(
                        ModalFrameAndTrapMount().pipe(
                          Mount.map(() => WhitelistDialogMessage.OpenedFrame()),
                        ),
                      ),
                  )
                  .children(
                    h.div
                      .class("xb-modal-badge")
                      .attr("aria-hidden", "true")
                      .children(renderUiIcon(h, "whitelist", 20)),
                    dialog.title(h.h3).children("Add user to whitelist"),
                    dialog
                      .description(h.p)
                      .children("Whitelisted users are never blocked or muted."),
                    renderWhitelistField(h, model),
                    renderWhitelistActions(h, dialog.close(h.button.class("xb-modal-cancel"))),
                  ),
              ),
          ),
        ),
    }),
});

let toastCounter = 0;
let toastStage: HTMLElement | null = null;
let toastScope: Scope.Closeable | null = null;
let toastTheme: ThemeName | null = null;
const pendingToastQueue: ToastBusCommand[] = [];
const activeToastListeners = new Set<(command: ToastBusCommand) => void>();
const activeThemeListeners = new Set<(theme: ThemeName) => void>();

function enqueueToastCommand(command: ToastBusCommand): void {
  if (activeToastListeners.size === 0) {
    pendingToastQueue.push(command);
    return;
  }
  Array.forEach(activeToastListeners, (listener) => {
    listener(command);
  });
}

function broadcastToastTheme(theme: ThemeName): void {
  if (toastTheme === theme) return;
  toastTheme = theme;
  Array.forEach(activeThemeListeners, (listener) => {
    listener(theme);
  });
}

const liveToastBusLayer: Layer.Layer<ToastBusService> = Layer.succeed(ToastBusService, {
  commands: Stream.callback<ToastBusCommand>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (command: ToastBusCommand) => {
          Queue.offerUnsafe(queue, command);
        };
        activeToastListeners.add(listener);
        Array.forEach(pendingToastQueue.splice(0), (next) => {
          Queue.offerUnsafe(queue, next);
        });
        return () => {
          activeToastListeners.delete(listener);
        };
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  ),
  themes: Stream.callback<ThemeName>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (theme: ThemeName) => {
          Queue.offerUnsafe(queue, theme);
        };
        activeThemeListeners.add(listener);
        return () => {
          activeThemeListeners.delete(listener);
        };
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  ),
  dismiss: (id) =>
    Effect.sync(() => {
      enqueueToastCommand({ _tag: "Close", id });
    }),
});

let modalStage: HTMLElement | null = null;
let modalScope: Scope.Closeable | null = null;

function takeModalRefs(): { stage: HTMLElement | null; scope: Scope.Closeable | null } {
  const refs = { stage: modalStage, scope: modalScope };
  modalScope = null;
  modalStage = null;
  return refs;
}

function takeToastRefs(): { stage: HTMLElement | null; scope: Scope.Closeable | null } {
  const refs = { stage: toastStage, scope: toastScope };
  toastScope = null;
  toastStage = null;
  toastTheme = null;
  pendingToastQueue.length = 0;
  activeToastListeners.clear();
  activeThemeListeners.clear();
  return refs;
}

function disposeModalFromCommand(stage: HTMLElement): void {
  if (modalStage !== stage) return;
  const { scope } = takeModalRefs();
  stage.remove();
  document.getElementById(MODAL_ID)?.remove();
  if (scope) {
    queueMicrotask(() => {
      void Effect.runPromise(Scope.close(scope, Exit.void));
    });
  }
}

function disposeModalSync(): void {
  const { stage, scope } = takeModalRefs();
  if (scope) {
    Effect.runSync(Scope.close(scope, Exit.void));
  }
  stage?.remove();
  document.getElementById(MODAL_ID)?.remove();
}

function disposeToastSync(): void {
  const { stage, scope } = takeToastRefs();
  if (scope) {
    Effect.runSync(Scope.close(scope, Exit.void));
  }
  stage?.remove();
}

export async function unmountOverlays(): Promise<void> {
  const modal = takeModalRefs();
  modal.stage?.remove();
  document.getElementById(MODAL_ID)?.remove();
  if (modal.scope) {
    await Effect.runPromise(Scope.close(modal.scope, Exit.void));
  }

  const toast = takeToastRefs();
  toast.stage?.remove();
  if (toast.scope) {
    await Effect.runPromise(Scope.close(toast.scope, Exit.void));
  }
}

export function showToast(message: string, type: ToastType = "info"): void {
  const theme: ThemeName = detectTheme();
  const id = `xb-toast-${++toastCounter}`;

  if (!toastStage || !toastStage.isConnected) {
    disposeToastSync();
    const stage = document.createElement("div");
    stage.style.display = "contents";
    document.body.appendChild(stage);
    const scope = Effect.runSync(Scope.make());
    toastStage = stage;
    toastScope = scope;
    toastTheme = theme;

    const baseLayer = Layer.mergeAll(
      liveToastBusLayer,
      OverlayToastService.makeLayer(showToast),
      OverlayDomService.noopLayer,
      StorageService.layer,
    );
    const appLayer = Layer.provideMerge(WhitelistDialogLayer, baseLayer);

    enqueueToastCommand({
      _tag: "Add",
      toast: { id, message, toastType: type },
    });

    Effect.runSync(
      BrowserHost.mountEffect(ToastHost, { theme }, stage, { head: false }).pipe(
        Effect.provide(appLayer),
        Scope.provide(scope),
      ),
    );
    return;
  }

  broadcastToastTheme(theme);
  enqueueToastCommand({
    _tag: "Add",
    toast: { id, message, toastType: type },
  });
}

export function showWhitelistModal(): void {
  disposeModalSync();

  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let focusRestored = false;

  const restoreFocusOnce = () => {
    if (focusRestored) return;
    focusRestored = true;
    previouslyFocused?.focus();
  };

  const stage = document.createElement("div");
  stage.style.display = "contents";
  document.body.appendChild(stage);
  const scope = Effect.runSync(Scope.make());
  modalStage = stage;
  modalScope = scope;

  const domLayer = Layer.succeed(OverlayDomService, {
    focusUsernameInput: Effect.sync(() => {
      const input = document.getElementById(USERNAME_INPUT_ID);
      if (input instanceof HTMLElement) {
        input.focus();
      }
    }),
    restoreFocus: Effect.sync(restoreFocusOnce),
    scheduleModalDismissed: Effect.sync(() => {
      disposeModalFromCommand(stage);
    }),
  });

  const baseLayer = Layer.mergeAll(
    StorageService.layer,
    liveToastBusLayer,
    OverlayToastService.makeLayer(showToast),
    domLayer,
  );
  const appLayer = Layer.provideMerge(WhitelistDialogLayer, baseLayer);

  Effect.runSync(
    BrowserHost.mountEffect(WhitelistDialog, { theme: detectTheme() }, stage, { head: false }).pipe(
      Effect.provide(appLayer),
      Scope.provide(scope),
    ),
  );
}
