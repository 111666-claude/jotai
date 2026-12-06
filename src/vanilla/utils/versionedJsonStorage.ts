import type {
  AsyncStorage,
  AsyncStringStorage,
  StringSubscribe,
  SyncStorage,
  SyncStringStorage,
  Unsubscribe,
} from './atomWithStorage.js'
import {
  GenerationGuard,
  StorageMigrationRuntime,
  createEnvelope,
  isPromiseLike,
  parseStorageString,
} from './storageMigration.js'
import type {
  StorageDegradeInfo,
  StorageHealthListener,
  StorageHealthState,
  StorageMigrationOptions,
} from './storageMigration.js'

/** Brand marking a storage that already speaks the versioned protocol. */
export const VERSIONED_JSON_STORAGE_BRAND =
  '__jotaiVersionedJsonStorage__' as const

export interface VersionedJsonStorageControls<Value> {
  /** Whether this storage instance implements the versioned protocol. */
  readonly [VERSIONED_JSON_STORAGE_BRAND]: true
  getHealth: (key: string) => StorageHealthState<Value>
  subscribeHealth: (
    key: string,
    listener: StorageHealthListener<Value>,
  ) => Unsubscribe
  recover: (key: string) => void | Promise<void>
}

export type VersionedJsonSyncStorage<Value> = SyncStorage<Value> &
  VersionedJsonStorageControls<Value>

export type VersionedJsonAsyncStorage<Value> = AsyncStorage<Value> &
  VersionedJsonStorageControls<Value>

export type VersionedJsonStorage<Value> =
  VersionedJsonSyncStorage<Value> | VersionedJsonAsyncStorage<Value>

export interface VersionedJsonStorageOptions<
  Value,
> extends StorageMigrationOptions<Value> {
  reviver?: (key: string, value: unknown) => unknown
  replacer?: (key: string, value: unknown) => unknown
  /**
   * Raw string subscription resolved by `createJSONStorage` (custom storage
   * `subscribe` or the built-in window `storage` event listener).
   */
  stringSubscribe?: StringSubscribe | undefined
}

interface KeyRuntime<Value> {
  runtime: StorageMigrationRuntime<Value>
  guard: GenerationGuard
}

/**
 * String-level versioned JSON storage. Unlike the value-level adapter, this
 * layer sees the raw persisted string, so invalid JSON is reported as an
 * explicit `invalid-json` degradation instead of being silently replaced.
 */
export function createVersionedJsonStorage<Value>(
  getStringStorage: () => AsyncStringStorage,
  options: VersionedJsonStorageOptions<Value>,
): VersionedJsonAsyncStorage<Value>

export function createVersionedJsonStorage<Value>(
  getStringStorage: () => SyncStringStorage,
  options: VersionedJsonStorageOptions<Value>,
): VersionedJsonSyncStorage<Value>

export function createVersionedJsonStorage<Value>(
  getStringStorage: () => AsyncStringStorage | SyncStringStorage | undefined,
  options: VersionedJsonStorageOptions<Value>,
): VersionedJsonStorage<Value>

