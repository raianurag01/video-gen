import { AsyncLocalStorage } from "async_hooks";

/**
 * Which piece of work a paid call is charged to, when the caller has no draft.
 *
 * The topic pipeline makes research, script, TTS and video calls several
 * layers down from where the run starts. Threading an id through every one of
 * those signatures is how a call gets missed; it was missed, and every topic
 * run's spend reached the ledger with no id and no cap. A scope set once at
 * the top reaches every await beneath it.
 */
export interface SpendScope {
  /** Recorded as the ledger's draftId, so per-draft totals work unchanged. */
  id: string;
  /** Cap for this scope, overriding the per-draft default. */
  maxUsd?: number;
}

const store = new AsyncLocalStorage<SpendScope>();

export function withSpendScope<T>(scope: SpendScope, fn: () => Promise<T>): Promise<T> {
  return store.run(scope, fn);
}

export function currentSpendScope(): SpendScope | undefined {
  return store.getStore();
}
