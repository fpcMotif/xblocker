import { BrowserHost } from "@effect/ui/html";
import { Effect, Layer, Scope } from "effect";

import { CloudSyncService } from "../lib/cloud-sync-service";
import type { LiveNumberClock } from "../lib/live-number";
import { LiveNumberClockService } from "../lib/live-number-mount";
import { createStageMountRegistry } from "../lib/mount-stage";
import { StorageService } from "../lib/storage-service";
import { XB_FONT_STACK } from "../lib/design-tokens";
import type { CloudSyncDeps } from "../../packages/sync/cloud-session";
import { PopupApp, PopupCommandLayers, type PopupProps } from "./app";

export type { SyncRowState } from "./app";

export type RenderPopupOptions = Pick<CloudSyncDeps, "loadAdapter" | "now" | "probeConfigured"> & {
  clock?: Partial<LiveNumberClock>;
};

const POPUP_STYLES_ID = "xblocker-popup-styles";
const popupRegistry = createStageMountRegistry();

function ensurePopupStyles(): void {
  if (document.getElementById(POPUP_STYLES_ID)) return;

  const style = document.createElement("style");
  style.id = POPUP_STYLES_ID;
  style.textContent = `
		:root {
			color-scheme: light dark;
		}

		body {
			width: 360px;
			margin: 0;
			font-family: ${XB_FONT_STACK};
			-webkit-font-smoothing: antialiased;
		}

		.xb-switch {
			box-sizing: border-box;
			padding: 0;
		}

		.xb-switch-thumb {
			position: absolute;
			top: 2px;
			left: 2px;
			width: 14px;
			height: 14px;
			border-radius: 50%;
			background: oklch(1 0 0);
			transition: transform 160ms var(--xb-ease-out);
			pointer-events: none;
		}

		.xb-switch::after { content: ""; position: absolute; inset: -4px; }
		.xb-switch[aria-checked="true"],
		.xb-switch:checked {
			background: var(--xb-primary);
			border-color: var(--xb-primary);
		}
		.xb-switch[aria-checked="true"] .xb-switch-thumb,
		.xb-switch:checked .xb-switch-thumb {
			transform: translateX(16px);
		}
		.xb-switch:active .xb-switch-thumb { transform: scale(0.88); }
		.xb-switch[aria-checked="true"]:active .xb-switch-thumb,
		.xb-switch:checked:active .xb-switch-thumb {
			transform: translateX(16px) scale(0.88);
		}

		.xb-toggle-row + .xb-toggle-row { border-top: 1px solid var(--xb-border); }
		.xb-toggle-title { transition: transform 200ms var(--xb-ease-out); }
		.xb-footer-button svg { transition: transform 250ms var(--xb-ease-out); }

		.xb-telltale[data-state="idle"] {
			border-color: var(--xb-success);
			background: var(--xb-success);
		}
		.xb-telltale[data-state="syncing"] {
			border-color: var(--xb-primary);
			background: var(--xb-primary);
			animation: xb-breathe 900ms ease-in-out infinite;
		}
		.xb-telltale[data-state="error"] {
			border-color: var(--xb-danger);
			background: var(--xb-danger);
			animation: xb-blink-error 900ms ease-in-out 1;
		}
		@keyframes xb-breathe {
			0%, 100% { opacity: 1; }
			50% { opacity: 0.4; }
		}
		@keyframes xb-blink-error {
			0%, 100% { opacity: 1; }
			15% { opacity: 0.25; }
			30% { opacity: 1; }
			45% { opacity: 0.25; }
			60% { opacity: 1; }
		}

		.xb-sync-button { min-width: 9ch; }
		.xb-sync-button:disabled { opacity: 0.45; cursor: default; }
		.xb-sync-button:active:not(:disabled) { transform: scale(0.96); }
		.xb-footer-button:active { transform: scale(0.98); }
		.xb-spin { animation: xb-spin 0.8s linear infinite; }
		@keyframes xb-spin {
			from { transform: rotate(0deg); }
			to { transform: rotate(360deg); }
		}

		@media (hover: hover) and (pointer: fine) {
			.xb-sync-button:not(:disabled):hover { background: var(--xb-track); }
			.xb-ghost-link:hover { color: var(--xb-ink); }
			.xb-footer-button:hover { background: var(--xb-track); }
			.xb-footer-button:hover svg { transform: rotate(45deg); }
			.xb-toggle-row:hover .xb-toggle-title { transform: translateX(2px); }
			.xb-footer-button:hover .xb-footer-chevron { transform: translateX(2px); color: var(--xb-ink); }
		}

		@media (prefers-reduced-motion: reduce) {
			.xb-popup, .xb-popup *, .xb-popup *::before, .xb-popup *::after {
				animation-duration: 0.01ms !important;
				animation-iteration-count: 1 !important;
				transition-property: opacity !important;
				transition-duration: 120ms !important;
			}
			.xb-telltale[data-state="syncing"] {
				animation: none !important;
				opacity: 0.7 !important;
			}
		}
	`;
  document.head.appendChild(style);
}

export const unmountPopup = popupRegistry.unmount;

export async function renderPopup(root: HTMLElement, opts: RenderPopupOptions = {}): Promise<void> {
  ensurePopupStyles();
  const cloudLayer = CloudSyncService.makeLayer(opts);
  const initialProps: PopupProps = await Effect.runPromise(
    Effect.gen(function* () {
      const storage = yield* StorageService;
      const [settings, whitelist, cloudBackupEnabled, stats] = yield* Effect.all([
        storage.readSettings,
        storage.getWhitelist,
        storage.readCloudBackupEnabled,
        storage.getBlockedStats,
      ]);
      return {
        blocked: stats.blocked,
        muted: stats.muted,
        whitelistCount: whitelist.length,
        cloudBackupEnabled,
        settings,
      };
    }).pipe(Effect.provide(StorageService.layer)),
  );

  const baseLayer = Layer.mergeAll(
    StorageService.layer,
    cloudLayer,
    LiveNumberClockService.makeLayer(opts.clock),
  );
  const appLayer = Layer.provideMerge(PopupCommandLayers, baseLayer);

  await popupRegistry.mount(root, (stage, scope) =>
    Effect.runPromise(
      BrowserHost.mountEffect(PopupApp, initialProps, stage).pipe(
        Effect.provide(appLayer),
        Scope.provide(scope),
      ),
    ),
  );
}

export function mountPopupIfPresent(opts: RenderPopupOptions = {}): void {
  const appRoot = document.getElementById("app");
  if (appRoot) {
    void renderPopup(appRoot, opts);
  }
}

mountPopupIfPresent();
