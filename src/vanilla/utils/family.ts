import type { Atom } from '../atom.js'
import {
  INTERNAL_KEY_abortPromise as KEY_abortPromise,
  INTERNAL_KEY_atomStateMap as KEY_atomStateMap,
  INTERNAL_KEY_flushCallbacks as KEY_flushCallbacks,
  INTERNAL_KEY_mountedMap as KEY_mountedMap,
  INTERNAL_KEY_unmountAtom as KEY_unmountAtom,
  INTERNAL_getBuildingBlocksRev4 as getBuildingBlocks,
  INTERNAL_isPromiseLike as isPromiseLike,
} from '../internals.js'
import type { INTERNAL_Store } from '../internals.js'
import { getDefaultStore } from '../store.js'
import type { Store } from '../store.js'

/**
 * Lifecycle-bound atom family.
 *
 * The classic `atomFamily` is a Map from param to atom config: entries live
 * forever unless `remove` is called, and `remove` only drops the Map entry —
 * the store keeps atom state, mounted effects and pending continuations until
 * the atom objects become unreachable. Two problems follow for large lists
 * keyed by id:
 *
 * 1. deleting a row never releases the derived caches / effects of its
 *    family entry;
 * 2. reusing a key quickly can surface the previous record when an old
 *    continuation writes back through the shared identity.
 *
 * This factory keeps the exact classic calling convention and event API while
 * binding every entry to a generation and, optionally, to a store and to the
 * membership of a list atom. Disposing a key retires its generation, cancels
 * its in-flight submissions, aborts pending atom reads/effects and tears the
 * atom down in the store. Recreating the same key always yields a brand new
 * atom identity; callbacks captured from the old generation can only ever
 * reach the detached old instance.
 */

/** Reason why a family entry was retired. */
export type FamilyRemoveReason =
  'remove' | 'dispose' | 'ownership' | 'clear' | 'should-remove'

/** A lifecycle event emitted when a family entry is created or retired. */
export type FamilyEvent<Key, AtomType extends Atom<unknown>> =
  | {
      readonly type: 'create'
      readonly key: Key
      readonly generation: number
      readonly atom: AtomType
    }
  | {
      readonly type: 'remove'
      readonly key: Key
      readonly generation: number
      readonly atom: AtomType
      readonly reason: FamilyRemoveReason
    }

/** Work run by {@link AtomFamily.submit}; receives a generation-scoped signal. */
export type FamilyWork<T> = (signal: AbortSignal) => Promise<T> | T

/** Outcome of the first (owning) submission for a key generation. */
export type FamilySettledOutcome<T> =
  | {
      readonly status: 'success'
      readonly ok: true
      readonly value: T
      readonly generation: number
      readonly operationId: number
    }
  | {
      readonly status: 'cancelled'
      readonly ok: false
      readonly generation: number
      readonly operationId: number
      readonly reason?: unknown
    }
  | {
      readonly status: 'error'
      readonly ok: false
      readonly generation: number
      readonly operationId: number
      readonly error: unknown
    }

/**
 * Outcome returned by {@link AtomFamily.submit}.
 *
 * A repeated trigger while the generation already has an in-flight run gets a
 * `duplicate` outcome instead of starting a second execution. `join` resolves
 * to the owning run's settled outcome, so the duplicate caller can recover
 * the real result without knowing any internal step.
 */
export type FamilyOperationOutcome<T> =
  | FamilySettledOutcome<T>
  | {
      readonly status: 'duplicate'
      readonly ok: false
      readonly generation: number
      readonly operationId: number
      readonly activeOperationId: number
      readonly join: () => Promise<FamilySettledOutcome<T>>
    }

/** Handle for the active single-flight submission of a key generation. */
export interface FamilyOperation<T = unknown> {
  readonly id: number
  readonly key: unknown
  readonly generation: number
  readonly signal: AbortSignal
  readonly settled: boolean
  readonly result: Promise<FamilySettledOutcome<T>>
  cancel(reason?: unknown): void
}

