import { Html } from "@effect/ui/html";
import * as stylex from "@stylexjs/stylex";
import { Option } from "effect";

import { cx } from "../../lib/cx";
import { renderUiIcon } from "../../lib/ui-icons";
import { optionsShellStyles as styles } from "../options-shell.stylex";

const REPO_URL = "https://github.com/daymade/Twitter-Block-Porn";

export function AboutPane<M>(h: Html.H<M>, props: { readonly version: Option.Option<string> }) {
  return h.div.class(cx(stylex.props(styles.paneForm), "xb-opt-pane-form")).children(
    h.div
      .class(cx(stylex.props(styles.paneHeader), "xb-opt-pane-header"))
      .children(
        h.h1.class(cx(stylex.props(styles.paneHeaderH1))).children("About"),
        h.p.class(cx(stylex.props(styles.paneHeaderP))).children("Build information and links."),
      ),
    h.div.class(cx(stylex.props(styles.card, styles.aboutCard), "xb-opt-card")).children(
      h.div
        .class(cx(stylex.props(styles.aboutMark), "xb-opt-about-mark"))
        .children(renderUiIcon(h, "shield", 18)),
      h.p.class(cx(stylex.props(styles.aboutVersion), "xb-opt-about-version")).children(
        Option.match(props.version, {
          onNone: () => "Version unknown",
          onSome: (version) => `Version ${version}`,
        }),
      ),
      h.p
        .class(cx(stylex.props(styles.aboutTagline), "xb-opt-about-tagline"))
        .children("Local-first reply-spam blocking for X, with optional private cloud backup."),
      h.a
        .class(cx(stylex.props(styles.linkRow), "xb-opt-link-row"))
        .style({ marginBottom: "16px" })
        .attrs({
          href: REPO_URL,
          target: "_blank",
          rel: "noopener noreferrer",
        })
        .children("View source on GitHub"),
      h.p
        .class(cx(stylex.props(styles.rowCaption), "xb-opt-row-caption"))
        .children("Data stays on this device unless cloud backup is turned on."),
    ),
  );
}
