import { atom } from '../../vanilla.js'
import type { WritableAtom } from '../../vanilla.js'
import { RESET } from './constants.js'
import { unwrapStorageEnvelope } from './storageMigration.js'
import type {
  StorageHealthListener,
  StorageHealthState,
  StorageMigrationOptions,
} from './storageMigration.js'
import {
  createVersionedJsonStorage,
  isVersionedJsonStorage,
} from './versionedJsonStorage.js'
import type {
  VersionedJsonStorage,
  VersionedJsonStorageOptions,
} from './versionedJsonStorage.js'
import { createVersionedStorage } from './versionedStorageAdapter.js'

const isPromiseLike = (x: unknown): x is PromiseLike<unknown> =>
  typeof (x as PromiseLike<unknown>)?.then === 'function'

export type Unsubscribe = () => void

type Subscribe<Value> = (
  key: string,
  callback: (value: Value) => void,
  initialValue: Value,
) => Unsubscribe | undefined

export type StringSubscribe = (
  key: string,
  callback: (value: string | null) => void,
) => Unsubscribe | undefined

type SetStateActionWithReset<Value> =
  Value | typeof RESET | ((prev: Value) => Value | typeof RESET)

export interface AsyncStorage<Value> {
  getItem: (key: string, initialValue: Value) => PromiseLike<Value>
  setItem: (key: string, newValue: Value) => PromiseLike<void>
  removeItem: (key: string) => PromiseLike<void>
  subscribe?: Subscribe<Value>
}

export interface SyncStorage<Value> {
  getItem: (key: string, initialValue: Value) => Value
  setItem: (key: string, newValue: Value) => void
  removeItem: (key: string) => void
  subscribe?: Subscribe<Value>
}

export interface AsyncStringStorage {
  getItem: (key: string) => PromiseLike<string | null>
  setItem: (key: string, newValue: string) => PromiseLike<void>
  removeItem: (key: string) => PromiseLike<void>
  subscribe?: StringSubscribe
}

export interface SyncStringStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, newValue: string) => void
  removeItem: (key: string) => void
  subscribe?: StringSubscribe
}

export function withStorageValidator<Value>(
  validator: (value: unknown) => value is Value,
): {
  (storage: AsyncStorage<unknown>): AsyncStorage<Value>
  (storage: SyncStorage<unknown>): SyncStorage<Value>
}

export function withStorageValidator<Value>(
  validator: (value: unknown) => value is Value,
) {
  return (unknownStorage: AsyncStorage<unknown> | SyncStorage<unknown>) => {
    const storage = {
      ...unknownStorage,
      getItem: (key: string, initialValue: Value) => {
        const validate = (value: unknown) => {
          if (!validator(value)) {
            return initialValue
          }
          return value
        }
        const value = unknownStorage.getItem(key, initialValue)
        if (isPromiseLike(value)) {
          return value.then(validate)
        }
        return validate(value)
      },
    }
    return storage
  }
}

export interface JsonStorageOptions<
  Value = unknown,
> extends StorageMigrationOptions<Value> {
  reviver?: (key: string, value: unknown) => unknown
  replacer?: (key: string, value: unknown) => unknown
}

/**
 * Non-enumerable brand attached to every storage returned by
 * {@link createJSONStorage}. It lets a migration-enabled `atomWithStorage`
 * rebuild the precise string-level protocol (raw JSON parsing + generations)
 * instead of wrapping the already-parsed value storage.
 */
export const JSON_STORAGE_BRAND = '__jotai_json_storage__' as const

export interface JsonStorageInternals<Value> {
  readonly getStringStorage: () =>
    AsyncStringStorage | SyncStringStorage | undefined
  readonly options?: JsonStorageOptions<Value>
}

export type JsonStorageBrand<Value> = {
  readonly [JSON_STORAGE_BRAND]: true
  readonly __jotaiJsonInternals: JsonStorageInternals<Value>
}

export function isJsonStorage<Value>(
  storage: unknown,
): storage is SyncStorage<Value> & JsonStorageBrand<Value> {
  return (
    typeof storage === 'object' &&
    storage !== null &&
    (storage as Record<string, unknown>)[JSON_STORAGE_BRAND] === true &&
    typeof (storage as JsonStorageBrand<Value>).__jotaiJsonInternals
      ?.getStringStorage === 'function'
  )
}

