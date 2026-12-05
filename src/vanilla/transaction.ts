import { INTERNAL_runTransactionRev4 } from './internals.js'
import type { Store } from './store.js'

/**
 * Run a batch of atom writes as a single atomic write transaction on `store`.
 *
 * Every `store.set` (and every write performed through the setter passed to an
 * atom's `write`) executed inside `fn` joins the same transaction. The store
 * records the last confirmed state of every atom touched by the batch.
 *
 * - On success the batch is committed and flushed once, so observers see the
 *   complete result. Duplicate identical writes stay idempotent: an atom whose
 *   value is unchanged does not advance its epoch or notify listeners.
 * - If `fn` throws, every touched atom is restored to its state before the
 *   transaction (the most recently confirmed state) and the restored views are
 *   flushed. The original error is rethrown unchanged; a failure while
 *   recovering is attached as `cause` but never replaces it.
 *
 * The transaction is synchronous. Writes that resolve asynchronously manage
 * their own later commits through the normal store flow.
 */
export function transaction<T>(store: Store, fn: () => T): T {
  return INTERNAL_runTransactionRev4(store, fn)
}

/**
 * A named write action for {@link createTransactionRecovery}.
 *
 * `apply` may itself write several atoms; all actions in a pending batch are
 * committed together as one atomic transaction.
 */
export type TransactionAction = {
  /** Stable idempotency key used to track confirmed actions. */
  readonly id: string
  /** Perform the action's atom writes. */
  apply: () => void
}

/**
 * Coordinates a set of named write actions with a confirmed-state ledger.
 *
 * Recovery always resumes from the most recently confirmed state: actions
 * whose id was already committed are skipped, so invoking `recover` repeatedly
 * never re-commits a successful action. If a pending batch fails, the store is
 * rolled back by the transaction and the original error is preserved.
 */
export type TransactionRecovery = {
  /** Ids of actions confirmed by a successful commit. */
  readonly confirmedIds: ReadonlySet<string>
  /** The original error from the most recent failed commit/recovery, if any. */
  readonly error: unknown
  /**
   * Commit all actions that are not yet confirmed as one atomic batch.
   * Already confirmed actions are skipped.
   */
  commit: () => void
  /**
   * Resume from the last confirmed state. Equivalent to {@link commit} but
   * safe to call repeatedly: duplicate recovery does not re-apply confirmed
   * actions. Throws the original error when the pending batch cannot be
   * committed.
   */
  recover: () => void
}

/**
 * Create an idempotent recovery coordinator for named write actions.
 *
 * @param store the store all actions write to
 * @param actions the named actions, in execution order
 */
export function createTransactionRecovery(
  store: Store,
  actions: readonly TransactionAction[],
): TransactionRecovery {
  const confirmedIds = new Set<string>()
  let lastError: unknown

  const runPending = (): void => {
    const pending = actions.filter((action) => !confirmedIds.has(action.id))
    if (pending.length === 0) {
      // Everything is already confirmed: duplicate recovery is a no-op and
      // must not re-commit any successful action.
      return
    }
    const pendingIds = pending.map((action) => action.id)
    try {
      transaction(store, () => {
        for (const action of pending) {
          action.apply()
        }
      })
    } catch (error) {
      // The transaction restored every atom to the last confirmed state.
      // Keep the original failure for callers and rethrow it.
      lastError = error
      throw error
    }
    // The batch committed atomically; only now mark the actions confirmed so a
    // later recovery resumes after this point instead of re-running them.
    for (const id of pendingIds) {
      confirmedIds.add(id)
    }
  }

  return {
    confirmedIds,
    get error() {
      return lastError
    },
    commit: runPending,
    recover: runPending,
  }
}
