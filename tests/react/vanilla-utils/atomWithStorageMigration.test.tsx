// FIXME
/* eslint-disable @typescript-eslint/no-explicit-any */

import { StrictMode, Suspense } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAtom } from 'jotai/react'
import { useAtomStorageStatus } from 'jotai/react/utils'
import { createStore } from 'jotai/vanilla'
import {
  RESET,
  STORAGE_ENVELOPE_BRAND,
  atomWithStorage,
  createJSONStorage,
} from 'jotai/vanilla/utils'
import type {
  AtomWithStorageResult,
  SyncStorage,
  SyncStringStorage,
} from 'jotai/vanilla/utils'
import { sleep } from '../../test-utils.js'

const BRAND = STORAGE_ENVELOPE_BRAND

function envelope(d: unknown, v = 1, g = 1, id = 'tab-a') {
  return { [BRAND]: true, v, g, id, d }
}

const isNumber = (v: unknown): v is number => typeof v === 'number'

function Counter({
  atom,
  testId = 'count',
}: {
  atom: AtomWithStorageResult<number>
  testId?: string
}) {
  const [count, setCount] = useAtom(atom)
  return (
    <>
      <div data-testid={testId}>count: {count}</div>
      <button onClick={() => setCount((c) => c + 1)}>increment</button>
      <button onClick={() => setCount(RESET)}>reset</button>
    </>
  )
}

function AsyncCounter({
  atom,
  testId = 'async-count',
}: {
  atom: any
  testId?: string
}) {
  const [count, setCount] = useAtom(atom)
  return (
    <>
      <div data-testid={testId}>count: {String(count)}</div>
      <button onClick={() => setCount((c: number) => c + 1)}>async-inc</button>
    </>
  )
}

/** In-memory value storage that fans raw values out to subscribers. */
function createTabStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial }
  const listeners = new Set<(key: string, value: unknown) => void>()
  const storage: SyncStorage<number> & {
    listeners: Set<(key: string, value: unknown) => void>
    emit: (key: string, value: unknown) => void
  } = {
    listeners,
    getItem: (key, initialValue) =>
      (key in data ? data[key] : initialValue) as number,
    setItem: (key, value) => {
      data[key] = value
    },
    removeItem: (key) => {
      delete data[key]
    },
    subscribe: (key, callback) => {
      const listener = (k: string, value: unknown) => {
        if (k === key) callback(value as number)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit: (key, value) => {
      listeners.forEach((listener) => listener(key, value))
    },
  }
  return { storage, data, listeners, emit: storage.emit }
}

function createStringStorage(initial: Record<string, string> = {}) {
  const data: Record<string, string> = { ...initial }
  const stringStorage: SyncStringStorage = {
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value
    },
    removeItem: (key) => {
      delete data[key]
    },
  }
  return { stringStorage, data }
}

