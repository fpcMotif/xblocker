import { describe, expect, test } from "bun:test";
import { Html, HtmlServer } from "@effect/ui/html";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, TestHost } from "@effect/ui/testing";
import { Effect, Option, Schema } from "effect";

import { AboutPane } from "../../entrypoints/options/panes/about.ts";

const AboutHarness = Html.component({
  name: "AboutHarness",
  props: Schema.Struct({ version: Schema.Option(Schema.String) }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => AboutPane(h, { version: h.props.version }),
});

describe("AboutPane", () => {
  test("OA-01 renders manifest version, repository link, shield mark, and privacy caption", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AboutHarness, { version: Option.some("1.4.0") });
        yield* play.expect(HtmlLocator.role("heading", { name: "About" })).toExist();
        yield* play.expect(Locator.text("Version 1.4.0")).toHaveText("Version 1.4.0");
        yield* play
          .expect(HtmlLocator.role("link", { name: "View source on GitHub" }))
          .toHaveAttributes({
            href: "https://github.com/daymade/Twitter-Block-Porn",
            target: "_blank",
            rel: "noopener noreferrer",
          });
        yield* play
          .expect(Locator.text("Data stays on this device unless cloud backup is turned on."))
          .toExist();
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
    );
  });

  test("OA-02 renders fallback version text when manifest version is null", async () => {
    const { html } = await Effect.runPromise(
      HtmlServer.renderToHtml(AboutHarness, { version: Option.none() }),
    );
    expect(html).toContain("Version unknown");
    expect(html).toContain("<svg");
  });
});
