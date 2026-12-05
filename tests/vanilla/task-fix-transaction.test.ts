import { describe, expect, it, vi } from 'vitest'
import {
  atom,
  createStore,
  createTransactionRecovery,
  transaction,
} from 'jotai/vanilla'
import {
  INTERNAL_KEY_flushCallbacks as KEY_flushCallbacks,
  INTERNAL_buildStoreRev4 as buildStore,
} from 'jotai/vanilla/internals'

describe('transaction', () => {
  it('commits a multi-atom batch together and notifies once per changed atom', () => {
    const a = atom(0)
    const b = atom(0)
    const store = createStore()
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    store.sub(a, listenerA)
    store.sub(b, listenerB)

    const result = transaction(store, () => {
      store.set(a, 1)
      store.set(b, 2)
      return 'done'
    })

    expect(result).toBe('done')
    expect(store.get(a)).toBe(1)
    expect(store.get(b)).toBe(2)
    expect(listenerA).toHaveBeenCalledTimes(1)
    expect(listenerB).toHaveBeenCalledTimes(1)
  })

  it('rolls back every atom when the batch throws and preserves the original error class', () => {
    const a = atom(0)
    const b = atom('x')
    const c = atom(true)
    const store = createStore()
    store.set(a, 10)
    store.set(b, 'y')
    store.set(c, false)

    const OriginalError = class BatchError extends Error {
      constructor() {
        super('batch failed')
        this.name = 'BatchError'
      }
    }
    const original = new OriginalError()

    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const listenerC = vi.fn()
    store.sub(a, listenerA)
    store.sub(b, listenerB)
    store.sub(c, listenerC)
    listenerA.mockClear()
    listenerB.mockClear()
    listenerC.mockClear()

    expect(() =>
      transaction(store, () => {
        store.set(a, 1)
        store.set(b, 'z')
        store.set(c, true)
        throw original
      }),
    ).toThrow(original)

    expect(store.get(a)).toBe(10)
    expect(store.get(b)).toBe('y')
    expect(store.get(c)).toBe(false)
    // Rollback flushed restored values; listeners were invoked for the touched
    // atoms but observers re-read the confirmed values.
    expect(listenerA).toHaveBeenCalled()
    expect(listenerB).toHaveBeenCalled()
    expect(listenerC).toHaveBeenCalled()
  })

  it('keeps the original error when recovery flush itself fails', () => {
    const a = atom(0)
    const store = buildStore({
      [KEY_flushCallbacks]: () => {
        throw new Error('recovery flush exploded')
      },
    })
    const original = new TypeError('write boom')

    expect(() =>
      store.set(
        atom(null, (_get, set) => {
          set(a, 42)
          throw original
        }),
      ),
    ).toThrow(original)

    // State was restored even though the recovery flush threw.
    expect(store.get(a)).toBe(0)
  })

  it('rolls back derived dependents so subscribers re-read the confirmed value', () => {
    const base = atom(0)
    const doubled = atom((get) => get(base) * 2)
    const store = createStore()
    const seen: number[] = []
    const unsubscribe = store.sub(doubled, () => {
      seen.push(store.get(doubled))
    })
    // Mount and warm the derived graph.
    expect(store.get(doubled)).toBe(0)
    seen.length = 0

    const failure = new Error('derived rollback boom')
    expect(() =>
      transaction(store, () => {
        store.set(base, 21)
        // Reading the dependent inside the failed batch recomputes it to the
        // transient value (21 * 2 = 42).
        expect(store.get(doubled)).toBe(42)
        throw failure
      }),
    ).toThrow(failure)

    expect(store.get(base)).toBe(0)
    expect(store.get(doubled)).toBe(0)
    // The rollback flush notifies the dependent; its re-read is the restored
    // confirmed value, never the transient 42.
    expect(seen).toEqual([0])
    unsubscribe()
  })

  it('treats duplicate identical batches as idempotent', () => {
    const a = atom(0)
    const store = createStore()
    const listener = vi.fn()
    store.sub(a, listener)

    const apply = (n: number) =>
      transaction(store, () => {
        store.set(a, n)
      })

    apply(5)
    expect(store.get(a)).toBe(5)
    expect(listener).toHaveBeenCalledTimes(1)

    // Duplicate update with the same value must not notify again.
    apply(5)
    apply(5)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.get(a)).toBe(5)
  })

  it('supports nested store.set calls joining one transaction', () => {
    const a = atom(0)
    const b = atom(0)
    const store = createStore()

    expect(() =>
      transaction(store, () => {
        store.set(a, 1)
        store.set(
          atom(null, (_get, set) => {
            set(b, 2)
          }),
        )
        throw new Error('outer fail')
      }),
    ).toThrow('outer fail')

    expect(store.get(a)).toBe(0)
    expect(store.get(b)).toBe(0)
  })
})