const defaultStringStorageGetter = ():
  SyncStringStorage | AsyncStringStorage | undefined => {
  try {
    return window.localStorage
  } catch (e) {
    if (process.env.NODE_ENV !== 'production') {
      if (typeof window !== 'undefined') {
        console.warn(e)
      }
    }
    return undefined
  }
}

/**
 * Resolve the raw-string subscription for a JSON string storage: prefer the
 * storage's own `subscribe`, otherwise fall back to window `storage` events
 * for native `Storage` areas (localStorage / sessionStorage).
 */
function resolveStringSubscriber(
  getStringStorage: () => AsyncStringStorage | SyncStringStorage | undefined,
): StringSubscribe | undefined {
  let subscriber: StringSubscribe | undefined
  try {
    subscriber = getStringStorage()?.subscribe
  } catch {
    // ignore
  }
  if (
    !subscriber &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    window.Storage
  ) {
    subscriber = (key, callback) => {
      if (!(getStringStorage() instanceof window.Storage)) {
        return () => {}
      }
      const storageEventCallback = (e: StorageEvent) => {
        if (e.storageArea === getStringStorage() && e.key === key) {
          callback(e.newValue)
        }
      }
      window.addEventListener('storage', storageEventCallback)
      return () => {
        window.removeEventListener('storage', storageEventCallback)
      }
    }
  }
  return subscriber
}

export function createJSONStorage<Value>(): SyncStorage<Value>

export function createJSONStorage<Value>(
  getStringStorage: () => AsyncStringStorage,
  options?: JsonStorageOptions<Value>,
): AsyncStorage<Value>

export function createJSONStorage<Value>(
  getStringStorage: () => SyncStringStorage,
  options?: JsonStorageOptions<Value>,
): SyncStorage<Value>

export function createJSONStorage<Value>(
  getStringStorage: () =>
    | AsyncStringStorage
    | SyncStringStorage
    | undefined = defaultStringStorageGetter,
  options?: JsonStorageOptions<Value>,
): AsyncStorage<Value> | SyncStorage<Value> {
  const migrationActive =
    options?.version !== undefined ||
    options?.schemaVersion !== undefined ||
    options?.migrations !== undefined ||
    options?.migrate !== undefined ||
    options?.validate !== undefined

  if (migrationActive) {
    const stringSubscribe = resolveStringSubscriber(getStringStorage)
    return createVersionedJsonStorage<Value>(getStringStorage, {
      ...options,
      stringSubscribe,
    }) as AsyncStorage<Value> | SyncStorage<Value>
  }

  let lastStr: string | undefined
  let lastValue: Value

  const storage: AsyncStorage<Value> | SyncStorage<Value> = {
    getItem: (key, initialValue) => {
      const parse = (str: string | null) => {
        str = str || ''
        if (lastStr !== str) {
          try {
            lastValue = unwrapStorageEnvelope(
              JSON.parse(str, options?.reviver),
            ) as Value
          } catch {
            return initialValue
          }
          lastStr = str
        }
        return lastValue
      }
      const str = getStringStorage()?.getItem(key) ?? null
      if (isPromiseLike(str)) {
        return str.then(parse) as never
      }
      return parse(str) as never
    },
    setItem: (key, newValue) =>
      getStringStorage()?.setItem(
        key,
        JSON.stringify(newValue, options?.replacer),
      ),
    removeItem: (key) => getStringStorage()?.removeItem(key),
  }

  const createHandleSubscribe =
    (subscriber: StringSubscribe): Subscribe<Value> =>
    (key, callback, initialValue) =>
      subscriber(key, (v) => {
        let newValue: Value
        try {
          newValue = unwrapStorageEnvelope(
            JSON.parse(v || '', options?.reviver),
          ) as Value
        } catch {
          newValue = initialValue
        }
        callback(newValue)
      })

  const subscriber = resolveStringSubscriber(getStringStorage)

  if (subscriber) {
    storage.subscribe = createHandleSubscribe(subscriber)
  }

  // Non-enumerable so enhancer spreads (e.g. withStorageValidator) do not
  // carry the brand; the migration path reads the raw string accessor.
  Object.defineProperty(storage, JSON_STORAGE_BRAND, {
    value: true,
    enumerable: false,
    configurable: true,
  })
  Object.defineProperty(storage, '__jotaiJsonInternals', {
    value: { getStringStorage, options },
    enumerable: false,
    configurable: true,
  })

  return storage
}

