'use client'

import { useCallback, useRef } from 'react'
import type {
  ExtractAtomArgs,
  ExtractAtomResult,
  WritableAtom,
} from '../vanilla.js'
import { useStore } from './Provider.js'

type SetAtom<Args extends unknown[], Result> = (...args: Args) => Result
type Options = Parameters<typeof useStore>[0]

export function useSetAtom<Value, Args extends unknown[], Result>(
  atom: WritableAtom<Value, Args, Result>,
  options?: Options,
): SetAtom<Args, Result>

export function useSetAtom<
  AtomType extends WritableAtom<unknown, never[], unknown>,
>(
  atom: AtomType,
  options?: Options,
): SetAtom<ExtractAtomArgs<AtomType>, ExtractAtomResult<AtomType>>

export function useSetAtom<Value, Args extends unknown[], Result>(
  atom: WritableAtom<Value, Args, Result>,
  options?: Options,
) {
  const store = useStore(options)
  // Keep a live reference to the store of the hook's current Provider
  // generation. The returned callback is stable per atom, so a caller that
  // retained the setter across a Provider/store switch still writes through
  // the store the component tree is currently bound to, instead of the
  // superseded store captured in an older closure.
  const storeRef = useRef(store)
  // eslint-disable-next-line react-hooks/refs
  storeRef.current = store
  const setAtom = useCallback(
    (...args: Args) => {
      if (process.env.NODE_ENV !== 'production' && !('write' in atom)) {
        // useAtom can pass non writable atom with wrong type assertion,
        // so we should check here.
        throw new Error('not writable atom')
      }
      return storeRef.current.set(atom, ...args)
    },
    [atom],
  )
  return setAtom
}