describe('atomWithStorage versioned migration', () => {
  afterEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    vi.useRealTimers()
  })

  it('parses the version, migrates the complete legacy value and hydrates once', () => {
    const migrate = vi.fn((value: unknown) => (value as number) + 1)
    const onStatusChange = vi.fn()
    const { storage, data } = createTabStorage({ 'mig-legacy': 10 })
    const atom = atomWithStorage<number>('mig-legacy', 1, storage, {
      version: 1,
      migrate,
      onStatusChange,
    })

    render(<Counter atom={atom} />)

    expect(screen.getByTestId('count')).toHaveTextContent('count: 11')
    expect(migrate).toHaveBeenCalledTimes(1)
    expect(migrate).toHaveBeenCalledWith(10, 0)
    const committed = data['mig-legacy'] as ReturnType<typeof envelope>
    expect(committed[BRAND]).toBe(true)
    expect(committed.v).toBe(1)
    expect(committed.d).toBe(11)
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'ready', version: 1, value: 11 }),
    )
    expect(atom.storageMigration?.getHealth().phase).toBe('ready')
  })

  it('keeps the default on invalid JSON and exposes runtime recovery', async () => {
    const { stringStorage, data } = createStringStorage({
      'headline-bad': '{broken json',
    })
    const onDegrade = vi.fn()
    const jsonStorage = createJSONStorage<number>(() => stringStorage)
    const atom = atomWithStorage<number>('headline-bad', 42, jsonStorage, {
      version: 1,
      validate: isNumber,
      onDegrade,
    })

    render(<Counter atom={atom} />)

    expect(screen.getByTestId('count')).toHaveTextContent('count: 42')
    expect(onDegrade).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'invalid-json',
        key: 'headline-bad',
        fallbackValue: 42,
      }),
    )
    expect(atom.storageMigration?.getHealth().phase).toBe('degraded')

    await act(async () => {
      await atom.storageMigration?.recover()
    })
    expect(data['headline-bad']).toBeUndefined()
    expect(atom.storageMigration?.getHealth().phase).toBe('ready')
  })

  it('enters explicit degradation for an unknown future version and never rewrites it', () => {
    const rawFuture = JSON.stringify(envelope(1, 99, 1, 'future-tab'))
    const { stringStorage, data } = createStringStorage({
      'future-ver': rawFuture,
    })
    const onDegrade = vi.fn()
    const atom = atomWithStorage<number>(
      'future-ver',
      0,
      createJSONStorage<number>(() => stringStorage),
      {
        version: 2,
        onDegrade,
      },
    )

    render(<Counter atom={atom} />)

    expect(screen.getByTestId('count')).toHaveTextContent('count: 0')
    expect(onDegrade).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'unknown-version',
        detectedVersion: 99,
      }),
    )
    expect(data['future-ver']).toBe(rawFuture)
  })

  it('degrades when the migrated complete value fails validation', () => {
    const { stringStorage } = createStringStorage({
      'bad-value': JSON.stringify('not-a-number'),
    })
    const onDegrade = vi.fn()
    const atom = atomWithStorage<number>(
      'bad-value',
      0,
      createJSONStorage<number>(() => stringStorage),
      {
        version: 1,
        validate: isNumber,
        onDegrade,
      },
    )

    render(<Counter atom={atom} />)

    expect(screen.getByTestId('count')).toHaveTextContent('count: 0')
    expect(onDegrade).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'validation-failed' }),
    )
  })

  it('degrades when a migration throws and preserves the default', () => {
    const { storage } = createTabStorage({
      'boom-key': { shape: 'old' } as unknown as number,
    })
    const onDegrade = vi.fn()
    const atom = atomWithStorage<number>('boom-key', 7, storage, {
      version: 1,
      migrate: () => {
        throw new Error('migration exploded')
      },
      onDegrade,
    })

    render(<Counter atom={atom} />)

    expect(screen.getByTestId('count')).toHaveTextContent('count: 7')
    expect(onDegrade).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'migration-failed' }),
    )
    expect(onDegrade.mock.calls[0]?.[0].cause).toBeInstanceOf(Error)
  })

  it('useAtomStorageStatus renders the degradable state and recovers at runtime', async () => {
    const { stringStorage, data } = createStringStorage({
      'status-bad': '{broken',
    })
    const atom = atomWithStorage<number>(
      'status-bad',
      5,
      createJSONStorage<number>(() => stringStorage),
      { version: 1 },
    )

    function StatusBanner() {
      const status = useAtomStorageStatus(atom)
      const [value] = useAtom(atom)
      if (status?.phase === 'degraded' && status.degrade) {
        return (
          <div>
            <div data-testid="banner">degraded: {status.degrade.reason}</div>
            <button
              onClick={() => {
                void status.degrade?.recover()
              }}
            >
              recover
            </button>
          </div>
        )
      }
      return <div data-testid="banner">ready: {String(value)}</div>
    }

    render(<StatusBanner />)
    expect(screen.getByTestId('banner')).toHaveTextContent(
      'degraded: invalid-json',
    )

    await act(async () => {
      fireEvent.click(screen.getByText('recover'))
    })
    expect(data['status-bad']).toBeUndefined()
    expect(screen.getByTestId('banner')).toHaveTextContent('ready: 5')
  })
})

