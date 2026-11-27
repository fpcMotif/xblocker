import { Component, Mount } from "@effect/ui";
import { Context, Effect, Layer, Schema, Stream } from "effect";

import { createLiveNumber, type LiveNumberClock } from "./live-number";

export class LiveNumberClockService extends Context.Service<
  LiveNumberClockService,
  Partial<LiveNumberClock>
>()("xblocker/LiveNumberClockService") {
  static readonly layer: Layer.Layer<LiveNumberClockService> = Layer.succeed(
    LiveNumberClockService,
    {},
  );

  static makeLayer(clock?: Partial<LiveNumberClock>): Layer.Layer<LiveNumberClockService> {
    return Layer.succeed(LiveNumberClockService, clock ?? {});
  }
}

export const LiveNumberMount = Mount.make(
  "LiveNumber",
  { args: { value: Schema.Number } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const clock = yield* LiveNumberClockService;
      const live = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const instance = createLiveNumber(node, { clock });
          instance.set(initial.value);
          return instance;
        }),
        (instance) => Effect.sync(() => instance.destroy()),
      );
      return yield* Stream.runForEach(changes, ({ value }) =>
        Effect.sync(() => {
          live.set(value);
        }),
      ).pipe(Effect.as(Component.noop));
    }),
);