/** Result of an explicit {@link AtomFamily.dispose} call. */
export interface FamilyDisposeResult {
  /** Whether a live entry was retired. */
  readonly removed: boolean
  readonly key: unknown
  /** Generation of the retired entry (`undefined` when the key was unknown). */
  readonly generation: number | undefined
  readonly atom: Atom<unknown> | undefined
  /** Number of in-flight submissions cancelled by the disposal. */
  readonly cancelledOperations: number
  /** Whether store-level teardown (unmount/abort/purge) ran. */
  readonly storeCleaned: boolean
  readonly reason: FamilyRemoveReason
}

/** Options for {@link atomFamily}. */
export interface AtomFamilyOptions<Key> {
  /** Param equality; defaults to `Object.is`. */
  readonly areEqual?: (a: Key, b: Key) => boolean
  /**
   * Store used for deterministic teardown. Defaults to the global default
   * store for list binding. React callers should pass the store from
   * `useStore`.
   */
  readonly store?: Store
  /**
   * List atom whose membership owns key lifetime. The family subscribes to
   * it and retires entries for keys that disappear from the list.
   * The list may hold keys directly or items mapped through `keyOf`.
   */
  readonly listAtom?: Atom<readonly unknown[]>
  /** Maps a list item to its family key when `listAtom` holds items. */
  readonly keyOf?: (item: unknown) => Key
  /**
   * When `false`, removal only drops the family cache entry (the classic
   * `atomFamily` behaviour). Generation guards and submission dedupe still
   * apply. Defaults to `true`.
   */
  readonly lifecycle?: boolean
}

/** Options for {@link AtomFamily.dispose}. */
export interface FamilyDisposeOptions {
  /** Store to tear the atom down in; defaults to the bound store. */
  readonly store?: Store
  readonly reason?: FamilyRemoveReason
  /** Run store-level teardown when a store is available. Defaults to `true`. */
  readonly teardown?: boolean
}

/** Options for {@link AtomFamily.submit}. */
export interface FamilySubmitOptions {
  /** An external signal; aborting it cancels the submission. */
  readonly signal?: AbortSignal
}

/**
 * A lifecycle-aware atom family. The call signature and the classic methods
 * (`getParams`, `remove`, `setShouldRemove`, `unstable_listen`) are
 * compatible with the original `atomFamily` from `jotai-family`.
 */
export interface AtomFamily<Key, AtomType extends Atom<unknown>> {
  (key: Key): AtomType
  /** All params currently cached, in creation order. */
  getParams(): Iterable<Key>
  /**
   * Classic removal: drops the cache entry, retires the generation and
   * cancels its submissions, and tears the atom down in the bound store.
   */
  remove(key: Key): void
  /** Register an eviction predicate run on creation/get and immediately. */
  setShouldRemove(
    shouldRemove: ((createdAt: number, key: Key) => boolean) | null,
  ): void
  /** Fires on entry creation and retirement. Returns an unsubscribe function. */
  unstable_listen(
    callback: (event: FamilyEvent<Key, AtomType>) => void,
  ): () => void
  /** Alias of {@link AtomFamily.unstable_listen} with the same event shape. */
  subscribe(callback: (event: FamilyEvent<Key, AtomType>) => void): () => void

  /** Whether the key currently has a live entry. */
  has(key: Key): boolean
  /** Live keys in creation order. */
  keys(): Iterable<Key>
  /** Live `[key, atom]` pairs in creation order. */
  entries(): Iterable<readonly [Key, AtomType]>
  /** Current generation for the key (increments on every recreate). */
  generation(key: Key): number | undefined
  /** Explicit disposal with a structured, caller-checkable result. */
  dispose(key: Key, options?: FamilyDisposeOptions): FamilyDisposeResult
  /**
   * Bind key lifetime to a list atom. Keys missing from the list are
   * disposed with reason `ownership`. Returns an unbind function.
   */
  bindList(
    listAtom: Atom<readonly unknown[]>,
    keyOf?: (item: unknown) => Key,
    store?: Store,
  ): () => void
  /** Stop listening to the currently bound list atom. */
  unbindList(): void
  /** Attach a store used for teardown of subsequent removals. */
  attachStore(store: Store): () => void
  /** Retire every live entry. */
  clear(reason?: FamilyRemoveReason): void
  /** Unbind the list and retire every entry. */
  destroy(): void

