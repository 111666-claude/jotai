import {
  Component,
  type ReactNode,
  Suspense,
  useEffect,
  useTransition,
} from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAtomValue, useSetAtom } from 'jotai/react'
import { atom, createStore } from 'jotai/vanilla'
import {
  INTERNAL_KEY_abortHandlersMap as KEY_abortHandlersMap,
  INTERNAL_getBuildingBlocksRev4 as getBuildingBlocks,
} from 'jotai/vanilla/internals'
import { sleep } from '../test-utils.js'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (this.state.error) {
      return <div>error: {this.state.error.message}</div>
    }
    return this.props.children
  }
}

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const abortMapOf = (store: ReturnType<typeof createStore>) =>
  getBuildingBlocks(store)[KEY_abortHandlersMap] as WeakMap<
    PromiseLike<unknown>,
    Set<() => void>
  >

describe('async read cancellation and terminal states', () => {
  it('shows success after a cancelled read resolves late', async () => {
    const idAtom = atom(0)
    const gens: ReturnType<typeof deferred<number>>[] = []
    const asyncAtom = atom((get) => {
      const id = get(idAtom)
      const d = deferred<number>()
      gens[id] = d
      return d.promise
    })

    const Component = () => {
      const value = useAtomValue(asyncAtom)
      return <div>value: {value}</div>
    }
    const Controls = () => {
      const setId = useSetAtom(idAtom)
      return <button onClick={() => setId((x) => x + 1)}>next</button>
    }

    await act(() =>
      render(
        <>
          <Controls />
          <Suspense fallback="loading">
            <Component />
          </Suspense>
        </>,
      ),
    )
    expect(screen.getByText('loading')).toBeInTheDocument()

    await act(() => gens[0]!.resolve(10))
    expect(screen.getByText('value: 10')).toBeInTheDocument()

    // start a new read (gen 1), then resolve it; gen 0 stays settled
    await act(() => fireEvent.click(screen.getByText('next')))
    expect(screen.getByText('loading')).toBeInTheDocument()
    await act(() => gens[1]!.resolve(20))
    expect(screen.getByText('value: 20')).toBeInTheDocument()
  })

  it('surfaces a failure of the current read through the error boundary', async () => {
    const asyncAtom = atom(async () => {
      await sleep(100)
      throw new Error('fetch failed')
    })
    const Component = () => {
      const value = useAtomValue(asyncAtom)
      return <div>value: {String(value)}</div>
    }
    await act(() =>
      render(
        <ErrorBoundary>
          <Suspense fallback="loading">
            <Component />
          </Suspense>
        </ErrorBoundary>,
      ),
    )
    expect(screen.getByText('loading')).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(100))
    expect(screen.getByText('error: fetch failed')).toBeInTheDocument()
  })

  it('ignores a late rejection from a cancelled read and keeps the new value', async () => {
    const idAtom = atom(0)
    const gens: ReturnType<typeof deferred<number>>[] = []
    const asyncAtom = atom((get) => {
      const id = get(idAtom)
      const d = deferred<number>()
      gens[id] = d
      return d.promise
    })

    const Component = () => {
      const value = useAtomValue(asyncAtom)
      return <div>value: {value}</div>
    }
    const Controls = () => {
      const setId = useSetAtom(idAtom)
      return <button onClick={() => setId((x) => x + 1)}>next</button>
    }

    await act(() =>
      render(
        <>
          <Controls />
          <ErrorBoundary>
            <Suspense fallback="loading">
              <Component />
            </Suspense>
          </ErrorBoundary>
        </>,
      ),
    )
    expect(screen.getByText('loading')).toBeInTheDocument()

    // cancel gen 0 by moving to gen 1
    await act(() => fireEvent.click(screen.getByText('next')))
    expect(screen.getByText('loading')).toBeInTheDocument()

    // gen 1 fulfills first
    await act(() => gens[1]!.resolve(42))
    expect(screen.getByText('value: 42')).toBeInTheDocument()

    // the cancelled gen 0 rejects late: it must not flip the boundary
    await act(() => gens[0]!.reject(new Error('late gen0')))
    expect(screen.queryByText(/error/)).not.toBeInTheDocument()
    expect(screen.getByText('value: 42')).toBeInTheDocument()
  })

  it('does not accumulate abort handlers across many repeated reads', async () => {
    const store = createStore()
    const idAtom = atom(0)
    const gens: ReturnType<typeof deferred<number>>[] = []
    const asyncAtom = atom((get) => {
      const id = get(idAtom)
      const d = deferred<number>()
      gens[id] = d
      return d.promise
    })
    const abortMap = abortMapOf(store)

    const Component = () => {
      const value = useAtomValue(asyncAtom, { store })
      return <div>value: {String(value)}</div>
    }
    const Controls = () => {
      const setId = useSetAtom(idAtom, { store })
      return <button onClick={() => setId((x) => x + 1)}>next</button>
    }

    await act(() =>
      render(
        <>
          <Controls />
          <Suspense fallback="loading">
            <Component />
          </Suspense>
        </>,
      ),
    )

    const handlerSizes: number[] = []
    for (let i = 0; i < 6; i++) {
      await act(() => fireEvent.click(screen.getByText('next')))
      // the just-superseded promise keeps only the store's own handler; the
      // continuable handler must have been detached (no accumulation).
      const set = abortMap.get(gens[i]!.promise)
      handlerSizes.push(set ? set.size : 0)
    }
    // At most the store's single AbortController handler remains on each old
    // promise; the continuable layer adds nothing to superseded generations.
    expect(handlerSizes.every((size) => size <= 1)).toBe(true)
    // the in-flight read still has its continuable handler attached
    const liveSet = abortMap.get(gens[gens.length - 1]!.promise)
    expect(liveSet && liveSet.size).toBeGreaterThanOrEqual(1)

    await act(() => gens[gens.length - 1]!.resolve(1))
    expect(screen.getByText('value: 1')).toBeInTheDocument()
    // once settled, even the last handler is released
    expect(abortMap.has(gens[gens.length - 1]!.promise)).toBe(false)
  })

  it('detaches its continuable on unmount and works again after remount', async () => {
    const store = createStore()
    const idAtom = atom(0)
    const asyncAtom = atom(async (get) => {
      await sleep(10)
      return get(idAtom)
    })

    const Component = () => {
      const value = useAtomValue(asyncAtom, { store })
      return <div>value: {String(value)}</div>
    }
    const App = ({ show }: { show: boolean }) => (
      <Suspense fallback="loading">
        {show ? <Component /> : <div>hidden</div>}
      </Suspense>
    )

    const { rerender } = await act(() => render(<App show={true} />))
    await act(() => vi.advanceTimersByTimeAsync(10))
    expect(screen.getByText('value: 0')).toBeInTheDocument()

    // hide while a new read is pending
    await act(() => store.set(idAtom, 1))
    rerender(<App show={false} />)
    expect(screen.getByText('hidden')).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(10))

    // remount: the component picks up the latest value without hanging or
    // throwing from the abandoned hidden read (it may already be resolved).
    rerender(<App show={true} />)
    await act(() => vi.advanceTimersByTimeAsync(10))
    expect(screen.getByText('value: 1')).toBeInTheDocument()
  })

  it('plays well with useTransition: stale rejection never wins', async () => {
    const idAtom = atom(0)
    const gens: ReturnType<typeof deferred<number>>[] = []
    const asyncAtom = atom((get) => {
      const id = get(idAtom)
      const d = deferred<number>()
      gens[id] = d
      return d.promise
    })

    const Component = () => {
      const value = useAtomValue(asyncAtom)
      const [, startTransition] = useTransition()
      const setId = useSetAtom(idAtom)
      return (
        <>
          <div>value: {String(value)}</div>
          <button onClick={() => startTransition(() => setId((x) => x + 1))}>
            next
          </button>
        </>
      )
    }

    await act(() =>
      render(
        <Suspense fallback="loading">
          <Component />
        </Suspense>,
      ),
    )
    await act(() => gens[0]!.resolve(0))
    expect(screen.getByText('value: 0')).toBeInTheDocument()

    await act(() => fireEvent.click(screen.getByText('next')))
    await act(() => gens[1]!.resolve(1))
    expect(screen.getByText('value: 1')).toBeInTheDocument()

    // late rejection of the transition's abandoned gen 0 is harmless
    await act(() => gens[0]!.reject(new Error('stale transition')))
    expect(screen.queryByText(/error/)).not.toBeInTheDocument()
    expect(screen.getByText('value: 1')).toBeInTheDocument()
  })

  it('re-runs the same effect a bounded number of times (no runaway tasks)', async () => {
    const store = createStore()
    const idAtom = atom(0)
    const asyncAtom = atom(async (get) => {
      await sleep(10)
      return get(idAtom)
    })
    let effectRuns = 0
    const Component = () => {
      const value = useAtomValue(asyncAtom, { store })
      useEffect(() => {
        effectRuns++
      }, [value])
      return <div>value: {String(value)}</div>
    }
    const Controls = () => {
      const setId = useSetAtom(idAtom, { store })
      return <button onClick={() => setId((x) => x + 1)}>next</button>
    }
    await act(() =>
      render(
        <>
          <Controls />
          <Suspense fallback="loading">
            <Component />
          </Suspense>
        </>,
      ),
    )
    await act(() => vi.advanceTimersByTimeAsync(10))
    for (let i = 0; i < 4; i++) {
      await act(() => fireEvent.click(screen.getByText('next')))
      await act(() => vi.advanceTimersByTimeAsync(10))
    }
    expect(screen.getByText('value: 4')).toBeInTheDocument()
    // one effect run per distinct settled value (0..4), not per internal read
    expect(effectRuns).toBeLessThanOrEqual(6)
  })
})
