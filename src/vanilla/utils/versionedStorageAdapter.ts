import type {
  AsyncStorage,
  SyncStorage,
  Unsubscribe,
} from './atomWithStorage.js'
import {
  GenerationGuard,
  StorageMigrationRuntime,
  createEnvelope,
  isPromiseLike,
  resolveStorageRead,
} from './storageMigration.js'
import type {
  StorageDegradeInfo,
  StorageHealthListener,
  StorageHealthState,
  StorageMigrationOptions,
} from './storageMigration.js'

/** Observability and recovery controls attached to a versioned storage. */
export interface VersionedStorageController<Value> {
  /** Current health snapshot (hydrating / ready / degraded). */
  getHealth: () => StorageHealthState<Value>
  /** Subscribe to health transitions; returns an unsubscribe function. */
  subscribeHealth: (listener: StorageHealthListener<Value>) => Unsubscribe
  /**
   * Remove the unreadable entry and restore a clean default state.
   * Safe to call from a degradation banner or test.
   */
  recover: () => void | Promise<void>
}

export type VersionedSyncStorage<Value> = SyncStorage<Value> &
  VersionedStorageController<Value>

export type VersionedAsyncStorage<Value> = AsyncStorage<Value> &
  VersionedStorageController<Value>

export type VersionedStorage<Value> =
  VersionedSyncStorage<Value> | VersionedAsyncStorage<Value>

interface DegradeInput<Value> {
  reason: StorageDegradeInfo<Value>['reason']
  detectedVersion: number | null
  message: string
  cause?: unknown
}

/**
 * Wrap an existing value-level storage (`createJSONStorage`, a custom
 * `SyncStorage`/`AsyncStorage`, …) with the versioned migration protocol.
 *
 * The returned storage speaks envelopes at the same key, runs the full
 * parse/version/migrate/validate pipeline before every hydration, gates
 * cross-tab callbacks by confirmed generation, and exposes health/recovery.
 * Sync-ness is preserved: a synchronous inner storage yields a synchronous
 * adapter so `getOnInit` and plain stores keep working.
 */
export function createVersionedStorage<Value>(
  inner: SyncStorage<Value>,
  key: string,
  initialValue: Value,
  options?: StorageMigrationOptions<Value>,
): VersionedSyncStorage<Value>

export function createVersionedStorage<Value>(
  inner: AsyncStorage<Value>,
  key: string,
  initialValue: Value,
  options?: StorageMigrationOptions<Value>,
): VersionedAsyncStorage<Value>

export function createVersionedStorage<Value>(
  inner: SyncStorage<Value> | AsyncStorage<Value>,
  key: string,
  initialValue: Value,
  options?: StorageMigrationOptions<Value>,
): VersionedStorage<Value>