  /**
   * Run `work` once for the key's current generation. Repeated triggers
   * while a run is in flight resolve to a `duplicate` outcome; the first
   * run's outcome is `success`, `cancelled` or `error`.
   */
  submit<T>(
    key: Key,
    work: FamilyWork<T>,
    options?: FamilySubmitOptions,
  ): Promise<FamilyOperationOutcome<T>>
  /** Cancel the active submission for the key; returns whether one existed. */
  cancel(key: Key, reason?: unknown): boolean
  /** The active operation handle for the key, if any. */
  getOperation<T = unknown>(key: Key): FamilyOperation<T> | undefined
}

interface Entry<Key, AtomType extends Atom<unknown>> {
  readonly key: Key
  readonly atom: AtomType
  readonly createdAt: number
  generation: number
  retired: boolean
  active: OperationRun<unknown> | undefined
  /** Stores in which this generation's atom has been initialized. */
  readonly stores: Set<Store>
}

interface OperationRun<T> {
  readonly id: number
  readonly key: unknown
  readonly generation: number
  readonly controller: AbortController
  readonly signal: AbortSignal
  settled: boolean
  cancelled: boolean
  readonly result: Promise<FamilySettledOutcome<T>>
  resolveResult: (outcome: FamilySettledOutcome<T>) => void
  cancel: (reason?: unknown) => void
}

let operationIdCount = 0

function nextOperationId(): number {
  return ++operationIdCount
}

const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  ((error as { name?: string }).name === 'AbortError' ||
    (error as { code?: string }).code === 'ABORT_ERR')

/**
 * Tear an atom down inside a store using the internal building blocks.
 *
 * This aborts the atom's current pending read promise (which aborts the
 * `signal` handed to an async read), runs its `onUnmount` cleanup via the
 * normal unmount path, recursively releases dependencies, and drops the
 * atom's state/mounted records so derived caches can be collected. Returns
 * `false` when the atom still has live subscribers and therefore cannot be
 * fully unmounted.
 */
function teardownAtomInStore(store: Store, atom: Atom<unknown>): boolean {
  const internalStore = store as unknown as INTERNAL_Store
  try {
    const buildingBlocks = getBuildingBlocks(internalStore)
    const atomStateMap = buildingBlocks[KEY_atomStateMap]
    const mountedMap = buildingBlocks[KEY_mountedMap]
    const unmountAtom = buildingBlocks[KEY_unmountAtom]
    const flushCallbacks = buildingBlocks[KEY_flushCallbacks]
    const abortPromise = buildingBlocks[KEY_abortPromise]

    const atomState = atomStateMap.get(atom)
    if (atomState && isPromiseLike(atomState.v)) {
      try {
        abortPromise(buildingBlocks, internalStore, atomState.v)
      } catch {
        // Abort support is best-effort; the unmount path still runs.
      }
    }

    unmountAtom(buildingBlocks, internalStore, atom)
    try {
      flushCallbacks(buildingBlocks, internalStore)
    } catch {
      // A user cleanup callback threw; registry retirement is already done.
    }

    if (!mountedMap.get(atom)) {
      atomStateMap.delete(atom)
      return true
    }
    return false
  } catch {
    // Custom/foreign stores or internal drift: cache-level disposal still
    // provides identity and generation guarantees.
    return false
  }
}

class AtomFamilyImpl<Key, AtomType extends Atom<unknown>> {
  private readonly initializeAtom: (key: Key) => AtomType
  private readonly options: AtomFamilyOptions<Key>
  private readonly entries = new Map<Key, Entry<Key, AtomType>>()
  private readonly generations = new Map<Key, number>()
  private readonly listeners = new Set<
    (event: FamilyEvent<Key, AtomType>) => void
  >()
  private shouldRemove: ((createdAt: number, key: Key) => boolean) | null = null
  private store: Store | undefined
  private listBinding: (() => void) | undefined

