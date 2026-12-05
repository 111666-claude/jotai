'use client'

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
} from 'react'
import type { FunctionComponent, ReactElement, ReactNode } from 'react'
import { INTERNAL_advanceStoreGenerationRev4 } from '../vanilla/internals.js'
import { createStore, getDefaultStore } from '../vanilla.js'

type Store = ReturnType<typeof createStore>

type StoreContextType = ReturnType<typeof createContext<Store | undefined>>
const StoreContext: StoreContextType = createContext<Store | undefined>(
  undefined,
)

type Options = {
  store?: Store
}

export function useStore(options?: Options): Store {
  const store = useContext(StoreContext)
  return options?.store || store || getDefaultStore()
}

/**
 * Pending generation bumps keyed by store. A cleanup schedules a bump on a
 * microtask; the StrictMode mount-time cleanup/setup double-invoke cancels
 * the token for the same store before the microtask runs, so the simulated
 * unmount does not end the initial generation.
 */
const pendingGenerationBumps = new WeakMap<Store, { cancelled: boolean }>()

function useStoreGenerationLifecycle(store: Store): void {
  useEffect(() => {
    // A StrictMode re-setup cancels the bump scheduled by the cleanup that
    // immediately preceded it for this same store.
    const pending = pendingGenerationBumps.get(store)
    if (pending) {
      pending.cancelled = true
    }
    return () => {
      // The Provider binding to this store is ending: real unmount or a
      // `store` prop switch. Advance the store's write generation so async
      // continuations and onMount setters captured by this binding reject
      // their late commits instead of leaking into a remounted generation.
      const token = { cancelled: false }
      pendingGenerationBumps.set(store, token)
      queueMicrotask(() => {
        if (!token.cancelled) {
          INTERNAL_advanceStoreGenerationRev4(store)
        }
      })
    }
  }, [store])
}

export function Provider({
  children,
  store,
}: {
  children?: ReactNode
  store?: Store
}): ReactElement<
  { value: Store | undefined },
  FunctionComponent<{ value: Store }>
> {
  // The internal store is created once per Provider instance. An explicit
  // `store` prop always wins and is never replaced.
  const [internalStore] = useState<Store | null>(() =>
    store ? null : createStore(),
  )
  const currentStore = store ?? internalStore!
  // Runs unconditionally, including the explicit `store` prop case, so that
  // unmounting a Provider bound to a shared store advances its generation.
  useStoreGenerationLifecycle(currentStore)
  return createElement(StoreContext.Provider, { value: currentStore }, children)
}
