import { Effect } from "effect";

export function tryAsync<A>(evaluate: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: evaluate,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}