export function createVersionedStorage<Value>(
  inner: SyncStorage<Value> | AsyncStorage<Value>,
  key: string,
  initialValue: Value,
  options?: StorageMigrationOptions<Value>,
): VersionedStorage<Value> {
  const runtime = new StorageMigrationRuntime(key, initialValue, options)
  const guard = new GenerationGuard(runtime.config.generationEnabled)

  const recover = (): void | Promise<void> => {
    runtime.markReset()
    const removed = inner.removeItem(key)
    return isPromiseLike<void>(removed) ? Promise.resolve(removed) : undefined
  }

  const reportDegrade = (input: DegradeInput<Value>): void => {
    runtime.markDegraded(
      {
        reason: input.reason,
        detectedVersion: input.detectedVersion,
        targetVersion: runtime.targetVersion,
        message: input.message,
        cause: input.cause,
      },
      recover,
    )
  }

  const commitEnvelope = (
    value: Value,
    stamp: ReturnType<GenerationGuard['nextStamp']>,
  ): void | Promise<void> => {
    const envelope = createEnvelope(runtime.targetVersion, stamp, value)
    const written: void | PromiseLike<void> = inner.setItem(
      key,
      envelope as unknown as Value,
    )
    if (isPromiseLike<void>(written)) {
      return Promise.resolve(written).then(
        () => {
          guard.confirmLocal(stamp)
          runtime.markReady(value, runtime.targetVersion, stamp)
        },
        (cause: unknown) => {
          reportDegrade({
            reason: 'write-failed',
            detectedVersion: runtime.targetVersion,
            message: `Failed to commit migrated value for key "${key}".`,
            cause,
          })
          throw cause
        },
      )
    }
    guard.confirmLocal(stamp)
    runtime.markReady(value, runtime.targetVersion, stamp)
    return undefined
  }

  const hydrateSync = (raw: unknown): Value => {
    const result = runtime.evaluate(raw)
    if (!result.ok) {
      reportDegrade(result)
      return initialValue
    }
    guard.hydrate(result.stamp)
    runtime.markReady(result.value, result.resolvedVersion, result.stamp)
    if (result.needsCommit) {
      const stamp = guard.nextStamp()
      try {
        const commit = commitEnvelope(result.value, stamp)
        if (isPromiseLike(commit)) {
          // The inner write is async despite a sync read; confirmation and
          // failure reporting happen when the commit settles.
          void commit
        }
      } catch (cause) {
        reportDegrade({
          reason: 'write-failed',
          detectedVersion: result.detectedVersion,
          message: `Failed to commit migrated value for key "${key}".`,
          cause,
        })
      }
    }
    return result.value
  }

  const hydrateAsync = (read: unknown): Promise<Value> =>
    resolveStorageRead(read).then((raw) => {
      const result = runtime.evaluate(raw)
      if (!result.ok) {
        reportDegrade(result)
        return initialValue
      }
      guard.hydrate(result.stamp)
      runtime.markReady(result.value, result.resolvedVersion, result.stamp)
      if (result.needsCommit) {
        const stamp = guard.nextStamp()
        return Promise.resolve(commitEnvelope(result.value, stamp)).then(
          () => result.value,
          (cause: unknown) => {
            // commitEnvelope already reported the degradation.
            void cause
            return initialValue
          },
        )
      }
      return result.value
    })

  const getItem = (
    getItemKey: string,
    fallback: Value,
  ): Value | Promise<Value> => {
    const read = inner.getItem(getItemKey, fallback)
    return isPromiseLike(read) ? hydrateAsync(read) : hydrateSync(read)
  }

  const setItem = (setKey: string, value: Value): void | Promise<void> => {
    const stamp = guard.nextStamp()
    const envelope = createEnvelope(runtime.targetVersion, stamp, value)
    let written: void | PromiseLike<void>
    try {
      written = inner.setItem(setKey, envelope as unknown as Value)
    } catch (cause) {
      reportDegrade({
        reason: 'write-failed',
        detectedVersion: runtime.targetVersion,
        message: `Failed to write value for key "${setKey}".`,
        cause,
      })
      throw cause
    }
    if (isPromiseLike<void>(written)) {
      return Promise.resolve(written).then(
        (resolved) => {
          guard.confirmLocal(stamp)
          runtime.markReady(value, runtime.targetVersion, stamp)
          return resolved
        },
        (cause: unknown) => {
          reportDegrade({
            reason: 'write-failed',
            detectedVersion: runtime.targetVersion,
            message: `Failed to write value for key "${setKey}".`,
            cause,
          })
          throw cause
        },
      )
    }
    guard.confirmLocal(stamp)
    runtime.markReady(value, runtime.targetVersion, stamp)
    return undefined
  }

  const removeItem = (removeKey: string): void | Promise<void> => {
    runtime.markReset()
    const removed = inner.removeItem(removeKey)
    return isPromiseLike<void>(removed) ? Promise.resolve(removed) : undefined
  }

  const subscribe: VersionedStorage<Value>['subscribe'] = inner.subscribe
    ? (subscribeKey, callback, initial) =>
        inner.subscribe?.(
          subscribeKey,
          (raw) => {
            const result = runtime.evaluate(raw)
            if (!result.ok) {
              reportDegrade(result)
              return
            }
            if (!guard.acceptIncoming(result.stamp)) {
              // Stale generation: a delayed tab event must not regress memory.
              return
            }
            runtime.markReady(
              result.value,
              result.resolvedVersion,
              result.stamp ?? guard.confirmedStamp,
            )
            callback(result.value)
          },
          initial,
        )
    : undefined

  const controller: VersionedStorageController<Value> = {
    getHealth: () => runtime.getHealth(),
    subscribeHealth: (listener) => runtime.subscribeHealth(listener),
    recover,
  }

  return {
    getItem,
    setItem,
    removeItem,
    subscribe,
    ...controller,
  } as VersionedStorage<Value>
}
