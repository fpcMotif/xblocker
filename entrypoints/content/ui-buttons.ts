import type { Html } from "@effect/ui/html";
import { Button } from "@effect/ui-kit";
import { Schema } from "effect";

import { renderUiIcon, type UiIconType } from "../lib/ui-icons";

export const FEEDBACK_RESET_MS = 1400;

export const ActionButtonStateSchema = Schema.Literals(["idle", "busy", "success", "error"]);
export type ActionButtonState = typeof ActionButtonStateSchema.Type;

export const FEEDBACK_ICON_MAP = {
  busy: "loading",
  success: "check",
  error: "cross",
} as const;

export function renderIconSlots<Msg>(
  h: Html.H<Msg>,
  mainIcon: UiIconType,
  state: ActionButtonState,
  size = 18,
) {
  return [
    h.span
      .class("xb-icon xb-icon-main")
      .attr("aria-hidden", "true")
      .children(renderUiIcon(h, mainIcon, size)),
    h.span
      .class("xb-icon xb-icon-status")
      .attr("aria-hidden", "true")
      .children(state === "idle" ? undefined : renderUiIcon(h, FEEDBACK_ICON_MAP[state], size)),
  ] as const;
}

export function renderUiActionButton<Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly action: string;
    readonly icon: UiIconType;
    readonly label: string;
    readonly state: ActionButtonState;
    readonly disabled?: boolean;
    readonly onPress: Msg;
  },
) {
  return Button(h, {
    props: { disabled: opts.disabled === true },
    onPress: opts.onPress,
  })
    .class("xb-btn")
    .attrs({
      "data-action": opts.action,
      "data-state": opts.state,
      "aria-label": opts.label,
      title: opts.label,
      "aria-busy": opts.state === "busy" ? "true" : undefined,
    })
    .children(...renderIconSlots(h, opts.icon, opts.state));
}

export function renderUiLabeledButton<Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly action: string;
    readonly icon: UiIconType;
    readonly label: string;
    readonly text: string;
    readonly variant?: "hero" | "secondary";
    readonly state: ActionButtonState;
    readonly count: number;
    readonly disabled?: boolean;
    readonly progress: { readonly done: number; readonly total: number } | null;
    readonly onPress: Msg;
  },
) {
  const hasProgress = opts.progress !== null && opts.progress.total > 0;
  const builder = Button(h, {
    props: { disabled: opts.disabled === true },
    onPress: opts.onPress,
  })
    .class("xb-btn xb-btn-labeled")
    .attrs({
      "data-action": opts.action,
      "data-variant": opts.variant ?? "secondary",
      "data-state": opts.state,
      "aria-label": opts.label,
      title: opts.label,
      "aria-busy": opts.state === "busy" ? "true" : undefined,
      "data-progress": hasProgress ? "true" : undefined,
    });

  const styled =
    hasProgress && opts.progress
      ? builder.style({ "--xb-progress": String(opts.progress.done / opts.progress.total) })
      : builder;

  return styled.children(
    h.span.class("xb-btn-icon").children(...renderIconSlots(h, opts.icon, opts.state)),
    h.span
      .class("xb-btn-text")
      .children(
        hasProgress && opts.progress ? `${opts.progress.done} / ${opts.progress.total}` : opts.text,
      ),
    h.span
      .class("xb-count")
      .attrs(opts.count > 0 ? {} : { hidden: "", "aria-hidden": "true" })
      .children(String(opts.count)),
  );
}
