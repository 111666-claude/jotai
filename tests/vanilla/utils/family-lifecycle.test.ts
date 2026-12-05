import LeakDetectorModule from 'jest-leak-detector'
import { describe, expect, it, vi } from 'vitest'
import { RESET, atomWithReset, splitAtom } from 'jotai/utils'
import { atom, createStore } from 'jotai/vanilla'
import type { Atom } from 'jotai/vanilla'
import {
  INTERNAL_KEY_atomStateMap as KEY_atomStateMap,
  INTERNAL_getBuildingBlocksRev4 as getBuildingBlocks,
} from 'jotai/vanilla/internals'
import { atomFamily } from 'jotai/vanilla/utils'
import type { FamilyEvent } from 'jotai/vanilla/utils'
import { sleep } from '../../test-utils.js'

const LeakDetector = (
  'default' in LeakDetectorModule
    ? LeakDetectorModule.default
    : LeakDetectorModule
) as typeof import('jest-leak-detector').default

describe('atomFamily lifecycle — classic compatibility', () => {
  it('keeps the classic cache, params, events and comparator API', () => {
    const events: FamilyEvent<string, ReturnType<typeof atom<string>>>[] = []
    const family = atomFamily((id: string) => atom(id))
    const unsubscribe = family.unstable_listen((event) => events.push(event))

    const first = family('a')
    expect(family('a')).toBe(first)
    expect([...family.getParams()]).toEqual(['a'])
    expect(family.has('a')).toBe(true)
    expect([...family.keys()]).toEqual(['a'])
    expect([...family.entries()].map(([key]) => key)).toEqual(['a'])

    family.remove('a')
    expect(family.has('a')).toBe(false)
    expect([...family.getParams()]).toEqual([])
    expect(events).toEqual([
      { type: 'create', key: 'a', generation: 1, atom: first },
      {
        type: 'remove',
        key: 'a',
        generation: 1,
        atom: first,
        reason: 'remove',
      },
    ])

    const second = family('a')
    expect(second).not.toBe(first)
    expect(family.generation('a')).toBe(2)
    unsubscribe()
    expect(family.subscribe(() => {})).toEqual(expect.any(Function))
  })

  it('supports custom areEqual like the todos example (param object keyed by id)', () => {
    type Param = { id: string; title?: string }
    const family = atomFamily(
      (param: Param) => atom({ ...param }),
      (a, b) => a.id === b.id,
    )

    const first = family({ id: '1', title: 'first' })
    const cached = family({ id: '1', title: 'second title' })
    expect(cached).toBe(first)

    family.remove({ id: '1' })
    const recreated = family({ id: '1', title: 'new record' })
    expect(recreated).not.toBe(first)

    const store = createStore()
    expect(store.get(recreated)).toEqual({ id: '1', title: 'new record' })
  })

  it('honours setShouldRemove eviction', () => {
    const family = atomFamily((id: string) => atom(id))
    const a = family('old')
    const b = family('new')
    family.setShouldRemove((createdAt, key) => key === 'old')
    expect(family.has('old')).toBe(false)
    expect(family.has('new')).toBe(true)
    expect(family('old')).not.toBe(a)
    family.setShouldRemove(null)
    expect(family.setShouldRemove).toEqual(expect.any(Function))
    expect(b).toBe(family('new'))
  })
})

