import {
  INTERNAL_getBuildingBlocksRev4 as INTERNAL_getBuildingBlocks,
  INTERNAL_KEY_registerAbortHandler as KEY_registerAbortHandler,
  INTERNAL_KEY_unregisterAbortHandler as KEY_unregisterAbortHandler,
} from '../vanilla/internals.js'
import type { INTERNAL_Store as Store } from '../vanilla/internals.js'

export const isPromiseLike = (x: unknown): x is PromiseLike<unknown> =>
  typeof (x as PromiseLike<unknown>)?.then === 'function'

/**
 * A read session belongs to a single hook instance and identifies every
 * asynchronous read it makes through a monotonically increasing generation.
 *
 * The generation advances only when the hook starts following a brand new
 * continuable chain (a new raw promise that is not part of the chain it
 * already follows). Abort-driven continuation stays inside one generation,
 * because it is still the same logical read. A completion only settles the
 * continuable of the current generation, so a late resolution or rejection
 * arriving after Suspense or a transition cancelled the read is ignored.
 */
export type ReadSession = {
  /** Monotonically increasing generation of asynchronous reads. */
  n: number
  /** The entry of the continuable currently consumed by this hook. */
  entry: Entry | undefined
}

export const createReadSession = (): ReadSession => ({
  n: 0,
  entry: undefined,
})

/** Internal bookkeeping for one continuable promise chain. */
type Entry = {
  /** The continuable promise handed to consumers. */
  continuable: Promise<unknown>
  /** Settle the continuable; a no-op once a newer generation took over. */
  settle: (result: unknown, isError: boolean) => void
  /** Remove every abort handler this chain registered. */
  dispose: () => void
}

// One registry per store, keyed by the raw promise currently followed. When a
// chain continues after an abort, the entry is re-keyed to the new promise and
// the old key is removed, so there is never more than one live abort handler
// per promise and stale chains leave nothing behind.
const entryMaps = new WeakMap<Store, WeakMap<PromiseLike<unknown>, Entry>>()

const getEntryMap = (store: Store) => {
  let entryMap = entryMaps.get(store)
  if (!entryMap) {
    entryMap = new WeakMap()
    entryMaps.set(store, entryMap)
  }
  return entryMap
}

export const createContinuablePromise = <T>(
  store: Store,
  promise: PromiseLike<T>,
  getValue: () => PromiseLike<T> | T,
  session: ReadSession,
): Promise<unknown> => {
  const buildingBlocks = INTERNAL_getBuildingBlocks(store)
  const registerAbortHandler = buildingBlocks[KEY_registerAbortHandler]
  const unregisterAbortHandler = buildingBlocks[KEY_unregisterAbortHandler]
  const entryMap = getEntryMap(store)

  const existing = entryMap.get(promise)
  if (existing) {
    // Re-render, remount, or abort-continuation onto a promise this chain
    // already owns: reuse the exact continuable so React's `use()` and
    // useSyncExternalStore see a stable identity.
    session.entry = existing
    return existing.continuable
  }

  // A genuinely new read starts a new chain and supersedes the hook's previous
  // generation. The old continuable keeps its own terminal state for any
  // render still holding it, but can no longer settle through this session.
  const generation = ++session.n
  // Release the previous chain's abort handlers immediately; its result is
  // late by definition and must not reach the current consumer.
  session.entry?.dispose()

  // Abort handlers registered along this chain, so they can all be released if
  // the generation is superseded before it settles.
  const abortHandlers: {
    raw: PromiseLike<unknown>
    handler: () => void
  }[] = []

  let resolveContinuable!: (value: unknown) => void
  let rejectContinuable!: (reason: unknown) => void
  const continuable = new Promise<unknown>((resolve, reject) => {
    resolveContinuable = resolve
    rejectContinuable = reject
  })

  let disposed = false
  const dispose = () => {
    if (disposed) {
      return
    }
    disposed = true
    for (const { raw, handler } of abortHandlers) {
      unregisterAbortHandler(buildingBlocks, store, raw, handler)
    }
    abortHandlers.length = 0
  }

  const isCurrent = () => session.n === generation && !disposed

  const created: Entry = {
    continuable,
    settle: (result, isError) => {
      if (!isCurrent()) {
        return
      }
      dispose()
      if (isError) {
        rejectContinuable(result)
      } else {
        resolveContinuable(result)
      }
    },
    dispose,
  }

  // The raw promise currently followed by this chain.
  let curr: PromiseLike<T> = promise

  const onFulfilled = (me: PromiseLike<T>) => (value: T) => {
    if (curr === me) {
      created.settle(value, false)
    }
  }
  const onRejected = (me: PromiseLike<T>) => (error: unknown) => {
    if (curr === me) {
      created.settle(error, true)
    }
  }
  const onAbort = () => {
    if (!isCurrent()) {
      return
    }
    try {
      const nextValue = getValue()
      if (isPromiseLike(nextValue)) {
        // Continue the same chain onto the atom's replacement promise.
        const previous = curr
        curr = nextValue
        entryMap.set(nextValue, created)
        entryMap.delete(previous)
        unregisterAbortHandler(buildingBlocks, store, previous, onAbort)
        const index = abortHandlers.findIndex((h) => h.raw === previous)
        if (index !== -1) {
          abortHandlers.splice(index, 1)
        }
        nextValue.then(onFulfilled(nextValue), onRejected(nextValue))
        registerAbortHandler(buildingBlocks, store, nextValue, onAbort)
        abortHandlers.push({ raw: nextValue, handler: onAbort })
      } else {
        created.settle(nextValue, false)
      }
    } catch (error) {
      created.settle(error, true)
    }
  }

  // Track the chain on its opening raw promise.
  entryMap.set(promise, created)
  promise.then(onFulfilled(promise), onRejected(promise))
  registerAbortHandler(buildingBlocks, store, promise, onAbort)
  abortHandlers.push({ raw: promise, handler: onAbort })

  session.entry = created
  return continuable
}