describe('cross-tab last-confirmed generation merge', () => {
  afterEach(() => {
    window.localStorage.clear()
    vi.useRealTimers()
  })

  it('applies newer generations, ignores stale events and accepts legacy writes', () => {
    const { storage, data, emit } = createTabStorage({
      'gen-key': envelope(10, 1, 1, 'tab-a'),
    })
    const onDegrade = vi.fn()
    const atom = atomWithStorage<number>('gen-key', 0, storage, {
      version: 1,
      validate: isNumber,
      onDegrade,
    })

    render(<Counter atom={atom} />)
    const count = () => screen.getByTestId('count')

    expect(count()).toHaveTextContent('count: 10')

    act(() => emit('gen-key', envelope(30, 1, 3, 'tab-b')))
    expect(count()).toHaveTextContent('count: 30')

    // Delayed stale event from an older generation must not regress memory.
    act(() => emit('gen-key', envelope(20, 1, 2, 'tab-c')))
    expect(count()).toHaveTextContent('count: 30')

    act(() => emit('gen-key', envelope(40, 1, 4, 'tab-d')))
    expect(count()).toHaveTextContent('count: 40')

    // An old client writing flat (unsigned) data still merges during window.
    act(() => emit('gen-key', 99))
    expect(count()).toHaveTextContent('count: 99')

    act(() => emit('gen-key', envelope(50, 1, 5, 'tab-e')))
    expect(count()).toHaveTextContent('count: 50')

    // Invalid remote payload is reported but does not move the memory value.
    act(() => emit('gen-key', envelope('bad', 1, 6, 'tab-f')))
    expect(count()).toHaveTextContent('count: 50')
    expect(onDegrade).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'validation-failed' }),
    )

    // A later confirmed generation recovers the stream.
    act(() => emit('gen-key', envelope(70, 1, 7, 'tab-g')))
    expect(count()).toHaveTextContent('count: 70')

    // The subscription path never rewrites the seeded hydration payload.
    expect((data['gen-key'] as any).d).toBe(10)
  })

  it('merges real window storage events through createJSONStorage', () => {
    const key = 'window-gen-key'
    window.localStorage.setItem(
      key,
      JSON.stringify(envelope(10, 1, 1, 'tab-a')),
    )
    const storage = createJSONStorage<number>(() => window.localStorage, {
      version: 1,
    })
    const atom = atomWithStorage<number>(key, 0, storage)

    render(<Counter atom={atom} testId="win-count" />)
    const count = () => screen.getByTestId('win-count')
    expect(count()).toHaveTextContent('count: 10')

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key,
          newValue: JSON.stringify(envelope(30, 1, 3, 'tab-b')),
          storageArea: window.localStorage,
        }),
      )
    })
    expect(count()).toHaveTextContent('count: 30')

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key,
          newValue: JSON.stringify(envelope(20, 1, 2, 'tab-c')),
          storageArea: window.localStorage,
        }),
      )
    })
    expect(count()).toHaveTextContent('count: 30')

    // Another tab removed the key -> fall back to the default.
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key,
          newValue: null,
          storageArea: window.localStorage,
        }),
      )
    })
    expect(count()).toHaveTextContent('count: 0')

    window.localStorage.removeItem(key)
  })
})

describe('listener lifecycle and storage compatibility', () => {
  afterEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  it('stops subscribing after unmount (StrictMode safe)', () => {
    const { storage, listeners } = createTabStorage()
    const atom = atomWithStorage<number>('lifecycle-key', 1, storage, {
      version: 1,
    })

    const { unmount } = render(
      <StrictMode>
        <Counter atom={atom} />
      </StrictMode>,
    )
    expect(listeners.size).toBe(1)

    unmount()
    expect(listeners.size).toBe(0)

    // Emitting after unmount is a no-op rather than touching a dead atom.
    expect(() => storage.emit('lifecycle-key', envelope(2, 1, 1))).not.toThrow()
  })

  it('keeps plain sessionStorage, custom storage and SSR-style init compatible', () => {
    // Plain sessionStorage through the legacy path (no migration options).
    const sessionKey = 'session-compat-key'
    const sessionAtom = atomWithStorage<number>(
      sessionKey,
      1,
      createJSONStorage<number>(() => window.sessionStorage),
    )
    const { unmount: unmountSession } = render(
      <Counter atom={sessionAtom} testId="session-count" />,
    )
    expect(screen.getByTestId('session-count')).toHaveTextContent('count: 1')
    fireEvent.click(screen.getAllByText('increment')[0]!)
    expect(screen.getByTestId('session-count')).toHaveTextContent('count: 2')
    expect(window.sessionStorage.getItem(sessionKey)).toBe('2')
    fireEvent.click(screen.getAllByText('reset')[0]!)
    expect(window.sessionStorage.getItem(sessionKey)).toBeNull()
    unmountSession()

    // SSR / unavailable backing storage with getOnInit must not throw and
    // must keep the initial value.
    const ssrStorage = createJSONStorage<number>(() => undefined as any)
    const ssrAtom = atomWithStorage<number>('ssr-compat-key', 7, ssrStorage, {
      getOnInit: true,
    })
    expect(createStore().get(ssrAtom)).toBe(7)

    // A synchronous no-op backing (the SSR shape where storage is absent)
    // stays fully interactive.
    const ssrNoopStorage: SyncStorage<number> = {
      getItem: (_key, initialValue) => initialValue,
      setItem: () => {},
      removeItem: () => {},
    }
    const noopAtom = atomWithStorage<number>('ssr-noop-key', 7, ssrNoopStorage)
    const SsrCounter = () => {
      const [value, setValue] = useAtom(noopAtom)
      return (
        <>
          <div data-testid="ssr-count">count: {value}</div>
          <button onClick={() => setValue((c) => c + 1)}>ssr-inc</button>
        </>
      )
    }
    render(<SsrCounter />)
    expect(screen.getByTestId('ssr-count')).toHaveTextContent('count: 7')
    fireEvent.click(screen.getByText('ssr-inc'))
    expect(screen.getByTestId('ssr-count')).toHaveTextContent('count: 8')
  })

  it('without migration options a custom storage keeps raw values (no envelope)', () => {
    const { storage, data } = createTabStorage()
    const atom = atomWithStorage<number>('raw-key', 1, storage)
    render(<Counter atom={atom} testId="raw-count" />)
    expect(screen.getByTestId('raw-count')).toHaveTextContent('count: 1')
    fireEvent.click(screen.getByText('increment'))
    expect(screen.getByTestId('raw-count')).toHaveTextContent('count: 2')
    expect(data['raw-key']).toBe(2)
  })
})

