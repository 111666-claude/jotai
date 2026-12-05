import { StrictMode, useEffect, useTransition } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Provider,
  useAtomValue,
  useAtomValueRawSync,
  useSetAtom,
  useTransaction,
} from 'jotai/react'
import { useAtomCallback } from 'jotai/react/utils'
import { atom, createStore } from 'jotai/vanilla'

describe('Provider generation identity', () => {
  it('switches every reader (raw and sync) to the runtime-swapped store', async () => {
    const countAtom = atom(0)
    const storeA = createStore()
    const storeB = createStore()
    storeA.set(countAtom, 100)
    storeB.set(countAtom, 200)

    const RawReader = () => (
      <div data-testid="raw">raw:{useAtomValue(countAtom)}</div>
    )
    const SyncReader = () => (
      <div data-testid="sync">sync:{useAtomValueRawSync(countAtom)}</div>
    )

    const App = ({ store }: { store: ReturnType<typeof createStore> }) => (
      <StrictMode>
        <Provider store={store}>
          <RawReader />
          <SyncReader />
        </Provider>
      </StrictMode>
    )

    const { rerender } = render(<App store={storeA} />)
    expect(screen.getByTestId('raw')).toHaveTextContent('raw:100')
    expect(screen.getByTestId('sync')).toHaveTextContent('sync:100')

    await act(async () => {
      rerender(<App store={storeB} />)
    })

    expect(screen.getByTestId('raw')).toHaveTextContent('raw:200')
    expect(screen.getByTestId('sync')).toHaveTextContent('sync:200')
  })

  it('keeps a retained useSetAtom setter bound to the current generation store', () => {
    const countAtom = atom(0)
    const storeA = createStore()
    const storeB = createStore()
    storeA.set(countAtom, 10)
    storeB.set(countAtom, 20)

    const retained: { set?: (value: number) => void } = {}

    const Reader = () => {
      const value = useAtomValue(countAtom)
      const setCount = useSetAtom(countAtom)
      if (retained.set === undefined) {
        retained.set = setCount
      }
      return <div data-testid="reader">value:{value}</div>
    }

    const App = ({ store }: { store: ReturnType<typeof createStore> }) => (
      <Provider store={store}>
        <Reader />
      </Provider>
    )

    const { rerender } = render(<App store={storeA} />)
    expect(screen.getByTestId('reader')).toHaveTextContent('value:10')
    const firstSetter = retained.set!

    rerender(<App store={storeB} />)
    expect(screen.getByTestId('reader')).toHaveTextContent('value:20')

    act(() => firstSetter(99))

    expect(screen.getByTestId('reader')).toHaveTextContent('value:99')
    expect(storeB.get(countAtom)).toBe(99)
    expect(storeA.get(countAtom)).toBe(10)
  })

  it('keeps a retained useAtomCallback writer bound to the current generation store', () => {
    const countAtom = atom(0)
    const storeA = createStore()
    const storeB = createStore()
    storeA.set(countAtom, 1)
    storeB.set(countAtom, 2)

    const retained: { call?: (value: number) => number } = {}

    const Monitor = ({ store }: { store: ReturnType<typeof createStore> }) => {
      const call = useAtomCallback(
        (_get, set, value: number) => {
          set(countAtom, value)
          return value
        },
        { store },
      )
      if (retained.call === undefined) {
        retained.call = call
      }
      return null
    }

    const App = ({ store }: { store: ReturnType<typeof createStore> }) => (
      <Provider store={store}>
        <Monitor store={store} />
      </Provider>
    )

    const { rerender } = render(<App store={storeA} />)
    const firstCall = retained.call!

    rerender(<App store={storeB} />)
    expect(storeB.get(countAtom)).toBe(2)

    act(() => firstCall(5))

    expect(storeB.get(countAtom)).toBe(5)
    expect(storeA.get(countAtom)).toBe(1)
  })

  it('isolates nested Providers and flushes the inner write synchronously', () => {
    const countAtom = atom(0)
    const outerStore = createStore()
    const innerStore = createStore()
    const observed: number[] = []

    const OuterReader = () => (
      <div data-testid="outer">outer:{useAtomValue(countAtom)}</div>
    )
    const Inner = () => {
      const value = useAtomValue(countAtom)
      const setCount = useSetAtom(countAtom)
      return (
        <>
          <div data-testid="inner">inner:{value}</div>
          <button
            data-testid="inner-button"
            onClick={() => {
              setCount(42)
              observed.push(innerStore.get(countAtom))
            }}
          >
            set inner
          </button>
        </>
      )
    }

    render(
      <Provider store={outerStore}>
        <OuterReader />
        <Provider store={innerStore}>
          <Inner />
        </Provider>
      </Provider>,
    )

    expect(screen.getByTestId('outer')).toHaveTextContent('outer:0')
    expect(screen.getByTestId('inner')).toHaveTextContent('inner:0')

    fireEvent.click(screen.getByTestId('inner-button'))

    expect(observed).toEqual([42])
    expect(screen.getByTestId('inner')).toHaveTextContent('inner:42')
    expect(screen.getByTestId('outer')).toHaveTextContent('outer:0')
    expect(innerStore.get(countAtom)).toBe(42)
    expect(outerStore.get(countAtom)).toBe(0)
  })
})

