import { describe, expect, test } from "bun:test";
import { Html, HtmlServer } from "@effect/ui/html";
import { Effect, Schema } from "effect";

import { renderUiIcon } from "../../entrypoints/lib/ui-icons.ts";

const ALL_ICONS = [
  "block",
  "mute",
  "whitelist",
  "shield",
  "settings",
  "drag",
  "check",
  "cross",
  "loading",
  "info",
] as const;

const IconSchema = Schema.Literals(ALL_ICONS);

const IconHarness = Html.component({
  name: "IconHarness",
  props: Schema.Struct({ icon: IconSchema }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => renderUiIcon(h, h.props.icon, 16),
});

describe("renderUiIcon", () => {
  test("UI-ICON-01 renders valid decorative SVG markup for every icon type", async () => {
    for (const icon of ALL_ICONS) {
      const { html } = await Effect.runPromise(HtmlServer.renderToHtml(IconHarness, { icon }));
      expect(html).toContain("<svg");
      expect(html).toContain('aria-hidden="true"');
      if (icon === "loading") {
        expect(html).toContain('class="xb-spin"');
      }
      if (icon === "drag") {
        expect(html.match(/<circle/g)?.length).toBe(6);
      }
    }
  });
});