describe('migration window coexistence and rollback', () => {
  afterEach(() => {
    window.localStorage.clear()
  })

  it('new clients migrate flat data; a rolled-back unversioned client still reads and rewrites it flat', () => {
    const key = 'coexist-key'
    window.localStorage.removeItem(key)
    window.localStorage.setItem(key, JSON.stringify(7))

    // New client: versioned JSON storage with a migration chain.
    const newStorage = createJSONStorage<number>(() => window.localStorage, {
      version: 2,
      migrations: { 0: (value) => value },
    })
    const newAtom = atomWithStorage<number>(key, 0, newStorage)
    const first = render(<Counter atom={newAtom} testId="new-count" />)
    expect(screen.getByTestId('new-count')).toHaveTextContent('count: 7')

    const committed = JSON.parse(window.localStorage.getItem(key)!)
    expect(committed[BRAND]).toBe(true)
    expect(committed.v).toBe(2)
    expect(committed.d).toBe(7)
    first.unmount()

    // Rollback: the same key consumed by the classic unversioned path.
    const oldAtom = atomWithStorage<number>(
      key,
      0,
      createJSONStorage<number>(() => window.localStorage),
    )
    const second = render(<Counter atom={oldAtom} testId="old-count" />)
    expect(screen.getByTestId('old-count')).toHaveTextContent('count: 7')

    fireEvent.click(screen.getByText('increment'))
    expect(screen.getByTestId('old-count')).toHaveTextContent('count: 8')
    // The rolled-back client writes the classic flat payload.
    expect(window.localStorage.getItem(key)).toBe('8')
    second.unmount()

    // A new client again reads the flat write and re-commits the envelope.
    const newStorageAgain = createJSONStorage<number>(
      () => window.localStorage,
      { version: 2, migrations: { 0: (value) => value } },
    )
    const newAtomAgain = atomWithStorage<number>(key, 0, newStorageAgain)
    const third = render(<Counter atom={newAtomAgain} testId="new-again" />)
    expect(screen.getByTestId('new-again')).toHaveTextContent('count: 8')
    const recommitted = JSON.parse(window.localStorage.getItem(key)!)
    expect(recommitted[BRAND]).toBe(true)
    expect(recommitted.d).toBe(8)
    third.unmount()
  })
})

describe('async migration hydration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('suspends until the async read, migration and commit settle', async () => {
    const data: Record<string, string> = { 'async-mig-key': JSON.stringify(5) }
    const asyncStringStorage: SyncStringStorage | any = {
      getItem: async (key: string) => {
        await sleep(100)
        return data[key] ?? null
      },
      setItem: async (key: string, value: string) => {
        await sleep(100)
        data[key] = value
      },
      removeItem: async (key: string) => {
        delete data[key]
      },
    }
    const storage = createJSONStorage<number>(() => asyncStringStorage, {
      version: 1,
      migrate: (value) => (value as number) + 1,
    })
    const atom = atomWithStorage<number>('async-mig-key', 0, storage)

    await act(() =>
      render(
        <StrictMode>
          <Suspense fallback="loading">
            <AsyncCounter atom={atom} />
          </Suspense>
        </StrictMode>,
      ),
    )
    expect(screen.getByText('loading')).toBeInTheDocument()

    // Read (100ms) -> migrate -> commit write (100ms), all chained.
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(screen.getByTestId('async-count')).toHaveTextContent('count: 6')

    const committed = JSON.parse(data['async-mig-key']!)
    expect(committed[BRAND]).toBe(true)
    expect(committed.v).toBe(1)
    expect(committed.d).toBe(6)
  })
})
