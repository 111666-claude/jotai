import LeakDetectorModule from 'jest-leak-detector'
import { describe, expect, it } from 'vitest'
import {
  createContinuablePromise,
  createReadSession,
} from 'jotai/react/continuablePromise'
import { atom, createStore } from 'jotai/vanilla'
import {
  INTERNAL_KEY_abortHandlersMap as KEY_abortHandlersMap,
  INTERNAL_getBuildingBlocksRev4 as getBuildingBlocks,
} from 'jotai/vanilla/internals'

const LeakDetector = (
  'default' in LeakDetectorModule
    ? LeakDetectorModule.default
    : LeakDetectorModule
) as typeof import('jest-leak-detector').default

const deferred = <T>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createContinuablePromise: generation discipline', () => {
  it('fulfills the current read (success terminal state)', async () => {
    const store = createStore()
    const d = deferred<number>()
    const a = atom(d.promise)
    const session = createReadSession()
    const c = createContinuablePromise(
      store,
      d.promise,
      () => store.get(a),
      session,
    )
    d.resolve(42)
    await expect(c).resolves.toBe(42)
    expect(session.n).toBe(1)
  })

  it('rejects the current read (failure terminal state)', async () => {
    const store = createStore()
    const d = deferred<number>()
    const a = atom<Promise<number>>(d.promise)
    const session = createReadSession()
    const c = createContinuablePromise(
      store,
      d.promise,
      () => store.get(a),
      session,
    )
    const error = new Error('boom')
    d.reject(error)
    await expect(c).rejects.toBe(error)
  })

  it('ignores a late rejection when a newer read replaced it (cancellation)', async () => {
    const store = createStore()
    const d0 = deferred<number>()
    const d1 = deferred<number>()
    const a = atom<Promise<number>>(d0.promise)
    const session = createReadSession()

    // first generation
    const c0 = createContinuablePromise(
      store,
      d0.promise,
      () => store.get(a),
      session,
    )
    expect(session.n).toBe(1)

    // store replaces the raw promise, aborting gen 0, then starts gen 1
    store.set(a, d1.promise)
    const c1 = createContinuablePromise(
      store,
      d1.promise,
      () => store.get(a),
      session,
    )
    expect(session.n).toBe(2)
    expect(c1).not.toBe(c0)

    // gen 0 rejects late: it must not affect gen 1
    d0.reject(new Error('late gen0 error'))
    await Promise.resolve()
    d1.resolve(7)
    await expect(c1).resolves.toBe(7)
  })

  it('a rejection that wins the race before abort still does not poison newer reads', async () => {
    const store = createStore()
    const d0 = deferred<number>()
    const d1 = deferred<number>()
    const a = atom<Promise<number>>(d0.promise)
    const session = createReadSession()

    const c0 = createContinuablePromise(
      store,
      d0.promise,
      () => store.get(a),
      session,
    )
    // gen 0 rejects BEFORE the abort of its promise
    d0.reject(new Error('gen0 rejected first'))
    await Promise.resolve()

    store.set(a, d1.promise)
    const c1 = createContinuablePromise(
      store,
      d1.promise,
      () => store.get(a),
      session,
    )
    d1.resolve(1)
    await expect(c1).resolves.toBe(1)
    // c0 keeps its own terminal error (stable external behavior)
    await expect(c0).rejects.toThrow('gen0 rejected first')
  })

  it('returns the same continuable for repeated reads of the same raw promise', () => {
    const store = createStore()
    const d = deferred<number>()
    const a = atom(d.promise)
    const session = createReadSession()
    const first = createContinuablePromise(
      store,
      d.promise,
      () => store.get(a),
      session,
    )
    const second = createContinuablePromise(
      store,
      d.promise,
      () => store.get(a),
      session,
    )
    expect(second).toBe(first)
    expect(session.n).toBe(1)
  })

  it('continues through an abort onto the replacement promise within one generation', async () => {
    const store = createStore()
    const d0 = deferred<number>()
    const d1 = deferred<number>()
    const a = atom<Promise<number> | number>(d0.promise)
    const session = createReadSession()

    // prime the atom state so the store holds d0 as its current promise
    expect(store.get(a)).toBe(d0.promise)
    const c = createContinuablePromise(
      store,
      d0.promise,
      () => store.get(a),
      session,
    )
    const generationAtStart = session.n

    // replacing a promise-valued atom aborts d0 and continues onto d1
    store.set(a, d1.promise)
    await Promise.resolve()
    d1.resolve(99)
    await expect(c).resolves.toBe(99)
    // continuation must not create a new generation
    expect(session.n).toBe(generationAtStart)
  })

  it('does not accumulate abort handlers across repeated superseding reads', () => {
    const store = createStore()
    const blocks = getBuildingBlocks(store)
    const abortMap = blocks[KEY_abortHandlersMap] as WeakMap<
      PromiseLike<unknown>,
      Set<() => void>
    >
    const a = atom<Promise<number>>(Promise.resolve(1))
    const session = createReadSession()

    const promises: PromiseLike<number>[] = []
    for (let i = 0; i < 5; i++) {
      const d = deferred<number>()
      promises.push(d.promise)
      store.set(a, d.promise)
      createContinuablePromise(store, d.promise, () => store.get(a), session)
    }
    // every superseded raw promise must have had its handler removed
    for (const p of promises.slice(0, -1)) {
      expect(abortMap.has(p)).toBe(false)
    }
    // only the latest promise retains a handler
    expect(abortMap.has(promises[promises.length - 1]!)).toBe(true)
  })

  it('unregisters its abort handler once the read settles', async () => {
    const store = createStore()
    const blocks = getBuildingBlocks(store)
    const abortMap = blocks[KEY_abortHandlersMap] as WeakMap<
      PromiseLike<unknown>,
      Set<() => void>
    >
    const d = deferred<number>()
    const a = atom(d.promise)
    const session = createReadSession()
    createContinuablePromise(store, d.promise, () => store.get(a), session)
    expect(abortMap.has(d.promise)).toBe(true)
    d.resolve(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(abortMap.has(d.promise)).toBe(false)
  })

  it('a synchronous value after abort settles the continuable', async () => {
    const store = createStore()
    const d0 = deferred<number>()
    const a = atom<Promise<number> | number>(d0.promise)
    expect(store.get(a)).toBe(d0.promise)
    const session = createReadSession()
    const c = createContinuablePromise(
      store,
      d0.promise,
      () => store.get(a),
      session,
    )
    store.set(a, 5)
    await Promise.resolve()
    await expect(c).resolves.toBe(5)
  })

  it('propagates a synchronous throw from getValue on abort', async () => {
    const store = createStore()
    const d0 = deferred<number>()
    const d1 = deferred<number>()
    const a = atom<Promise<number>>(d0.promise)
    expect(store.get(a)).toBe(d0.promise)
    const session = createReadSession()

    const error = new Error('sync read failed')
    let throwOnRead = false
    const c = createContinuablePromise(
      store,
      d0.promise,
      () => {
        if (throwOnRead) {
          throw error
        }
        return store.get(a)
      },
      session,
    )

    // first replacement continues normally onto d1
    store.set(a, d1.promise)
    await Promise.resolve()

    // the next abort makes getValue throw synchronously
    throwOnRead = true
    const d2 = deferred<number>()
    store.set(a, d2.promise)
    await expect(c).rejects.toBe(error)
  })

  it('keeps separate generations independent across two sessions', async () => {
    const store = createStore()
    const d = deferred<number>()
    const a = atom(d.promise)
    const s1 = createReadSession()
    const s2 = createReadSession()
    const c1 = createContinuablePromise(
      store,
      d.promise,
      () => store.get(a),
      s1,
    )
    const c2 = createContinuablePromise(
      store,
      d.promise,
      () => store.get(a),
      s2,
    )
    d.resolve(123)
    await Promise.all([
      expect(c1).resolves.toBe(123),
      expect(c2).resolves.toBe(123),
    ])
  })
})

describe('createContinuablePromise: garbage collection', () => {
  it('collects a superseded chain and its raw promise once nothing references them', async () => {
    const store = createStore()
    const a = atom<Promise<number> | undefined>(undefined)
    const session = createReadSession()

    let oldPromise: Promise<number> | undefined = deferred<number>().promise
    store.get(a) // prime atom state
    store.set(a, oldPromise)
    createContinuablePromise(
      store,
      oldPromise,
      () => store.get(a) as Promise<number>,
      session,
    )

    // supersede the old read; its chain is disposed and de-keyed
    const next = deferred<number>()
    store.set(a, next.promise)
    createContinuablePromise(
      store,
      next.promise,
      () => store.get(a) as Promise<number>,
      session,
    )

    const detector = new LeakDetector(oldPromise)
    oldPromise = undefined
    await Promise.resolve()
    expect(await detector.isLeaking()).toBe(false)
  })
})