describe('atomFamily lifecycle — key identity and stale callbacks', () => {
  it('reusing a removed key creates a new identity and old writes cannot reach it', () => {
    const store = createStore()
    const family = atomFamily(
      (id: string) => atom({ id, value: `seed-${id}` }),
      {
        store,
      },
    )

    const oldAtom = family('row-1')
    store.set(oldAtom, { id: 'row-1', value: 'MUTATED-BEFORE-DELETE' })
    expect(store.get(oldAtom).value).toBe('MUTATED-BEFORE-DELETE')

    const result = family.dispose('row-1')
    expect(result.removed).toBe(true)
    expect(result.generation).toBe(1)

    const newAtom = family('row-1')
    expect(newAtom).not.toBe(oldAtom)
    expect(family.generation('row-1')).toBe(2)
    // The fresh identity starts from the initializer, not the old record.
    expect(store.get(newAtom)).toEqual({ id: 'row-1', value: 'seed-row-1' })

    // A stale callback holding the old atom writes the detached instance only.
    store.set(oldAtom, { id: 'row-1', value: 'STALE-CALLBACK-WRITE' })
    expect(store.get(newAtom)).toEqual({ id: 'row-1', value: 'seed-row-1' })
    expect(store.get(oldAtom).value).toBe('STALE-CALLBACK-WRITE')
  })

  it('releases the family atom object after remove (no strong cache retention)', async () => {
    const family = atomFamily((id: string) => atom({ id }))
    let rowAtom: Atom<{ id: string }> | undefined = family('leak')
    const detector = new LeakDetector(rowAtom)
    family.remove('leak')
    rowAtom = undefined
    await Promise.resolve()
    expect(await detector.isLeaking()).toBe(false)
  })

  it('purges store atom state on remove for the classic signature (store auto-tracked)', () => {
    const store = createStore()
    const family = atomFamily((id: string) => atom({ id }))
    const row = family('store-cleanup')
    expect(store.get(row)).toEqual({ id: 'store-cleanup' })

    const atomStateMap = getBuildingBlocks(store)[KEY_atomStateMap]
    expect(atomStateMap.get(row)).toBeDefined()

    family.remove('store-cleanup')

    // The retired generation's store state/cache record is released.
    expect(atomStateMap.get(row)).toBeUndefined()
    expect(family.has('store-cleanup')).toBe(false)

    // Reuse creates an independent state record.
    const reused = family('store-cleanup')
    expect(reused).not.toBe(row)
    expect(store.get(reused)).toEqual({ id: 'store-cleanup' })
    expect(atomStateMap.get(reused)).toBeDefined()
  })
})

