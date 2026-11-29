import { settleMicrotasks } from "../helpers/timers.ts";
import { storageFake } from "../setup.ts";

export type Step = { delay: number; start: () => Promise<unknown> };

export async function runInterleaved(
  steps: readonly Step[],
  maxRounds = 400,
): Promise<PromiseSettledResult<unknown>[]> {
  storageFake.useManualDispatch();
  const running: Promise<unknown>[] = [];
  let open = steps.length;
  const markDone = (): number => {
    open -= 1;
    return open;
  };
  const lastStart = Math.max(0, ...steps.map((step) => step.delay));
  for (let round = 0; round < maxRounds; round++) {
    for (const step of steps) {
      if (step.delay === round) {
        const task = step.start();
        running.push(task);
        void task.then(markDone, markDone);
      }
    }
    storageFake.flush();
    await settleMicrotasks();
    if (round >= lastStart && open === 0 && storageFake.pendingCount() === 0) break;
  }
  storageFake.flush();
  await settleMicrotasks();
  return Promise.allSettled(running);
}

export async function readFlushed<T>(read: () => Promise<T>): Promise<T> {
  const task = read();
  for (let round = 0; round < 20; round++) {
    storageFake.flush();
    await settleMicrotasks();
  }
  return task;
}