export function createVersionedJsonStorage<Value>(
  getStringStorage: () => AsyncStringStorage | SyncStringStorage | undefined,
  options: VersionedJsonStorageOptions<Value>,
): VersionedJsonStorage<Value> {
  const keyRuntimes = new Map<string, KeyRuntime<Value>>()

  const getKeyRuntime = (
    key: string,
    initialValue: Value,
  ): KeyRuntime<Value> => {
    let entry = keyRuntimes.get(key)
    if (!entry) {
      entry = {
        runtime: new StorageMigrationRuntime(key, initialValue, options),
        guard: new GenerationGuard(options.generation ?? true),
      }
      keyRuntimes.set(key, entry)
    }
    return entry
  }

  const recoverKey = (key: string): void | Promise<void> => {
    const entry = keyRuntimes.get(key)
    entry?.runtime.markReset()
    const removed = getStringStorage()?.removeItem(key)
    return isPromiseLike(removed) ? Promise.resolve(removed) : undefined
  }

  const reportDegrade = (
    entry: KeyRuntime<Value>,
    key: string,
    input: {
      reason: StorageDegradeInfo<Value>['reason']
      detectedVersion: number | null
      message: string
      cause?: unknown
    },
  ): void => {
    entry.runtime.markDegraded(
      {
        reason: input.reason,
        detectedVersion: input.detectedVersion,
        targetVersion: entry.runtime.targetVersion,
        message: input.message,
        cause: input.cause,
      },
      () => recoverKey(key),
    )
  }

  const serializeEnvelope = (
    entry: KeyRuntime<Value>,
    value: Value,
  ): { str: string; stamp: ReturnType<GenerationGuard['nextStamp']> } => {
    const stamp = entry.guard.nextStamp()
    const envelope = createEnvelope(entry.runtime.targetVersion, stamp, value)
    return {
      str: JSON.stringify(envelope, options.replacer),
      stamp,
    }
  }

  const commitString = (
    key: string,
    entry: KeyRuntime<Value>,
    value: Value,
  ): void | Promise<void> => {
    const { str, stamp } = serializeEnvelope(entry, value)
    const written = getStringStorage()?.setItem(key, str)
    if (isPromiseLike<void>(written)) {
      return Promise.resolve(written).then(
        () => {
          entry.guard.confirmLocal(stamp)
          entry.runtime.markReady(value, entry.runtime.targetVersion, stamp)
        },
        (cause: unknown) => {
          reportDegrade(entry, key, {
            reason: 'write-failed',
            detectedVersion: entry.runtime.targetVersion,
            message: `Failed to commit migrated value for key "${key}".`,
            cause,
          })
          throw cause
        },
      )
    }
    entry.guard.confirmLocal(stamp)
    entry.runtime.markReady(value, entry.runtime.targetVersion, stamp)
    return undefined
  }

  const hydrateString = (
    key: string,
    entry: KeyRuntime<Value>,
    str: string | null | undefined,
  ): Value | Promise<Value> => {
    const fallback = entry.runtime.fallbackValue
    if (str === null || str === undefined || str === '') {
      entry.runtime.markReady(fallback, null, null)
      return fallback
    }
    const parsed = parseStorageString(str, options.reviver)
    if (!parsed.ok) {
      reportDegrade(entry, key, {
        reason: 'invalid-json',
        detectedVersion: null,
        message: `Stored value for key "${key}" is not valid JSON.`,
        cause: parsed.error,
      })
      return fallback
    }
    const result = entry.runtime.evaluateParsed(parsed.value)
    if (!result.ok) {
      reportDegrade(entry, key, result)
      return fallback
    }
    entry.guard.hydrate(result.stamp)
    entry.runtime.markReady(result.value, result.resolvedVersion, result.stamp)
    if (result.needsCommit) {
      try {
        const commit = commitString(key, entry, result.value)
        if (isPromiseLike<void>(commit)) {
          // Hydrate only after the migrated envelope is durably committed.
          return Promise.resolve(commit).then(
            () => result.value,
            () => fallback,
          )
        }
      } catch (cause) {
        reportDegrade(entry, key, {
          reason: 'write-failed',
          detectedVersion: result.detectedVersion,
          message: `Failed to commit migrated value for key "${key}".`,
          cause,
        })
        return fallback
      }
    }
    return result.value
  }

  const getItem = (
    key: string,
    initialValue: Value,
  ): Value | Promise<Value> => {
    const entry = getKeyRuntime(key, initialValue)
    let read: string | null | PromiseLike<string | null> | undefined
    try {
      read = getStringStorage()?.getItem(key)
    } catch (cause) {
      reportDegrade(entry, key, {
        reason: 'read-failed',
        detectedVersion: null,
        message: `Failed to read key "${key}" from storage.`,
        cause,
      })
      return initialValue
    }
    if (isPromiseLike<string | null>(read)) {
      return Promise.resolve(read).then((resolved) =>
        hydrateString(key, entry, resolved),
      )
    }
    return hydrateString(key, entry, read ?? null)
  }

  const setItem = (key: string, newValue: Value): void | Promise<void> => {
    const entry = getKeyRuntime(key, newValue)
    const { str, stamp } = serializeEnvelope(entry, newValue)
    let written: void | PromiseLike<void> | undefined
    try {
      written = getStringStorage()?.setItem(key, str)
    } catch (cause) {
      reportDegrade(entry, key, {
        reason: 'write-failed',
        detectedVersion: entry.runtime.targetVersion,
        message: `Failed to write key "${key}".`,
        cause,
      })
      throw cause
    }
    if (isPromiseLike<void>(written)) {
      return Promise.resolve(written).then(
        (resolved) => {
          entry.guard.confirmLocal(stamp)
          entry.runtime.markReady(newValue, entry.runtime.targetVersion, stamp)
          return resolved
        },
        (cause: unknown) => {
          reportDegrade(entry, key, {
            reason: 'write-failed',
            detectedVersion: entry.runtime.targetVersion,
            message: `Failed to write key "${key}".`,
            cause,
          })
          throw cause
        },
      )
    }
    entry.guard.confirmLocal(stamp)
    entry.runtime.markReady(newValue, entry.runtime.targetVersion, stamp)
    return undefined
  }

  const removeItem = (key: string): void | Promise<void> => {
    const entry = keyRuntimes.get(key)
    entry?.runtime.markReset()
    const removed = getStringStorage()?.removeItem(key)
    return isPromiseLike<void>(removed) ? Promise.resolve(removed) : undefined
  }

  const subscribe = options.stringSubscribe
    ? (
        key: string,
        callback: (value: Value) => void,
        initialValue: Value,
      ): Unsubscribe | undefined =>
        options.stringSubscribe?.(key, (rawString) => {
          const entry = getKeyRuntime(key, initialValue)
          if (
            rawString === null ||
            rawString === undefined ||
            rawString === ''
          ) {
            // Another tab removed the key: fall back to the default.
            entry.runtime.markReset()
            callback(initialValue)
            return
          }
          const parsed = parseStorageString(rawString, options.reviver)
          if (!parsed.ok) {
            reportDegrade(entry, key, {
              reason: 'invalid-json',
              detectedVersion: null,
              message: `Cross-tab value for key "${key}" is not valid JSON.`,
              cause: parsed.error,
            })
            return
          }
          const result = entry.runtime.evaluateParsed(parsed.value)
          if (!result.ok) {
            reportDegrade(entry, key, result)
            return
          }
          if (!entry.guard.acceptIncoming(result.stamp)) {
            return
          }
          entry.runtime.markReady(
            result.value,
            result.resolvedVersion,
            result.stamp ?? entry.guard.confirmedStamp,
          )
          callback(result.value)
        })
    : undefined

  const controls: VersionedJsonStorageControls<Value> = {
    [VERSIONED_JSON_STORAGE_BRAND]: true,
    getHealth: (key) =>
      keyRuntimes.get(key)?.runtime.getHealth() ?? {
        phase: 'ready',
        key,
        version: null,
        generation: 0,
        value: undefined as Value,
      },
    subscribeHealth: (key, listener) =>
      keyRuntimes.get(key)?.runtime.subscribeHealth(listener) ?? (() => {}),
    recover: (key) => recoverKey(key),
  }

  return {
    getItem,
    setItem,
    removeItem,
    subscribe,
    ...controls,
  } as VersionedJsonStorage<Value>
}

/** Type guard for storages produced by the versioned JSON path. */
export function isVersionedJsonStorage<Value>(
  storage: unknown,
): storage is VersionedJsonStorage<Value> {
  return (
    typeof storage === 'object' &&
    storage !== null &&
    (storage as Record<string, unknown>)[VERSIONED_JSON_STORAGE_BRAND] === true
  )
}