describe('atomFamily lifecycle — list ownership', () => {
  it('disposes entries when keys leave a bound list atom and re-binds on reuse', () => {
    const store = createStore()
    const listAtom = atom<string[]>(['1', '2'])
    const events: FamilyEvent<string, Atom<{ id: string }>>[] = []
    const family = atomFamily(
      (id: string) => atom({ id, label: `item-${id}` }),
      {
        store,
        listAtom,
      },
    )
    family.subscribe((event) => events.push(event))

    const row1 = family('1')
    const row2 = family('2')
    expect(family.has('1')).toBe(true)
    expect(family.has('2')).toBe(true)

    // Delete the row from the owning list: reconciliation disposes the key.
    store.set(listAtom, ['2'])
    expect(family.has('1')).toBe(false)
    expect(
      events.some(
        (e) => e.type === 'remove' && e.key === '1' && e.reason === 'ownership',
      ),
    ).toBe(true)

    // Rapid reuse of the same id creates a fresh generation/identity.
    const reused = family('1')
    expect(reused).not.toBe(row1)
    expect(family.generation('1')).toBe(2)
    expect(store.get(reused)).toEqual({ id: '1', label: 'item-1' })

    // The still-present key is untouched.
    expect(family.has('2')).toBe(true)
    expect(family('2')).toBe(row2)
    expect(store.get(row2)).toEqual({ id: '2', label: 'item-2' })

    family.destroy()
    expect(family.has('2')).toBe(false)
  })

  it('maps list items to keys through keyOf and cleans store effects on dispose', async () => {
    const store = createStore()
    type Todo = { id: string; title: string }
    const todosAtom = atom<Todo[]>([
      { id: 't1', title: 'first' },
      { id: 't2', title: 'second' },
    ])
    const cleanups: string[] = []
    const abortedSignals: string[] = []

    const family = atomFamily(
      (id: string) => {
        const row = atom(
          async (_get, { signal }) => {
            signal.addEventListener('abort', () => {
              abortedSignals.push(id)
            })
            await sleep(100)
            return `loaded-${id}`
          },
          () => {},
        )
        row.onMount = () => () => {
          cleanups.push(id)
        }
        return row
      },
      { store, listAtom: todosAtom, keyOf: (todo) => (todo as Todo).id },
    )

    const row1 = family('t1')
    // Mount the row so its onMount effect and async read are live.
    const unsubscribe = store.sub(row1, () => {})
    store.get(row1)
    await Promise.resolve()

    // Remove the item from the list: ownership disposal aborts the pending
    // read signal even though the row still has a subscriber at this instant.
    store.set(todosAtom, [{ id: 't2', title: 'second' }])
    expect(abortedSignals).toContain('t1')
    expect(family.has('t1')).toBe(false)

    // Releasing the subscription runs the atom's onUnmount cleanup.
    unsubscribe()
    await Promise.resolve()
    expect(cleanups).toContain('t1')

    // Old pending request is allowed to settle but cannot populate the new key.
    await sleep(120)
    const fresh = family('t1')
    expect(fresh).not.toBe(row1)
    expect(store.get(fresh)).toBeInstanceOf(Promise)
    family.destroy()
    // Let the replacement generation's pending read settle as well.
    await sleep(120)
  })

  it('unbinds list ownership and reports a structured dispose result', () => {
    const store = createStore()
    const listAtom = atom<string[]>(['a'])
    const family = atomFamily((id: string) => atom(id), { store })
    const row1 = family('a')
    const unbind = family.bindList(listAtom)
    expect(family.has('a')).toBe(true)

    store.set(listAtom, [])
    expect(family.has('a')).toBe(false)
    unbind()

    // Rebinding reconciles against the current list without resurrecting cache.
    store.set(listAtom, ['a'])
    const row2 = family('a')
    expect(row2).not.toBe(row1)
    const unbind2 = family.bindList(listAtom)
    expect(family.has('a')).toBe(true)
    unbind2()

    const result = family.dispose('a')
    expect(result).toEqual({
      removed: true,
      key: 'a',
      generation: 2,
      atom: row2,
      cancelledOperations: 0,
      storeCleaned: true,
      reason: 'dispose',
    })
    expect(family.dispose('missing')).toMatchObject({
      removed: false,
      reason: 'dispose',
    })
    family.destroy()
  })
})

