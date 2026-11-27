import { Route } from "@effect/ui";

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

export function routeIdFromRoute(route: OptionsRouteValue): OptionsRouteId {
  return route._tag === "fallback" ? "general" : route._tag;
}

export function routeFromId(id: OptionsRouteId): OptionsRouteValue {
  switch (id) {
    case "general":
      return OptionsRoute.general();
    case "whitelist":
      return OptionsRoute.whitelist();
    case "blocked-log":
      return OptionsRoute["blocked-log"]();
    case "cloud":
      return OptionsRoute.cloud();
    case "about":
    default:
      return OptionsRoute.about();
  }
}

export function labelForRouteId(id: OptionsRouteId): string {
  return OPTIONS_ROUTES.find((entry) => entry.id === id)?.label ?? "General";
}
