import { StrictMode, useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Provider, useAtom } from 'jotai/react'
import { useKeyedSubmit, useOwnedAtomFamily } from 'jotai/react/utils'
import { atom, createStore } from 'jotai/vanilla'
import type { Atom, PrimitiveAtom } from 'jotai/vanilla'
import { atomFamily } from 'jotai/vanilla/utils'
import type { AtomFamily } from 'jotai/vanilla/utils'
import { sleep } from '../../test-utils.js'

type RowData = { id: string; label: string }

const keyOfId = (item: unknown): string => item as string

const atomFamilyTestFactory = (store: ReturnType<typeof createStore>) =>
  atomFamily((id: string) => atom(Number(id)), { store })

describe('useOwnedAtomFamily — list ownership and key reuse', () => {
  it('binds key life to the list: delete releases the row, reuse starts a fresh identity', async () => {
    const store = createStore()
    const listAtom = atom<string[]>(['1', '2'])
    const createdAtoms = new Map<string, PrimitiveAtom<RowData>>()
    const familyHandle: {
      family?: AtomFamily<string, PrimitiveAtom<RowData>>
    } = {}

    const initializeRow = (id: string): PrimitiveAtom<RowData> => {
      const row = atom<RowData>({ id, label: `item-${id}` })
      createdAtoms.set(id, row)
      return row
    }

    const Row = ({ id }: { id: string }) => {
      const family = familyHandle.family!
      const [row, setRow] = useAtom(family(id))
      return (
        <div>
          <span data-testid={`label-${id}`}>{row.label}</span>
          <button
            data-testid={`mutate-${id}`}
            onClick={() => setRow({ ...row, label: 'MUTATED-OLD-RECORD' })}
          >
            mutate
          </button>
        </div>
      )
    }

    const App = () => {
      const [ids, setIds] = useAtom(listAtom)
      const family = useOwnedAtomFamily(initializeRow, {
        store,
        listAtom,
        keyOf: keyOfId,
      })
      familyHandle.family = family
      return (
        <div>
          <button
            onClick={() => setIds((prev) => prev.filter((id) => id !== '1'))}
          >
            delete-1
          </button>
          <button onClick={() => setIds((prev) => [...prev, '1'])}>
            readd-1
          </button>
          <button onClick={() => setIds((prev) => [...prev])}>
            rerender-list
          </button>
          {ids.map((id) => (
            <Row key={id} id={id} />
          ))}
        </div>
      )
    }

    render(
      <StrictMode>
        <Provider store={store}>
          <App />
        </Provider>
      </StrictMode>,
    )

    expect(screen.getByTestId('label-1')).toHaveTextContent('item-1')
    expect(screen.getByTestId('label-2')).toHaveTextContent('item-2')

    // Mutate the first row so the old record is distinguishable.
    fireEvent.click(screen.getByTestId('mutate-1'))
    expect(screen.getByTestId('label-1')).toHaveTextContent(
      'MUTATED-OLD-RECORD',
    )
    const oldAtom = createdAtoms.get('1')!
    expect(store.get(oldAtom).label).toBe('MUTATED-OLD-RECORD')

    // Delete the row: ownership binding disposes the family entry.
    await act(async () => {
      fireEvent.click(screen.getByText('delete-1'))
    })
    expect(screen.queryByTestId('label-1')).not.toBeInTheDocument()
    expect(familyHandle.family?.has('1')).toBe(false)
    expect(familyHandle.family?.generation('1')).toBe(1)

    // Rapidly reuse the same key: a brand new identity renders the seed data,
    // never the mutated previous record.
    await act(async () => {
      fireEvent.click(screen.getByText('readd-1'))
    })
    await waitFor(() =>
      expect(screen.getByTestId('label-1')).toHaveTextContent('item-1'),
    )
    const newAtom = createdAtoms.get('1')!
    expect(newAtom).not.toBe(oldAtom)
    expect(familyHandle.family?.generation('1')).toBe(2)
    expect(store.get(newAtom).label).toBe('item-1')

    // The old callback/instance cannot write the new identity.
    store.set(oldAtom, { id: '1', label: 'STALE-WRITE' })
    expect(store.get(newAtom).label).toBe('item-1')

    // The family instance stays stable across unrelated re-renders.
    const stableFamily = familyHandle.family
    fireEvent.click(screen.getByText('rerender-list'))
    expect(familyHandle.family).toBe(stableFamily)
    expect(screen.getByTestId('label-1')).toHaveTextContent('item-1')
  })

  it('keeps the family stable when the component re-renders with an inline initializer', () => {
    const handle: { family?: AtomFamily<string, PrimitiveAtom<number>> } = {}
    const App = () => {
      const [tick, setTick] = useState(0)
      const family = useOwnedAtomFamily((id: string) => atom(Number(id)))
      handle.family = family
      return (
        <>
          <span>{tick}</span>
          <button onClick={() => setTick((t) => t + 1)}>tick</button>
          <span data-testid="value-7">
            {family('7').init ?? store.get(family('7'))}
          </span>
        </>
      )
    }
    const store = createStore()
    render(
      <Provider store={store}>
        <App />
      </Provider>,
    )
    const first = handle.family
    fireEvent.click(screen.getByText('tick'))
    fireEvent.click(screen.getByText('tick'))
    expect(handle.family).toBe(first)
    expect(store.get(first!('7'))).toBe(7)
  })
})

