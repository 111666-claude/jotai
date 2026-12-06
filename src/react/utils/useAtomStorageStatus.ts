'use client'

import { useSyncExternalStore } from 'react'
import type {
  AtomWithStorageController,
  StorageHealthState,
} from '../../vanilla/utils.js'

/**
 * Structural atom shape carrying the migration controller attached by
 * `atomWithStorage` (both the sync and async overload results).
 */
type AtomWithStorageStatusInput<Value> = {
  readonly storageMigration?: AtomWithStorageController<Value>
}

/**
 * Subscribe to the migration health of an atom created with
 * {@link atomWithStorage} migration options.
 *
 * Returns the latest {@link StorageHealthState}, or `undefined` when the atom
 * was created without migration controls. While `phase === 'degraded'` the
 * atom still holds its default value and `state.degrade.recover()` removes
 * the unreadable entry and restores a ready state at runtime — no reload or
 * restart required.
 */
export function useAtomStorageStatus<Value>(
  anAtom: AtomWithStorageStatusInput<Value>,
): StorageHealthState<Value> | undefined {
  const controller = anAtom.storageMigration
  return useSyncExternalStore(
    (onStoreChange) =>
      controller
        ? (controller.subscribeHealth(onStoreChange) ?? (() => {}))
        : () => {},
    () => controller?.getHealth(),
    () => controller?.getHealth(),
  )
}
