import { Route } from "@effect/ui";
import { Array, Option } from "effect";

import type { UiIconType } from "../lib/ui-icons";

export type OptionsRouteId = "about" | "blocked-log" | "cloud" | "general" | "whitelist";

export const OptionsRoute = Route.union({
  general: Route.make("/general"),
  whitelist: Route.make("/whitelist"),
  "blocked-log": Route.make("/blocked-log"),
  cloud: Route.make("/cloud"),
  about: Route.make("/about"),
  fallback: Route.make("/*"),
});

export type OptionsRouteValue = typeof OptionsRoute.Type;

export const OPTIONS_ROUTES: ReadonlyArray<{
  readonly id: OptionsRouteId;
  readonly label: string;
  readonly icon: UiIconType;
}> = [
  { id: "general", label: "General", icon: "settings" },
  { id: "whitelist", label: "Whitelist", icon: "whitelist" },
  { id: "blocked-log", label: "Blocked log", icon: "block" },
  { id: "cloud", label: "Cloud backup", icon: "shield" },
  { id: "about", label: "About", icon: "info" },
];

const routeBuilders: globalThis.Record<OptionsRouteId, () => OptionsRouteValue> = {
  general: OptionsRoute.general,
  whitelist: OptionsRoute.whitelist,
  "blocked-log": OptionsRoute["blocked-log"],
  cloud: OptionsRoute.cloud,
  about: OptionsRoute.about,
};

export function routeIdFromRoute(route: OptionsRouteValue): OptionsRouteId {
  return OptionsRoute.guards.fallback(route) ? "general" : route._tag;
}

export function routeFromId(id: OptionsRouteId): OptionsRouteValue {
  return routeBuilders[id]();
}

export function labelForRouteId(id: OptionsRouteId): string {
  const maybeRoute = Array.findFirst(OPTIONS_ROUTES, (entry) => entry.id === id);
  return Option.isSome(maybeRoute) ? maybeRoute.value.label : "General";
}