describe('useKeyedSubmit — distinguishable, recoverable outcomes', () => {
  type Work = (signal: AbortSignal) => Promise<string>

  const SubmitRow = ({
    family,
    id,
    slowWork,
    fastWork,
  }: {
    family: AtomFamily<string, Atom<number>>
    id: string
    slowWork: Work
    fastWork: Work
  }) => {
    const { submit, cancel, state, pending } = useKeyedSubmit<string, string>(
      family,
      id,
    )
    return (
      <div>
        <span data-testid="status">{state.status}</span>
        <span data-testid="pending">{String(pending)}</span>
        <button onClick={() => void submit(slowWork)}>start-slow</button>
        <button onClick={() => cancel()}>cancel</button>
        <button onClick={() => void submit(fastWork)}>retry-fast</button>
      </div>
    )
  }

  const setup = () => {
    const store = createStore()
    const family = atomFamilyTestFactory(store)
    const slowWork = vi.fn<Work>(
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('aborted-late'))
        }),
    )
    const fastWork = vi.fn<Work>(async () => {
      await sleep(5)
      return 'saved'
    })
    render(
      <Provider store={store}>
        <SubmitRow
          family={family}
          id="row-1"
          slowWork={slowWork}
          fastWork={fastWork}
        />
      </Provider>,
    )
    return { family, slowWork, fastWork }
  }

  it('coalesces duplicate triggers: work runs once and the duplicate recovers the result', async () => {
    const store = createStore()
    const family = atomFamilyTestFactory(store)
    const work = vi.fn<Work>(async () => {
      await sleep(60)
      return 'saved'
    })
    render(
      <Provider store={store}>
        <SubmitRow family={family} id="row-1" slowWork={work} fastWork={work} />
      </Provider>,
    )

    await act(async () => {
      fireEvent.click(screen.getByText('start-slow'))
    })
    expect(screen.getByTestId('status')).toHaveTextContent('pending')

    // Two rapid triggers: the second is a duplicate and must not start work.
    await act(async () => {
      fireEvent.click(screen.getByText('start-slow'))
    })
    expect(work).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent('duplicate'),
    )

    // The duplicate joins the owning run and the UI settles on its success.
    await act(async () => {
      await sleep(90)
    })
    expect(screen.getByTestId('status')).toHaveTextContent('success')
    expect(work).toHaveBeenCalledTimes(1)
  })

  it('cancels the in-flight submission and recovers with a retry', async () => {
    const { slowWork, fastWork } = setup()

    await act(async () => {
      fireEvent.click(screen.getByText('start-slow'))
    })
    expect(screen.getByTestId('status')).toHaveTextContent('pending')

    await act(async () => {
      fireEvent.click(screen.getByText('cancel'))
    })
    expect(screen.getByTestId('status')).toHaveTextContent('cancelled')
    expect(slowWork).toHaveBeenCalledTimes(1)

    await act(async () => {
      fireEvent.click(screen.getByText('retry-fast'))
      await sleep(20)
    })
    expect(screen.getByTestId('status')).toHaveTextContent('success')
    expect(fastWork).toHaveBeenCalledTimes(1)
  })
})