const defaultStorage = createJSONStorage()

/**
 * Options for {@link atomWithStorage}.
 *
 * Migration is opt-in. Without any migration field the atom behaves exactly
 * as the classic flat JSON storage atom. When `version`/`migrate`/
 * `migrations`/`validate` are provided, stored payloads are parsed and their
 * version resolved first; the migration chain and complete-value validation
 * run before the atom is hydrated once. Failures keep `initialValue` and
 * surface an explicit degradable health state via callbacks and
 * `atom.storageMigration`.
 */
export interface AtomWithStorageOptions<
  Value,
> extends StorageMigrationOptions<Value> {
  getOnInit?: boolean
  /**
   * Nested migration configuration. Flat fields on the options object take
   * precedence over fields provided here.
   */
  migration?: StorageMigrationOptions<Value> | undefined
}

/** Runtime controls for a migration-enabled storage atom. */
export interface AtomWithStorageController<Value> {
  /** Current health snapshot. */
  getHealth: () => StorageHealthState<Value>
  /** Subscribe to health transitions. */
  subscribeHealth: (listener: StorageHealthListener<Value>) => Unsubscribe
  /** Remove the bad entry and restore the default state at runtime. */
  recover: () => void | Promise<void>
}

export type AtomWithStorageResult<Value> = WritableAtom<
  Value,
  [SetStateActionWithReset<Value>],
  void
> & {
  readonly storageMigration?: AtomWithStorageController<Value>
}

export type AsyncAtomWithStorageResult<Value> = WritableAtom<
  Value | Promise<Value>,
  [SetStateActionWithReset<Value | Promise<Value>>],
  Promise<void>
> & {
  readonly storageMigration?: AtomWithStorageController<Value>
}

function resolveAtomMigrationOptions<Value>(
  options?: AtomWithStorageOptions<Value>,
): StorageMigrationOptions<Value> | undefined {
  if (!options) {
    return undefined
  }
  const nested = options.migration
  const merged: StorageMigrationOptions<Value> = {
    ...(nested ?? {}),
  }
  if (options.version !== undefined) merged.version = options.version
  if (options.schemaVersion !== undefined) {
    merged.schemaVersion = options.schemaVersion
  }
  if (options.migrations !== undefined) merged.migrations = options.migrations
  if (options.migrate !== undefined) merged.migrate = options.migrate
  if (options.validate !== undefined) merged.validate = options.validate
  if (options.generation !== undefined) merged.generation = options.generation
  if (options.onStatusChange !== undefined) {
    merged.onStatusChange = options.onStatusChange
  }
  if (options.onDegrade !== undefined) merged.onDegrade = options.onDegrade
  if (options.onError !== undefined) merged.onError = options.onError
  const active =
    merged.version !== undefined ||
    merged.schemaVersion !== undefined ||
    merged.migrations !== undefined ||
    merged.migrate !== undefined ||
    merged.validate !== undefined
  return active ? merged : undefined
}

export function atomWithStorage<Value>(
  key: string,
  initialValue: Value,
  storage: AsyncStorage<Value>,
  options?: AtomWithStorageOptions<Value>,
): AsyncAtomWithStorageResult<Value>

export function atomWithStorage<Value>(
  key: string,
  initialValue: Value,
  storage?: SyncStorage<Value>,
  options?: AtomWithStorageOptions<Value>,
): AtomWithStorageResult<Value>