  constructor(
    initializeAtom: (key: Key) => AtomType,
    options?: AtomFamilyOptions<Key>,
  ) {
    this.initializeAtom = initializeAtom
    this.options = options ?? {}
    this.store = this.options.store
    if (this.options.listAtom) {
      this.bindList(
        this.options.listAtom,
        this.options.keyOf,
        this.options.store,
      )
    }
  }

  // -- equality / lookup -------------------------------------------------

  private equal(a: Key, b: Key): boolean {
    return this.options.areEqual ? this.options.areEqual(a, b) : Object.is(a, b)
  }

  private findEntry(key: Key): Entry<Key, AtomType> | undefined {
    if (!this.options.areEqual) {
      return this.entries.get(key)
    }
    for (const entry of this.entries.values()) {
      if (this.equal(entry.key, key)) {
        return entry
      }
    }
    return undefined
  }

  private nextGeneration(key: Key): number {
    const next = (this.generations.get(key) ?? 0) + 1
    this.generations.set(key, next)
    return next
  }

  private emit(event: FamilyEvent<Key, AtomType>): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Listener errors must not break the family lifecycle.
      }
    }
  }

  // -- call signature / classic cache API -------------------------------

  call(key: Key): AtomType {
    return this.getOrCreate(key)
  }

  private getOrCreate(key: Key): AtomType {
    const existing = this.findEntry(key)
    if (existing) {
      if (this.shouldRemove && this.shouldRemove(existing.createdAt, key)) {
        this.retire(existing.key, existing, {
          reason: 'should-remove',
          store: this.store,
        })
      } else {
        return existing.atom
      }
    }
    return this.createEntry(key).atom
  }

  private createEntry(key: Key): Entry<Key, AtomType> {
    const generation = this.nextGeneration(key)
    const atom = this.initializeAtom(key)
    const stores = new Set<Store>()
    const entry: Entry<Key, AtomType> = {
      key,
      atom,
      createdAt: Date.now(),
      generation,
      retired: false,
      active: undefined,
      stores,
    }
    // Track every store that initializes this generation's atom (via the
    // internal on-init hook) so disposal can clean the store graph even when
    // the family was created with the classic signature and no bound store.
    const previousOnInit = atom.INTERNAL_onInit
    atom.INTERNAL_onInit = (store) => {
      stores.add(store)
      previousOnInit?.(store)
    }
    this.entries.set(key, entry)
    this.emit({ type: 'create', key, generation, atom })
    return entry
  }

  getParams(): Iterable<Key> {
    return this.entries.keys()
  }

  has(key: Key): boolean {
    return this.findEntry(key) !== undefined
  }

  keys(): Iterable<Key> {
    return this.entries.keys()
  }

  entriesList(): Iterable<readonly [Key, AtomType]> {
    const result: Array<readonly [Key, AtomType]> = []
    for (const entry of this.entries.values()) {
      result.push([entry.key, entry.atom])
    }
    return result
  }

  generationOf(key: Key): number | undefined {
    // Prefer the live entry (honours custom equality); fall back to the
    // monotonic counter so the last generation remains observable after
    // disposal and before the key is recreated.
    return this.findEntry(key)?.generation ?? this.generations.get(key)
  }

  setShouldRemove(
    shouldRemove: ((createdAt: number, key: Key) => boolean) | null,
  ): void {
    this.shouldRemove = shouldRemove
    if (!shouldRemove) {
      return
    }
    for (const entry of [...this.entries.values()]) {
      if (shouldRemove(entry.createdAt, entry.key)) {
        this.retire(entry.key, entry, {
          reason: 'should-remove',
          store: this.store,
        })
      }
    }
  }

  listen(callback: (event: FamilyEvent<Key, AtomType>) => void): () => void {
    this.listeners.add(callback)
    return () => {
      this.listeners.delete(callback)
    }
  }

  // -- disposal ----------------------------------------------------------

  remove(key: Key): void {
    const entry = this.findEntry(key)
    if (!entry) {
      return
    }
    this.retire(entry.key, entry, { reason: 'remove', store: this.store })
  }

  dispose(key: Key, options?: FamilyDisposeOptions): FamilyDisposeResult {
    const reason = options?.reason ?? 'dispose'
    const entry = this.findEntry(key)
    if (!entry) {
      return {
        removed: false,
        key,
        generation: undefined,
        atom: undefined,
        cancelledOperations: 0,
        storeCleaned: false,
        reason,
      }
    }
    const store = options?.store ?? this.store
    const retired = this.retire(entry.key, entry, {
      reason,
      store,
      teardown: options?.teardown ?? true,
    })
    return {
      removed: true,
      key: entry.key,
      generation: entry.generation,
      atom: entry.atom,
      cancelledOperations: retired.cancelledOperations,
      storeCleaned: retired.storeCleaned,
      reason,
    }
  }

  private retire(
    storageKey: Key,
    entry: Entry<Key, AtomType>,
    options: {
      reason: FamilyRemoveReason
      store?: Store | undefined
      teardown?: boolean
    },
  ): { cancelledOperations: number; storeCleaned: boolean } {
    if (this.entries.get(storageKey) !== entry) {
      return { cancelledOperations: 0, storeCleaned: false }
    }
    this.entries.delete(storageKey)
    entry.retired = true

    let cancelledOperations = 0
    if (entry.active) {
      entry.active.cancel({ familyRetired: options.reason })
      cancelledOperations = 1
      entry.active = undefined
    }

    this.emit({
      type: 'remove',
      key: entry.key,
      generation: entry.generation,
      atom: entry.atom,
      reason: options.reason,
    })

    let storeCleaned = false
    const lifecycleEnabled = this.options.lifecycle !== false
    if (lifecycleEnabled && options.teardown !== false) {
      const stores = new Set<Store>(entry.stores)
      if (options.store) {
        stores.add(options.store)
      }
      for (const store of stores) {
        if (teardownAtomInStore(store, entry.atom)) {
          storeCleaned = true
        }
      }
    }
    return { cancelledOperations, storeCleaned }
  }

  clearAll(reason: FamilyRemoveReason = 'clear'): void {
    for (const entry of [...this.entries.values()]) {
      this.retire(entry.key, entry, { reason, store: this.store })
    }
  }

  destroyAll(): void {
    this.unbindList()
    this.clearAll('clear')
    this.listeners.clear()
  }

  attachStore(store: Store): () => void {
    this.store = store
    return () => {
      if (this.store === store) {
        this.store = this.options.store
      }
    }
  }

  // -- list ownership ----------------------------------------------------

  bindList(
    listAtom: Atom<readonly unknown[]>,
    keyOf?: (item: unknown) => Key,
    store?: Store,
  ): () => void {
    this.unbindList()
    const targetStore = store ?? this.store ?? getDefaultStore()
    const reconcile = (): void => {
      let list: readonly unknown[]
      try {
        list = targetStore.get(listAtom)
      } catch {
        // List not readable yet (e.g. async); keep entries until it is.
        return
      }
      const currentKeys: Key[] = []
      for (const item of list) {
        currentKeys.push(keyOf ? keyOf(item) : (item as Key))
      }
      const isOwned = (key: Key): boolean =>
        currentKeys.some((current) => this.equal(current, key))
      for (const entry of [...this.entries.values()]) {
        if (!isOwned(entry.key)) {
          this.retire(entry.key, entry, {
            reason: 'ownership',
            store: targetStore,
          })
        }
      }
    }
    const unsub = targetStore.sub(listAtom, reconcile)
    reconcile()
    const binding = (): void => {
      unsub()
      if (this.listBinding === binding) {
        this.listBinding = undefined
      }
    }
    this.listBinding = binding
    return binding
  }

  unbindList(): void {
    this.listBinding?.()
  }

  // -- single-flight submissions -----------------------------------------

  submit<T>(
    key: Key,
    work: FamilyWork<T>,
    options?: FamilySubmitOptions,
  ): Promise<FamilyOperationOutcome<T>> {
    const entry = this.findEntry(key) ?? this.createEntry(key)
    const active = entry.active
    if (active && !active.settled) {
      const activeRun = active as OperationRun<T>
      const duplicate: FamilyOperationOutcome<T> = {
        status: 'duplicate',
        ok: false,
        generation: entry.generation,
        operationId: nextOperationId(),
        activeOperationId: activeRun.id,
        join: () => activeRun.result,
      }
      return Promise.resolve(duplicate)
    }

    const run = this.createRun<T>(entry.key, entry.generation)
    entry.active = run as OperationRun<unknown>

    if (options?.signal) {
      if (options.signal.aborted) {
        run.cancel({ externalSignal: true })
      } else {
        options.signal.addEventListener('abort', () =>
          run.cancel({ externalSignal: true }),
        )
      }
    }

    void this.executeRun(run, work, entry)
    return run.result
  }

  private createRun<T>(key: Key, generation: number): OperationRun<T> {
    const controller = new AbortController()
    let resolveResult!: (outcome: FamilySettledOutcome<T>) => void
    const result = new Promise<FamilySettledOutcome<T>>((resolve) => {
      resolveResult = resolve
    })
    const run: OperationRun<T> = {
      id: nextOperationId(),
      key,
      generation,
      controller,
      signal: controller.signal,
      settled: false,
      cancelled: false,
      result,
      resolveResult,
      cancel: (reason?: unknown) => {
        if (run.settled) {
          return
        }
        run.cancelled = true
        if (!controller.signal.aborted) {
          controller.abort(reason)
        }
        run.settled = true
        const outcome: FamilySettledOutcome<T> = {
          status: 'cancelled',
          ok: false,
          generation: run.generation,
          operationId: run.id,
          ...(reason !== undefined ? { reason } : {}),
        }
        run.resolveResult(outcome)
      },
    }
    return run
  }

  private async executeRun<T>(
    run: OperationRun<T>,
    work: FamilyWork<T>,
    entry: Entry<Key, AtomType>,
  ): Promise<void> {
    let workResult: Promise<T> | T
    try {
      workResult = work(run.signal)
    } catch (error) {
      workResult = Promise.reject(error)
    }
    try {
      const value = await Promise.resolve(workResult)
      if (
        run.settled ||
        entry.retired ||
        this.entries.get(entry.key) !== entry
      ) {
        // Stale generation: the run was cancelled or its key was reused.
        // The work itself was allowed to finish; its result must not be
        // reported against the live (new) identity.
        if (!run.settled) {
          run.settled = true
          run.resolveResult({
            status: 'cancelled',
            ok: false,
            generation: run.generation,
            operationId: run.id,
            reason: 'generation-retired',
          })
        }
        return
      }
      run.settled = true
      run.resolveResult({
        status: 'success',
        ok: true,
        value,
        generation: run.generation,
        operationId: run.id,
      })
    } catch (error) {
      if (run.settled) {
        return
      }
      run.settled = true
      if (run.cancelled || run.signal.aborted || isAbortError(error)) {
        run.resolveResult({
          status: 'cancelled',
          ok: false,
          generation: run.generation,
          operationId: run.id,
          ...(error !== undefined ? { reason: error } : {}),
        })
      } else {
        run.resolveResult({
          status: 'error',
          ok: false,
          generation: run.generation,
          operationId: run.id,
          error,
        })
      }
    } finally {
      if (entry.active === (run as OperationRun<unknown>)) {
        entry.active = undefined
      }
    }
  }

  cancelKey(key: Key, reason?: unknown): boolean {
    const entry = this.findEntry(key)
    if (!entry?.active || entry.active.settled) {
      return false
    }
    entry.active.cancel(reason)
    return true
  }

  getOperationFor<T = unknown>(key: Key): FamilyOperation<T> | undefined {
    const active = this.findEntry(key)?.active
    return active ? (active as unknown as FamilyOperation<T>) : undefined
  }
}