describe('write transactions in React', () => {
  it('restores every atom and the view when a batch write fails', () => {
    const a1 = atom(0)
    const a2 = atom(0)
    const a3 = atom(0)
    const store = createStore()
    const failure = new Error('batch-write-failed')
    const batchAtom = atom(null, (_get, set) => {
      set(a1, 1)
      set(a2, 2)
      set(a3, 3)
      throw failure
    })

    const View = () => {
      const v1 = useAtomValue(a1)
      const v2 = useAtomValue(a2)
      const v3 = useAtomValue(a3)
      const runBatch = useSetAtom(batchAtom)
      return (
        <>
          <div data-testid="values">
            {v1},{v2},{v3}
          </div>
          <button
            onClick={() => {
              expect(() => runBatch()).toThrow(failure)
            }}
          >
            run batch
          </button>
        </>
      )
    }

    render(
      <Provider store={store}>
        <View />
      </Provider>,
    )
    expect(screen.getByTestId('values')).toHaveTextContent('0,0,0')

    fireEvent.click(screen.getByText('run batch'))

    expect(screen.getByTestId('values')).toHaveTextContent('0,0,0')
    expect(store.get(a1)).toBe(0)
    expect(store.get(a2)).toBe(0)
    expect(store.get(a3)).toBe(0)
  })

  it('useTransaction rolls back a failed batch through the hook', () => {
    const x = atom(0)
    const y = atom(0)
    const store = createStore()
    const failure = new TypeError('hook-transaction-failed')

    const View = () => {
      const vx = useAtomValue(x)
      const vy = useAtomValue(y)
      const runTransaction = useTransaction()
      return (
        <>
          <div data-testid="xy">
            {vx},{vy}
          </div>
          <button
            onClick={() => {
              expect(() =>
                runTransaction(() => {
                  store.set(x, 1)
                  store.set(y, 2)
                  throw failure
                }),
              ).toThrow(failure)
            }}
          >
            run
          </button>
        </>
      )
    }

    render(
      <Provider store={store}>
        <View />
      </Provider>,
    )
    expect(screen.getByTestId('xy')).toHaveTextContent('0,0')

    fireEvent.click(screen.getByText('run'))

    expect(screen.getByTestId('xy')).toHaveTextContent('0,0')
    expect(store.get(x)).toBe(0)
    expect(store.get(y)).toBe(0)
  })

  it('propagates store identity through a retained transaction runner and setter', () => {
    const countAtom = atom(0)
    const storeA = createStore()
    const storeB = createStore()
    storeA.set(countAtom, 1)
    storeB.set(countAtom, 2)

    const retained: {
      run?: <T>(fn: () => T) => T
      set?: (value: number) => void
    } = {}

    const Reader = () => {
      const value = useAtomValue(countAtom)
      const setCount = useSetAtom(countAtom)
      const runTransaction = useTransaction()
      if (retained.run === undefined) {
        retained.run = runTransaction
        retained.set = setCount
      }
      return <div data-testid="reader">value:{value}</div>
    }

    const App = ({ store }: { store: ReturnType<typeof createStore> }) => (
      <Provider store={store}>
        <Reader />
      </Provider>
    )

    const { rerender } = render(<App store={storeA} />)
    expect(screen.getByTestId('reader')).toHaveTextContent('value:1')

    rerender(<App store={storeB} />)
    expect(screen.getByTestId('reader')).toHaveTextContent('value:2')

    act(() => {
      retained.run!(() => {
        retained.set!(7)
      })
    })

    expect(screen.getByTestId('reader')).toHaveTextContent('value:7')
    expect(storeB.get(countAtom)).toBe(7)
    expect(storeA.get(countAtom)).toBe(1)
  })

  it('commits multiple separate setters batched in startTransition coherently', async () => {
    const x = atom(0)
    const y = atom(0)
    const store = createStore()

    const Reader = () => (
      <div data-testid="xy">
        {useAtomValue(x)},{useAtomValue(y)}
      </div>
    )
    const Controls = () => {
      const setX = useSetAtom(x)
      const setY = useSetAtom(y)
      const [, startTransition] = useTransition()
      return (
        <button
          onClick={() =>
            startTransition(() => {
              setX((current) => current + 1)
              setY((current) => current + 2)
            })
          }
        >
          batch
        </button>
      )
    }

    render(
      <Provider store={store}>
        <Reader />
        <Controls />
      </Provider>,
    )
    expect(screen.getByTestId('xy')).toHaveTextContent('0,0')

    await act(async () => {
      fireEvent.click(screen.getByText('batch'))
    })

    expect(screen.getByTestId('xy')).toHaveTextContent('1,2')
    expect(store.get(x)).toBe(1)
    expect(store.get(y)).toBe(2)
  })

  it('rolls back a failed logical write invoked inside a transition', async () => {
    const x = atom(0)
    const y = atom(0)
    const store = createStore()
    const failAtom = atom(null, (_get, set) => {
      set(x, 9)
      set(y, 9)
      throw new Error('transition failure')
    })

    const View = () => {
      const vx = useAtomValue(x)
      const vy = useAtomValue(y)
      const setFail = useSetAtom(failAtom)
      return (
        <>
          <div data-testid="xy">
            {vx},{vy}
          </div>
          <button
            onClick={() => {
              try {
                setFail()
              } catch {
                // The transaction already rolled the store back.
              }
            }}
          >
            fail
          </button>
        </>
      )
    }

    render(
      <Provider store={store}>
        <View />
      </Provider>,
    )
    expect(screen.getByTestId('xy')).toHaveTextContent('0,0')

    await act(async () => {
      fireEvent.click(screen.getByText('fail'))
    })

    expect(screen.getByTestId('xy')).toHaveTextContent('0,0')
    expect(store.get(x)).toBe(0)
    expect(store.get(y)).toBe(0)
  })
})

describe('useAtomCallback lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('stops its interval after unmount and never leaves pending writes', () => {
    const countAtom = atom(0)
    const store = createStore()
    const reads = vi.fn()

    const Monitor = () => {
      const readCount = useAtomCallback((get) => {
        const value = get(countAtom)
        reads(value)
        return value
      })
      useEffect(() => {
        const timer = setInterval(() => {
          readCount()
        }, 100)
        return () => clearInterval(timer)
      }, [readCount])
      return null
    }

    const { unmount } = render(
      <Provider store={store}>
        <Monitor />
      </Provider>,
    )

    store.set(countAtom, 1)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    const callsBeforeUnmount = reads.mock.calls.length
    expect(callsBeforeUnmount).toBeGreaterThan(0)

    unmount()
    const callsAtUnmount = reads.mock.calls.length
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(reads.mock.calls.length).toBe(callsAtUnmount)
  })
})