export function atomWithStorage<Value>(
  key: string,
  initialValue: Value,
  storage:
    | SyncStorage<Value>
    | AsyncStorage<Value> = defaultStorage as SyncStorage<Value>,
  options?: AtomWithStorageOptions<Value>,
) {
  const getOnInit = options?.getOnInit
  const migration = resolveAtomMigrationOptions(options)

  let effectiveStorage: SyncStorage<Value> | AsyncStorage<Value> = storage
  let controller: AtomWithStorageController<Value> | undefined

  if (migration) {
    if (isVersionedJsonStorage<Value>(storage)) {
      // The JSON storage already runs the string-level protocol (it was
      // created with migration options). Bind the atom to its keyed health.
      const versionedStorage = storage as VersionedJsonStorage<Value>
      controller = {
        getHealth: () => versionedStorage.getHealth(key),
        subscribeHealth: (listener) =>
          versionedStorage.subscribeHealth(key, listener),
        recover: () => versionedStorage.recover(key),
      }
    } else if (isJsonStorage<Value>(storage)) {
      // Plain createJSONStorage result: rebuild the protocol at the raw
      // string layer so invalid JSON, version parsing and generations are
      // handled exactly and the legacy parse/unwrap never hides the envelope.
      const internals = storage.__jotaiJsonInternals
      const stringSubscriber = resolveStringSubscriber(
        internals.getStringStorage,
      )
      const versionedOptions: VersionedJsonStorageOptions<Value> = {
        ...migration,
        stringSubscribe: stringSubscriber,
      }
      if (internals.options?.reviver !== undefined) {
        versionedOptions.reviver = internals.options.reviver
      }
      if (internals.options?.replacer !== undefined) {
        versionedOptions.replacer = internals.options.replacer
      }
      const versionedStorage = createVersionedJsonStorage<Value>(
        internals.getStringStorage,
        versionedOptions,
      )
      effectiveStorage = versionedStorage
      controller = {
        getHealth: () => versionedStorage.getHealth(key),
        subscribeHealth: (listener) =>
          versionedStorage.subscribeHealth(key, listener),
        recover: () => versionedStorage.recover(key),
      }
    } else {
      const versionedStorage = createVersionedStorage(
        storage,
        key,
        initialValue,
        migration,
      )
      effectiveStorage = versionedStorage
      controller = {
        getHealth: () => versionedStorage.getHealth(),
        subscribeHealth: (listener) =>
          versionedStorage.subscribeHealth(listener),
        recover: () => versionedStorage.recover(),
      }
    }
  }

  const baseAtom = atom(
    getOnInit
      ? (effectiveStorage.getItem(key, initialValue) as Value | Promise<Value>)
      : initialValue,
  )

  if (process.env.NODE_ENV !== 'production') {
    baseAtom.debugPrivate = true
  }

  baseAtom.onMount = (setAtom) => {
    // One-shot hydration: the storage adapter has already resolved the full
    // parse -> version -> migrate -> validate -> commit pipeline, so the
    // atom receives only the final value (or the default on degradation).
    setAtom(
      effectiveStorage.getItem(key, initialValue) as Value | Promise<Value>,
    )

    const unsubscribeStorage = effectiveStorage.subscribe?.(
      key,
      setAtom as (value: Value) => void,
      initialValue,
    )

    // Forward atom-level health observers for a storage that already runs
    // the string-level protocol (its own options may wire callbacks too);
    // the value-level adapter and the JSON-upgrade path wire the atom
    // callbacks into their runtimes directly.
    let unsubscribeHealth: Unsubscribe | undefined
    if (migration && controller && isVersionedJsonStorage<Value>(storage)) {
      unsubscribeHealth = controller.subscribeHealth((state) => {
        options?.onStatusChange?.(state)
        if (state.phase === 'degraded' && state.degrade) {
          options?.onDegrade?.(state.degrade)
        }
      })
    }

    return () => {
      // Unmount stops every listener: cross-tab subscription and any health
      // subscription attached for this atom.
      unsubscribeStorage?.()
      unsubscribeHealth?.()
    }
  }

  const anAtom = atom(
    (get) => get(baseAtom),
    (get, set, update: SetStateActionWithReset<Value | Promise<Value>>) => {
      const nextValue =
        typeof update === 'function'
          ? (
              update as (
                prev: Value | Promise<Value>,
              ) => Value | Promise<Value> | typeof RESET
            )(get(baseAtom))
          : update
      if (nextValue === RESET) {
        set(baseAtom, initialValue)
        return effectiveStorage.removeItem(key)
      }
      if (isPromiseLike(nextValue)) {
        return nextValue.then((resolvedValue) => {
          set(baseAtom, resolvedValue)
          return effectiveStorage.setItem(key, resolvedValue)
        })
      }
      set(baseAtom, nextValue)
      return effectiveStorage.setItem(key, nextValue)
    },
  )

  const attachable = anAtom as typeof anAtom & {
    storageMigration?: AtomWithStorageController<Value>
  }
  if (controller) {
    attachable.storageMigration = controller
  }
  return attachable as never
}
