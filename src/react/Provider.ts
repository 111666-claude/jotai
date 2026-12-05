'use client'

import { createContext, createElement, useContext, useState } from 'react'
import type { FunctionComponent, ReactElement, ReactNode } from 'react'
import { createStore, getDefaultStore } from '../vanilla.js'

type Store = ReturnType<typeof createStore>

type StoreContextType = ReturnType<typeof createContext<Store | undefined>>
const StoreContext: StoreContextType = createContext<Store | undefined>(
  undefined,
)

/**
 * Identity of a Provider generation.
 *
 * A generation is bound to the exact store instance the Provider currently
 * exposes. Whenever the store identity changes at runtime (or a Provider
 * mounts), a new generation id is issued. Write transactions propagate the
 * store identity they were issued with, and views only commit notifications
 * that belong to their current generation.
 */
export type StoreGeneration = {
  readonly id: number
  readonly store: Store
}

const StoreGenerationContext = createContext<StoreGeneration | undefined>(
  undefined,
)

let storeGenerationSeq = 0

function nextStoreGeneration(store: Store): StoreGeneration {
  return { id: ++storeGenerationSeq, store }
}

/**
 * Tracks the generation of the store rendered by a Provider. The state is
 * adjusted during render when the store identity changes, which is the
 * supported React pattern for tracking a changing prop/value.
 */
function useStoreGeneration(store: Store): StoreGeneration {
  const [generation, setGeneration] = useState<StoreGeneration>(() =>
    nextStoreGeneration(store),
  )
  if (generation.store !== store) {
    const next = nextStoreGeneration(store)
    setGeneration(next)
    return next
  }
  return generation
}

type Options = {
  store?: Store
}

export function useStore(options?: Options): Store {
  const store = useContext(StoreContext)
  return options?.store || store || getDefaultStore()
}

/**
 * Returns the current store together with its Provider generation.
 *
 * The generation context carries the Provider's current store identity; an
 * explicit `options.store` (or the global default store) gets a stable
 * per-hook generation token instead.
 */
export function useStoreGenerationBinding(options?: Options): StoreGeneration {
  const contextGeneration = useContext(StoreGenerationContext)
  const explicitStore = options?.store
  const store = explicitStore || contextGeneration?.store || getDefaultStore()
  const [standaloneGeneration, setStandaloneGeneration] =
    useState<StoreGeneration>(() => nextStoreGeneration(store))
  if (!contextGeneration || explicitStore) {
    if (standaloneGeneration.store !== store) {
      const next = nextStoreGeneration(store)
      setStandaloneGeneration(next)
      return next
    }
    return standaloneGeneration
  }
  return contextGeneration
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
  const [uncontrolledStore] = useState<Store | null>(() =>
    store ? null : createStore(),
  )
  const currentStore = store ?? uncontrolledStore!
  const generation = useStoreGeneration(currentStore)
  return createElement(
    StoreContext.Provider,
    { value: currentStore },
    createElement(
      StoreGenerationContext.Provider,
      { value: generation },
      children,
    ),
  )
}
