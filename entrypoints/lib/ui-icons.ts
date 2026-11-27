import type { Html } from "@effect/ui/html";

import type { IconType } from "./icons";

export type UiIconType = IconType | "info";

const SVG_BASE_STYLE = {
  display: "block",
  "flex-shrink": "0",
  "pointer-events": "none",
} as const;

const DRAG_COORDS = [6, 12, 18] as const;

export function renderUiIcon<Msg>(h: Html.H<Msg>, type: UiIconType, size = 18) {
  const base = h.svg
    .attrs({
      width: String(size),
      height: String(size),
      viewBox: "0 0 24 24",
      fill: "none",
      "aria-hidden": "true",
    })
    .style(SVG_BASE_STYLE);

  switch (type) {
    case "loading":
      return base.class("xb-spin").children(
        h.circle.attrs({
          cx: "12",
          cy: "12",
          r: "9",
          stroke: "currentColor",
          "stroke-width": "2.5",
          fill: "none",
          "stroke-linecap": "round",
          "stroke-dasharray": "42",
          "stroke-dashoffset": "28",
        }),
      );
    case "drag":
      return base.children(
        ...DRAG_COORDS.flatMap((y) =>
          [9, 15].map((x) =>
            h.circle.attrs({
              cx: String(x),
              cy: String(y),
              r: "1.4",
              fill: "currentColor",
            }),
          ),
        ),
      );
    case "block":
      return base.children(
        h.circle.attrs({
          cx: "12",
          cy: "12",
          r: "10",
          stroke: "currentColor",
          "stroke-width": "2",
          fill: "none",
        }),
        h.path.attrs({
          d: "M5.5 5.5l13 13",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
        }),
      );
    case "mute":
      return base.children(
        h.path.attrs({
          d: "M11 5L6 9H2v6h4l5 4V5z",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          fill: "none",
        }),
        h.path.attrs({
          d: "M22 9l-6 6M16 9l6 6",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
        }),
      );
    case "whitelist":
      return base.children(
        h.path.attrs({
          d: "M12 3l7 3v5c0 4.5-3 8.1-7 9.5C8 19.1 5 15.5 5 11V6l7-3z",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linejoin": "round",
          fill: "none",
        }),
        h.path.attrs({
          d: "M9.2 11.8l2 2 3.8-3.8",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          fill: "none",
        }),
      );
    case "shield":
      return base.children(
        h.path.attrs({
          d: "M12 2.5l7 2.6v5.4c0 4.6-3 8.3-7 9.5-4-1.2-7-4.9-7-9.5V5.1l7-2.6z",
          fill: "currentColor",
        }),
      );
    case "settings":
      return base.children(
        h.circle.attrs({
          cx: "12",
          cy: "12",
          r: "3",
          stroke: "currentColor",
          "stroke-width": "2",
          fill: "none",
        }),
        h.path.attrs({
          d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.65 1.65 0 0 0 15 19.4a1.65 1.65 0 0 0-1 .6 1.65 1.65 0 0 0-.4 1.07V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 8.6 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.6-1.2H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 8.6a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-.6 1.65 1.65 0 0 0 .4-1.07V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9c.2.56.74.94 1.33 1H21a2 2 0 1 1 0 4h-.09A1.65 1.65 0 0 0 19.4 15Z",
          stroke: "currentColor",
          "stroke-width": "1.7",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          fill: "none",
        }),
      );
    case "check":
      return base.children(
        h.path.attrs({
          d: "M5 12.5l4.5 4.5L19 7.5",
          stroke: "currentColor",
          "stroke-width": "2.5",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          fill: "none",
        }),
      );
    case "info":
      return base.children(
        h.circle.attrs({
          cx: "12",
          cy: "12",
          r: "9",
          stroke: "currentColor",
          "stroke-width": "2",
          fill: "none",
        }),
        h.path.attrs({
          d: "M12 11v5.5",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
        }),
        h.circle.attrs({
          cx: "12",
          cy: "7.5",
          r: "1.25",
          fill: "currentColor",
        }),
      );
    case "cross":
    default:
      return base.children(
        h.path.attrs({
          d: "M7 7l10 10m0-10L7 17",
          stroke: "currentColor",
          "stroke-width": "2.5",
          "stroke-linecap": "round",
        }),
      );
  }
}
