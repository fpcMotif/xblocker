import { Effect, Exit, Scope } from "effect";

export function createStageMountRegistry() {
  const mounted = new WeakMap<HTMLElement, Scope.Closeable>();

  async function unmount(root: HTMLElement): Promise<void> {
    const existing = mounted.get(root);
    if (!existing) return;
    mounted.delete(root);
    await Effect.runPromise(Scope.close(existing, Exit.void));
  }

  async function mount(
    root: HTMLElement,
    runInStage: (stage: HTMLElement, scope: Scope.Scope) => Promise<unknown>,
  ): Promise<void> {
    await unmount(root);
    const stage = document.createElement("div");
    stage.style.display = "contents";
    root.replaceChildren(stage);
    const scope = Effect.runSync(Scope.make());
    mounted.set(root, scope);
    await runInStage(stage, scope);
  }

  return { mount, unmount };
}
