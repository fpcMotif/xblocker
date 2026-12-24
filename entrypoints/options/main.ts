import { BrowserHost, BrowserRouter } from "@effect/ui/html";
import { Effect, Layer, Option, Scope } from "effect";

import type { CloudSyncDeps } from "../../packages/sync/cloud-session";
import { CloudSyncService } from "../lib/cloud-sync-service";
import { LiveNumberClockService } from "../lib/live-number-mount";
import { createStageMountRegistry } from "../lib/mount-stage";
import { StorageService } from "../lib/storage-service";
import {
  LoadOptionsPane,
  loadPaneData,
  OptionsApp,
  OptionsAppClockService,
  type OptionsAppProps,
  routeIdFromHash,
} from "./app";
import { CloudPaneLayer } from "./panes/cloud";
import { GeneralPaneLayer } from "./panes/general";
import { WhitelistPaneLayer } from "./panes/whitelist";
import { OptionsRoute as OptionsRouteUnion, type OptionsRouteId } from "./routes";
import { ensureOptionsStyles } from "./styles";

export type OptionsRoute = OptionsRouteId;

export type RenderOptionsOptions = {
  cloud?: Pick<CloudSyncDeps, "clearCloud" | "loadAdapter" | "now" | "probeConfigured">;
};

const optionsRegistry = createStageMountRegistry();

export const unmountOptions = optionsRegistry.unmount;

export async function renderOptions(
  root: HTMLElement,
  opts: RenderOptionsOptions = {},
): Promise<void> {
  ensureOptionsStyles();
  const initialRouteId = routeIdFromHash(window.location.hash);
  const serviceLayer = Layer.mergeAll(
    StorageService.layer,
    CloudSyncService.makeLayer(opts.cloud),
    OptionsAppClockService.makeLayer(opts.cloud?.now ? { now: opts.cloud.now } : undefined),
    LiveNumberClockService.layer,
  );

  const initialProps: OptionsAppProps = await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* OptionsAppClockService;
      const version = clock.readVersion();
      const loaded = yield* loadPaneData(initialRouteId).pipe(
        Effect.match({
          onSuccess: (pane) => ({ pane: Option.some(pane), loadError: false }),
          onFailure: () => ({ pane: Option.none(), loadError: true }),
        }),
      );
      return {
        initialRouteId,
        initialPane: loaded.pane,
        initialError: loaded.loadError,
        version,
      };
    }).pipe(Effect.provide(serviceLayer)),
  );

  const routerLayer = BrowserRouter.layerHash({
    routes: OptionsRouteUnion,
    scroll: false,
    focus: false,
    announce: false,
  });

  const commandLayer = Layer.mergeAll(
    LoadOptionsPane.layer,
    GeneralPaneLayer,
    WhitelistPaneLayer,
    CloudPaneLayer,
  );

  const appLayer = Layer.mergeAll(
    serviceLayer,
    routerLayer,
    Layer.provideMerge(commandLayer, Layer.mergeAll(serviceLayer, routerLayer)),
  );

  await optionsRegistry.mount(root, (stage, scope) =>
    Effect.runPromise(
      BrowserHost.mountEffect(OptionsApp, initialProps, stage).pipe(
        Effect.provide(appLayer),
        Scope.provide(scope),
      ),
    ),
  );
}

export function mountOptionsIfPresent(): void {
  const appRoot = document.getElementById("app");
  if (appRoot) {
    void renderOptions(appRoot);
  }
}

mountOptionsIfPresent();