/**
 * Create a lifecycle-aware atom family.
 *
 * Call signatures are backward compatible with the classic family:
 *
 * ```ts
 * const family = atomFamily((id: string) => atom(id))
 * const byId = atomFamily((id: string) => atom({ id }), (a, b) => a === b)
 * ```
 *
 * The optional options object enables store-bound cleanup and list ownership:
 *
 * ```ts
 * const family = atomFamily((id) => atom(rowFor(id)), {
 *   store,
 *   listAtom: todosAtom,
 *   keyOf: (todo) => todo.id,
 * })
 * ```
 */
export function atomFamily<Key, AtomType extends Atom<unknown>>(
  initializeAtom: (key: Key) => AtomType,
  areEqual?: (a: Key, b: Key) => boolean,
): AtomFamily<Key, AtomType>

export function atomFamily<Key, AtomType extends Atom<unknown>>(
  initializeAtom: (key: Key) => AtomType,
  options?: AtomFamilyOptions<Key>,
): AtomFamily<Key, AtomType>

export function atomFamily<Key, AtomType extends Atom<unknown>>(
  initializeAtom: (key: Key) => AtomType,
  second?: ((a: Key, b: Key) => boolean) | AtomFamilyOptions<Key>,
): AtomFamily<Key, AtomType> {
  const options: AtomFamilyOptions<Key> | undefined =
    typeof second === 'function' ? { areEqual: second } : second
  const impl = new AtomFamilyImpl<Key, AtomType>(initializeAtom, options)

  const family = ((key: Key): AtomType => impl.call(key)) as AtomFamily<
    Key,
    AtomType
  >
  family.getParams = (): Iterable<Key> => impl.getParams()
  family.remove = (key: Key): void => impl.remove(key)
  family.setShouldRemove = (
    shouldRemove: ((createdAt: number, key: Key) => boolean) | null,
  ): void => impl.setShouldRemove(shouldRemove)
  family.unstable_listen = (
    callback: (event: FamilyEvent<Key, AtomType>) => void,
  ): (() => void) => impl.listen(callback)
  family.subscribe = (
    callback: (event: FamilyEvent<Key, AtomType>) => void,
  ): (() => void) => impl.listen(callback)
  family.has = (key: Key): boolean => impl.has(key)
  family.keys = (): Iterable<Key> => impl.keys()
  family.entries = (): Iterable<readonly [Key, AtomType]> => impl.entriesList()
  family.generation = (key: Key): number | undefined => impl.generationOf(key)
  family.dispose = (
    key: Key,
    opts?: FamilyDisposeOptions,
  ): FamilyDisposeResult => impl.dispose(key, opts)
  family.bindList = (
    listAtom: Atom<readonly unknown[]>,
    keyOf?: (item: unknown) => Key,
    store?: Store,
  ): (() => void) => impl.bindList(listAtom, keyOf, store)
  family.unbindList = (): void => impl.unbindList()
  family.attachStore = (store: Store): (() => void) => impl.attachStore(store)
  family.clear = (reason?: FamilyRemoveReason): void => impl.clearAll(reason)
  family.destroy = (): void => impl.destroyAll()
  family.submit = <T>(
    key: Key,
    work: FamilyWork<T>,
    opts?: FamilySubmitOptions,
  ): Promise<FamilyOperationOutcome<T>> => impl.submit(key, work, opts)
  family.cancel = (key: Key, reason?: unknown): boolean =>
    impl.cancelKey(key, reason)
  family.getOperation = <T = unknown>(
    key: Key,
  ): FamilyOperation<T> | undefined => impl.getOperationFor<T>(key)

  return family
}

/** Alias emphasizing the ownership/lifecycle capability. */
export const createOwnedAtomFamily: typeof atomFamily = atomFamily

/** Alias matching the `ownedAtomFamily` naming convention. */
export const ownedAtomFamily: typeof atomFamily = atomFamily

/** Alias for callers that prefer a `create...` verb. */
export const createAtomFamily: typeof atomFamily = atomFamily
