import { setTimeout as delay } from "node:timers/promises";

function isDeadlock(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, cause } = error as { code?: string; cause?: unknown };

  return (
    code === "ER_LOCK_DEADLOCK" || (cause !== undefined && isDeadlock(cause))
  );
}

/** Retry the entire transaction after InnoDB has rolled back a deadlock victim. */
export async function retryDeadlockedTransaction<T>(
  run: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 2 || !isDeadlock(error)) throw error;
      await delay(10 * (attempt + 1));
    }
  }
}
