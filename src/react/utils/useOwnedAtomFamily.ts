'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { atomFamily } from '../../vanilla/utils/family.js'
import type {
  AtomFamily,
  FamilyOperationOutcome,
  FamilyWork,
} from '../../vanilla/utils/family.js'
import type { Atom, Store } from '../../vanilla.js'
import { useStore } from '../Provider.js'

/** Options for {@link useOwnedAtomFamily}. */
export interface UseOwnedAtomFamilyOptions<Key> {
  /**
   * Store to bind teardown to. Defaults to the store from `Provider` (or the
   * global default store), matching `useAtom`'s options.
   */
  readonly store?: Store
  /**
   * List atom whose membership owns the key lifetime. When provided, entries
   * for keys removed from the list are disposed automatically.
   */
  readonly listAtom?: Atom<readonly unknown[]>
  /** Maps a list item to its family key (when the list holds items). */
  readonly keyOf?: (item: unknown) => Key
  /** Param equality; defaults to `Object.is`. */
  readonly areEqual?: (a: Key, b: Key) => boolean
  /**
   * Retire every entry when the hook's component unmounts. Defaults to
   * `false`, matching the shared-family mental model.
   */
  readonly clearOnUnmount?: boolean
}

/**
 * Create (or reuse) a lifecycle-aware atom family bound to the React store
 * from `Provider` and, optionally, to a list atom's membership.
 *
 * The family cache is the source of key identity, so the family instance is
 * created once per store with the initializer/equality it was first given —
 * the same contract as a module-level `atomFamily`. Inline initializers are
 * therefore captured on first render; pass a stable callback (or `useCallback`)
 * when the atom shape depends on props.
 */
export function useOwnedAtomFamily<Key, AtomType extends Atom<unknown>>(
  initializeAtom: (key: Key) => AtomType,
  options?: UseOwnedAtomFamilyOptions<Key>,
): AtomFamily<Key, AtomType> {
  const activeStore = useStore(
    options?.store ? { store: options.store } : undefined,
  )

  // Guarded lazy initialization, matching Provider's storeRef pattern: the
  // family instance is the cache that owns key identity, so it must not be
  // recreated on re-render. The store from Provider is itself stable.
  const familyRef = useRef<AtomFamily<Key, AtomType> | null>(null)
  if (familyRef.current === null) {
    familyRef.current = atomFamily<Key, AtomType>(initializeAtom, {
      store: activeStore,
      ...(options?.areEqual ? { areEqual: options.areEqual } : {}),
    })
  }
  // eslint-disable-next-line react-hooks/refs -- lazy stable family identity (see Provider storeRef)
  const family = familyRef.current

  const keyOf = options?.keyOf
  const keyOfRef = useRef(keyOf)
  useEffect(() => {
    keyOfRef.current = keyOf
  }, [keyOf])

  const listAtom = options?.listAtom

  useEffect(() => {
    if (!listAtom) {
      return
    }
    return family.bindList(listAtom, (item) =>
      keyOfRef.current ? keyOfRef.current(item) : (item as Key),
    )
  }, [family, listAtom, keyOf])

  const clearOnUnmount = options?.clearOnUnmount
  useEffect(() => {
    if (!clearOnUnmount) {
      return
    }
    return () => {
      family.clear('clear')
    }
  }, [family, clearOnUnmount])

  return family
}

/** UI-facing submission state for one key of an {@link AtomFamily}. */
export interface KeyedSubmitState<T> {
  readonly status:
    'idle' | 'pending' | 'success' | 'cancelled' | 'duplicate' | 'error'
  readonly outcome: FamilyOperationOutcome<T> | null
}

/**
 * Bind a single row key to the family's single-flight submission API.
 *
 * `submit` returns the discriminated outcome directly, so callers can branch
 * on `outcome.status` (or `outcome.ok`) without knowing the internal
 * dedupe/cancellation steps. Repeated clicks while a run is in flight produce
 * a `duplicate` outcome and never execute the work twice; the duplicate call
 * still recovers the owning run's result through `join`.
 */
export function useKeyedSubmit<Key, T>(
  family: AtomFamily<Key, Atom<unknown>>,
  key: Key,
): {
  readonly submit: (
    work: FamilyWork<T>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<FamilyOperationOutcome<T>>
  readonly cancel: (reason?: unknown) => void
  readonly state: KeyedSubmitState<T>
  readonly pending: boolean
} {
  const [state, setState] = useState<KeyedSubmitState<T>>({
    status: 'idle',
    outcome: null,
  })
  const keyRef = useRef(key)
  useEffect(() => {
    keyRef.current = key
  })

  const submit = useCallback(
    async (
      work: FamilyWork<T>,
      options?: { readonly signal?: AbortSignal },
    ): Promise<FamilyOperationOutcome<T>> => {
      setState({ status: 'pending', outcome: null })
      const outcome = await family.submit<T>(keyRef.current, work, options)
      if (outcome.status === 'duplicate') {
        setState({ status: 'duplicate', outcome })
        void outcome.join().then((joined) => {
          setState({
            status:
              joined.status === 'success'
                ? 'success'
                : joined.status === 'cancelled'
                  ? 'cancelled'
                  : 'error',
            outcome: joined,
          })
        })
      } else {
        setState({ status: outcome.status, outcome })
      }
      return outcome
    },
    [family],
  )

  const cancel = useCallback(
    (reason?: unknown): void => {
      family.cancel(keyRef.current, reason)
    },
    [family],
  )

  return {
    submit,
    cancel,
    state,
    pending: state.status === 'pending',
  }
}

/** Convenience alias matching the hook's domain name. */
export const useAtomFamily: typeof useOwnedAtomFamily = useOwnedAtomFamily

/** Convenience alias for list-oriented call sites. */
export const useListFamily: typeof useOwnedAtomFamily = useOwnedAtomFamily