describe('atomFamily lifecycle — submit outcomes and dedupe', () => {
  it('returns success for the owning run and a distinguishable duplicate that joins the original', async () => {
    const family = atomFamily((id: string) => atom(id))
    let runs = 0
    const work = vi.fn(async (signal: AbortSignal) => {
      runs += 1
      expect(signal).toBeInstanceOf(AbortSignal)
      await sleep(30)
      return `done-${runs}`
    })

    const firstPromise = family.submit('k', work)
    const duplicatePromise = family.submit('k', work)
    const duplicate = await duplicatePromise

    expect(duplicate.status).toBe('duplicate')
    expect(duplicate.ok).toBe(false)
    const dup = duplicate as Extract<typeof duplicate, { status: 'duplicate' }>
    expect(dup.activeOperationId).toBeGreaterThan(0)

    const joined = await dup.join()
    expect(joined).toMatchObject({ status: 'success', value: 'done-1' })
    const first = await firstPromise
    expect(first.status).toBe('success')
    expect(work).toHaveBeenCalledTimes(1)

    // After the run settles, a repeated trigger executes again (recoverable).
    const again = await family.submit('k', work)
    expect(again.status).toBe('success')
    expect(work).toHaveBeenCalledTimes(2)
  })

  it('cancels an in-flight run and allows an immediate retry', async () => {
    const family = atomFamily((id: string) => atom(id))
    let aborted = false
    const pending = family.submit(
      'cancel-me',
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve('late')
          })
        }),
    )

    expect(family.cancel('cancel-me', { why: 'test' })).toBe(true)
    expect(family.getOperation('cancel-me')?.settled).toBe(true)
    expect(family.cancel('cancel-me')).toBe(false)

    const outcome = await pending
    expect(outcome.status).toBe('cancelled')
    expect(outcome.ok).toBe(false)
    expect(aborted).toBe(true)

    const retry = await family.submit('cancel-me', async () => 'recovered')
    expect(retry).toMatchObject({ status: 'success', value: 'recovered' })
  })

  it('reports errors as a distinct outcome and recovers on retry', async () => {
    const family = atomFamily((id: string) => atom(id))
    const failed = await family.submit('err', async () => {
      throw new Error('boom')
    })
    expect(failed).toMatchObject({ status: 'error', ok: false })
    const failedError = (failed as { error: unknown }).error
    expect(failedError).toBeInstanceOf(Error)
    expect((failedError as Error).message).toBe('boom')
    const recovered = await family.submit('err', async () => 'ok')
    expect(recovered.status).toBe('success')
  })

  it('honours an external abort signal', async () => {
    const family = atomFamily((id: string) => atom(id))
    const controller = new AbortController()
    const pending = family.submit('ext', () => new Promise<void>(() => {}), {
      signal: controller.signal,
    })
    controller.abort()
    const outcome = await pending
    expect(outcome.status).toBe('cancelled')
  })

  it('disposal cancels the generation run and stale results cannot report into the reused key', async () => {
    const store = createStore()
    const family = atomFamily((id: string) => atom(id), { store })
    const oldRun = family.submit('g', async () => {
      await sleep(20)
      return 'old-generation'
    })
    family.dispose('g')
    const oldOutcome = await oldRun
    expect(oldOutcome.status).toBe('cancelled')

    const newRun = await family.submit('g', async () => 'new-generation')
    expect(newRun).toMatchObject({
      status: 'success',
      value: 'new-generation',
    })
    expect(family.generation('g')).toBe(2)
  })
})

describe('atomFamily lifecycle — coexistence with splitAtom, reset and manual families', () => {
  it('works alongside splitAtom and atomWithReset in one list flow', () => {
    const store = createStore()
    const listAtom = atom<Array<{ id: string; name: string }>>([
      { id: '1', name: 'a' },
      { id: '2', name: 'b' },
    ])
    const split = splitAtom(listAtom, (item) => item.id)
    const resetAtom = atomWithReset(0)
    const family = atomFamily((id: string) => atom({ id, name: `row-${id}` }), {
      store,
    })

    const rows = store.get(split)
    expect(rows).toHaveLength(2)
    // splitAtom remove action removes by atom identity.
    store.set(split, { type: 'remove', atom: rows[0]! })
    expect(store.get(listAtom).map((item) => item.id)).toEqual(['2'])

    // reset still works through RESET.
    store.set(resetAtom, 5)
    expect(store.get(resetAtom)).toBe(5)
    store.set(resetAtom, RESET)
    expect(store.get(resetAtom)).toBe(0)

    // The lifecycle family and a hand-rolled Map family keep working.
    const manual = new Map<string, Atom<number>>()
    const manualFamily = (id: string): Atom<number> => {
      let a = manual.get(id)
      if (!a) {
        a = atom(Number(id))
        manual.set(id, a)
      }
      return a
    }
    expect(store.get(manualFamily('7'))).toBe(7)
    const f1 = family('1')
    expect(store.get(f1)).toEqual({ id: '1', name: 'row-1' })
    family.remove('1')
    expect(family.has('1')).toBe(false)
  })

  it('does not change behavior of a plain manual Map family pattern', () => {
    const store = createStore()
    const cache = new Map<number, Atom<number>>()
    const manualFamily = (id: number): Atom<number> => {
      const cached = cache.get(id)
      if (cached) {
        return cached
      }
      const created = atom(id * 2)
      cache.set(id, created)
      return created
    }
    expect(manualFamily(3)).toBe(manualFamily(3))
    expect(store.get(manualFamily(3))).toBe(6)
    const first = manualFamily(3)
    cache.delete(3)
    const second = manualFamily(3)
    expect(second).not.toBe(first)
    expect(store.get(second)).toBe(6)
  })
})
