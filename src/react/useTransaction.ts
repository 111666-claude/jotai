'use client'

import { useCallback, useRef } from 'react'
import { transaction } from '../vanilla/transaction.js'
import { useStoreGenerationBinding } from './Provider.js'

type Options = Parameters<typeof useStoreGenerationBinding>[0]

/**
 * Returns a stable transaction runner bound to the store of the current
 * Provider generation.
 *
 * The runner executes `fn` as one atomic write transaction: a failure rolls
 * every touched atom back to the last confirmed state and preserves the
 * original error. The live generation reference means a runner retained
 * across a Provider/store switch still targets the hook's current generation.
 */
export function useTransaction(options?: Options): <T>(fn: () => T) => T {
  const generation = useStoreGenerationBinding(options)
  const generationRef = useRef(generation)
  // eslint-disable-next-line react-hooks/refs
  generationRef.current = generation
  return useCallback(
    <T>(fn: () => T): T => transaction(generationRef.current.store, fn),
    [generationRef],
  )
}