describe('createTransactionRecovery', () => {
  it('commits named actions atomically and resumes from the confirmed state', () => {
    const a = atom(0)
    const b = atom(0)
    const store = createStore()
    const applyA = vi.fn(() => store.set(a, 1))
    const applyB = vi.fn(() => store.set(b, 2))

    const recovery = createTransactionRecovery(store, [
      { id: 'a', apply: applyA },
      { id: 'b', apply: applyB },
    ])

    recovery.commit()
    expect(store.get(a)).toBe(1)
    expect(store.get(b)).toBe(2)
    expect([...recovery.confirmedIds]).toEqual(['a', 'b'])

    // Duplicate recovery must not re-commit successful actions.
    recovery.recover()
    recovery.recover()
    expect(applyA).toHaveBeenCalledTimes(1)
    expect(applyB).toHaveBeenCalledTimes(1)
  })

  it('rolls back a failed batch and recovery re-runs only after the confirmed point', () => {
    const a = atom(0)
    const b = atom(0)
    const store = createStore()
    const failure = new Error('action b failed')
    const applyA = vi.fn(() => store.set(a, 1))
    const applyB = vi.fn((): void => {
      store.set(b, 2)
      throw failure
    })

    const recovery = createTransactionRecovery(store, [
      { id: 'a', apply: applyA },
      { id: 'b', apply: applyB },
    ])

    expect(() => recovery.commit()).toThrow(failure)
    // Atomic rollback: neither atom keeps the partial update.
    expect(store.get(a)).toBe(0)
    expect(store.get(b)).toBe(0)
    expect(recovery.confirmedIds.size).toBe(0)
    expect(recovery.error).toBe(failure)

    // Fix action b and recover: both pending actions run from the last
    // confirmed state (initial 0).
    applyB.mockImplementation((): void => {
      store.set(b, 2)
    })
    recovery.recover()
    expect(store.get(a)).toBe(1)
    expect(store.get(b)).toBe(2)
    expect([...recovery.confirmedIds]).toEqual(['a', 'b'])

    // Further duplicate recovery is a no-op.
    recovery.recover()
    expect(applyA).toHaveBeenCalledTimes(2) // once failed attempt + once recovery
    expect(applyB).toHaveBeenCalledTimes(2)
  })

  it('repeated failed recovery keeps rolling back and preserves the original error', () => {
    const a = atom(0)
    const store = createStore()
    const failure = new Error('persistent failure')
    const applyA = vi.fn(() => {
      store.set(a, 1)
      throw failure
    })

    const recovery = createTransactionRecovery(store, [
      { id: 'a', apply: applyA },
    ])

    expect(() => recovery.commit()).toThrow(failure)
    expect(store.get(a)).toBe(0)
    expect(recovery.confirmedIds.size).toBe(0)

    // Repeated recovery hits the same failure; no confirmed action is recorded
    // and the store never keeps the partial update.
    expect(() => recovery.recover()).toThrow(failure)
    expect(() => recovery.recover()).toThrow(failure)
    expect(store.get(a)).toBe(0)
    expect(recovery.confirmedIds.size).toBe(0)
    expect(applyA).toHaveBeenCalledTimes(3)
  })
})
