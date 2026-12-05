import { Component, Suspense } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Provider, useAtomValue } from 'jotai/react'
import { atom, createStore } from 'jotai/vanilla'
import {
  INTERNAL_KEY_atomStateMap as KEY_atomStateMap,
  INTERNAL_KEY_storeGenerationHolder as KEY_storeGenerationHolder,
  INTERNAL_getBuildingBlocksRev4 as getBuildingBlocks,
} from 'jotai/vanilla/internals'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class Boundary extends Component<
  { children: ReactNode; label: string },
  { error: unknown }
> {
  state = { error: undefined as unknown }
  static getDerivedStateFromError(error: unknown) {
    return { error }
  }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    // Keep the boundary observable in assertions without noise.
    void error
    void info
  }
  render() {
    if (this.state.error !== undefined) {
      return (
        <div data-testid={`error-${this.props.label}`}>
          {this.state.error instanceof Error
            ? this.state.error.message
            : String(this.state.error)}
        </div>
      )
    }
    return this.props.children
  }
}

describe('Provider store generation across unmount/remount', () => {
  it('rejects a stale onMount effect commit after Provider unmount and isolates the remounted generation', async () => {
    const store = createStore()
    const valueAtom = atom(0)
    const request1 = deferred<number>()
    const request2 = deferred<number>()
    const mounts: number[] = []
    const cleanups: number[] = []

    valueAtom.onMount = (set) => {
      const generation = mounts.length + 1
      mounts.push(generation)
      if (generation === 1) {
        // An async effect continuation that is not cancelled by user code.
        request1.promise.then((value) => set(value))
      } else {
        request2.promise.then((value) => set(value))
      }
      return () => {
        cleanups.push(generation)
      }
    }

    const Reader = () => (
      <div data-testid="reader">value:{useAtomValue(valueAtom)}</div>
    )
    const App = ({ show }: { show: boolean }) =>
      show ? (
        <Provider store={store}>
          <Reader />
        </Provider>
      ) : (
        <div>gone</div>
      )

    const { rerender } = render(<App show />)
    await act(async () => {})
    expect(screen.getByTestId('reader')).toHaveTextContent('value:0')
    expect(mounts).toEqual([1])
    expect(cleanups).toEqual([])

    // Unmount the Provider: the generation-1 cleanup runs exactly once.
    await act(async () => rerender(<App show={false} />))
    expect(screen.getByText('gone')).toBeInTheDocument()
    expect(cleanups).toEqual([1])
    expect(getBuildingBlocks(store)[KEY_storeGenerationHolder][0]).toBe(1)

    // The generation-1 request resolves late. Its effect setter belongs to
    // the ended generation and must not commit into the shared store.
    await act(async () => {
      request1.resolve(42)
    })
    expect(store.get(valueAtom)).toBe(0)
    expect(cleanups).toEqual([1])

    // Remount the same store: the new generation starts from the clean
    // confirmed value, not the previous operation's intermediate result.
    await act(async () => rerender(<App show />))
    expect(screen.getByTestId('reader')).toHaveTextContent('value:0')
    expect(mounts).toEqual([1, 2])
    expect(cleanups).toEqual([1])

    // The generation-2 request commits normally and is isolated.
    await act(async () => {
      request2.resolve(7)
    })
    expect(await screen.findByTestId('reader')).toHaveTextContent('value:7')
    expect(store.get(valueAtom)).toBe(7)
    expect(cleanups).toEqual([1])
  })

  it('keeps async derived results and later requests isolated across the cycle', async () => {
    const store = createStore()
    const idAtom = atom(0)
    const request0 = deferred<string>()
    const request1 = deferred<string>()
    const starts: number[] = []

    const dataAtom = atom(async (get) => {
      const id = get(idAtom)
      starts.push(id)
      return id === 0 ? await request0.promise : await request1.promise
    })

    const Reader = () => (
      <div data-testid="reader">{useAtomValue(dataAtom)}</div>
    )
    const App = ({ show }: { show: boolean }) =>
      show ? (
        <Provider store={store}>
          <Suspense fallback={<div>loading</div>}>
            <Reader />
          </Suspense>
        </Provider>
      ) : (
        <div>gone</div>
      )

    const { rerender } = render(<App show />)
    await act(async () => {})
    expect(screen.getByText('loading')).toBeInTheDocument()
    expect(starts).toEqual([0])

    await act(async () => rerender(<App show={false} />))
    await act(async () => rerender(<App show />))
    expect(screen.getByText('loading')).toBeInTheDocument()

    // Old request resolves while the remounted tree is suspended on it.
    await act(async () => {
      request0.resolve('zero')
    })
    expect(await screen.findByTestId('reader')).toHaveTextContent('zero')

    // A subsequent request must produce its own result.
    await act(async () => {
      store.set(idAtom, 1)
    })
    expect(screen.getByText('loading')).toBeInTheDocument()
    await act(async () => {
      request1.resolve('one')
    })
    expect(await screen.findByTestId('reader')).toHaveTextContent('one')
    expect(starts).toEqual([0, 1])
  })

  it('does not let a stale async continuation rebuild inherited dependencies', async () => {
    const store = createStore()
    const idAtom = atom(0)
    const extraAtom = atom('extra')
    const gate = deferred<void>()

    const dataAtom = atom(async (get) => {
      const id = get(idAtom)
      await gate.promise
      // Dependency acquired after an await (dynamic dependency).
      const extra = get(extraAtom)
      return `${id}:${extra}`
    })

    const Reader = () => (
      <div data-testid="reader">{useAtomValue(dataAtom)}</div>
    )
    const App = ({ show }: { show: boolean }) =>
      show ? (
        <Provider store={store}>
          <Suspense fallback={<div>loading</div>}>
            <Reader />
          </Suspense>
        </Provider>
      ) : (
        <div>gone</div>
      )

    const { rerender } = render(<App show />)
    await act(async () => {})
    expect(screen.getByText('loading')).toBeInTheDocument()

    const atomStateMap = getBuildingBlocks(store)[KEY_atomStateMap] as WeakMap<
      object,
      { d: Map<object, number> }
    >
    const dataState = atomStateMap.get(dataAtom)!
    expect([...dataState.d.keys()]).toEqual([idAtom])

    // Unmount ends the generation before the gated continuation resumes.
    await act(async () => rerender(<App show={false} />))
    expect(getBuildingBlocks(store)[KEY_storeGenerationHolder][0]).toBe(1)

    // Resuming the stale read acquires `extraAtom`; the generation guard
    // must prevent that edge from being written into the shared dependency
    // map that a remounted store would inherit.
    await act(async () => {
      gate.resolve()
    })
    expect([...dataState.d.keys()]).toEqual([idAtom])

    // Remount still renders the settled cached result through the normal
    // promise channel (success path unchanged).
    await act(async () => rerender(<App show />))
    expect(await screen.findByTestId('reader')).toHaveTextContent('0:extra')
  })

  it('preserves stable value identity and suppresses notifications when a rebuild yields Object.is-equal values', () => {
    const baseAtom = atom({ n: 0 })
    const stableValue = { stable: true }
    const derivedAtom = atom((get) => {
      get(baseAtom)
      return stableValue
    })
    const listener = vi.fn()
    const store = createStore()
    const unsubscribe = store.sub(derivedAtom, listener)

    expect(store.get(derivedAtom)).toBe(stableValue)
    store.set(baseAtom, { n: 1 })
    expect(store.get(derivedAtom)).toBe(stableValue)
    expect(listener).not.toHaveBeenCalled()

    unsubscribe()
  })

  it('delivers a rejected generation result to the nearest boundary with its error class', async () => {
    class GenerationError extends Error {
      constructor(message: string) {
        super(message)
        this.name = 'GenerationError'
      }
    }
    const store = createStore()
    const idAtom = atom(0)
    const failure = deferred<never>()
    const dataAtom = atom(async (get) => {
      const id = get(idAtom)
      if (id === 0) {
        return await failure.promise
      }
      return `ok-${id}`
    })

    const Reader = () => (
      <div data-testid="reader">{useAtomValue(dataAtom)}</div>
    )
    const App = ({ show }: { show: boolean }) =>
      show ? (
        <Provider store={store}>
          <Boundary label="main">
            <Suspense fallback={<div>loading</div>}>
              <Reader />
            </Suspense>
          </Boundary>
        </Provider>
      ) : (
        <div>gone</div>
      )

    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    try {
      const { rerender } = render(<App show />)
      await act(async () => {})
      expect(screen.getByText('loading')).toBeInTheDocument()

      await act(async () => rerender(<App show={false} />))
      await act(async () => rerender(<App show />))
      expect(screen.getByText('loading')).toBeInTheDocument()

      await act(async () => {
        failure.reject(new GenerationError('stale-generation-failed'))
      })

      expect(await screen.findByTestId('error-main')).toHaveTextContent(
        'stale-generation-failed',
      )
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('keeps nested Providers on independent stores and plain useAtom writes working', async () => {
    const outerStore = createStore()
    const innerStore = createStore()
    const countAtom = atom(0)

    const OuterReader = () => (
      <div data-testid="outer">outer:{useAtomValue(countAtom)}</div>
    )
    const InnerReader = () => (
      <div data-testid="inner">inner:{useAtomValue(countAtom)}</div>
    )

    render(
      <Provider store={outerStore}>
        <OuterReader />
        <Provider store={innerStore}>
          <InnerReader />
        </Provider>
      </Provider>,
    )

    expect(screen.getByTestId('outer')).toHaveTextContent('outer:0')
    expect(screen.getByTestId('inner')).toHaveTextContent('inner:0')

    await act(async () => {
      outerStore.set(countAtom, 1)
      innerStore.set(countAtom, 2)
    })

    expect(screen.getByTestId('outer')).toHaveTextContent('outer:1')
    expect(screen.getByTestId('inner')).toHaveTextContent('inner:2')
    expect(outerStore.get(countAtom)).toBe(1)
    expect(innerStore.get(countAtom)).toBe(2)
  })
})
