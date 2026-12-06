import { describe, expect, it, vi } from 'vitest'
import type { SyncStorage } from '../../../src/vanilla/utils/atomWithStorage.js'
import {
  GenerationGuard,
  StorageMigrationRuntime,
  compareGeneration,
  createEnvelope,
  isStorageEnvelope,
  parseStorageString,
  unwrapStorageEnvelope,
} from '../../../src/vanilla/utils/storageMigration.js'
import { createVersionedStorage } from '../../../src/vanilla/utils/versionedStorageAdapter.js'

const BRAND = '__jotai_atom_storage_envelope__'

function envelope(d: unknown, v = 1, g = 1, id = 'tab-a') {
  return { [BRAND]: true, v, g, id, d }
}

describe('StorageMigrationRuntime pipeline', () => {
  it('parses the version first and migrates a flat legacy value once', () => {
    const statuses: unknown[] = []
    const runtime = new StorageMigrationRuntime<{ name: string; role: string }>(
      'user',
      { name: 'default', role: 'guest' },
      {
        version: 2,
        migrations: {
          0: (value) => ({ ...(value as { name: string }), role: 'user' }),
          1: (value) => ({
            ...(value as { role: string }),
            role: (value as { role: string }).role.toUpperCase(),
          }),
        },
        validate: (value): value is { name: string; role: string } =>
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { name?: unknown }).name === 'string' &&
          typeof (value as { role?: unknown }).role === 'string',
        onStatusChange: (state) => statuses.push(state.phase),
      },
    )

    const result = runtime.evaluate({ name: 'Ada' })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.detectedVersion).toBe(0)
    expect(result.resolvedVersion).toBe(2)
    expect(result.value).toEqual({ name: 'Ada', role: 'USER' })
    expect(result.migrated).toBe(true)
    expect(result.needsCommit).toBe(true)
    expect(statuses).toEqual([]) // evaluate alone does not emit health
  })

  it('accepts a current-version envelope without migration', () => {
    const runtime = new StorageMigrationRuntime<number>('n', 0, {
      version: 2,
      validate: (v): v is number => typeof v === 'number',
    })
    const result = runtime.evaluate(envelope(42, 2, 7))
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.value).toBe(42)
    expect(result.detectedVersion).toBe(2)
    expect(result.needsCommit).toBe(false)
    expect(result.stamp).toEqual({ g: 7, id: 'tab-a' })
  })

  it('degrades explicitly on an unknown future version', () => {
    const onDegrade = vi.fn()
    const runtime = new StorageMigrationRuntime<number>('n', 0, {
      version: 2,
      onDegrade,
    })
    const result = runtime.evaluate(envelope(99, 99, 1))
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected degrade')
    expect(result.reason).toBe('unknown-version')
    expect(result.detectedVersion).toBe(99)

    const info = runtime.markDegraded(
      {
        reason: result.reason,
        detectedVersion: result.detectedVersion,
        targetVersion: 2,
        message: result.message,
      },
      () => {},
    )
    expect(info.reason).toBe('unknown-version')
    expect(info.fallbackValue).toBe(0)
    expect(onDegrade).toHaveBeenCalledWith(info)
    expect(runtime.getHealth().phase).toBe('degraded')
  })

  it('reports migration failures with the original cause', () => {
    const boom = new Error('migrate boom')
    const runtime = new StorageMigrationRuntime<number>('n', 0, {
      version: 1,
      migrate: () => {
        throw boom
      },
    })
    const result = runtime.evaluate({ legacy: true })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected degrade')
    expect(result.reason).toBe('migration-failed')
    expect(result.cause).toBe(boom)
  })

  it('reports validation failure for the complete migrated value', () => {
    const runtime = new StorageMigrationRuntime<number>('n', 0, {
      version: 1,
      migrate: (value) => (value as { n: number }).n,
      validate: (v): v is number => typeof v === 'number' && v > 0,
    })
    const result = runtime.evaluate({ n: -3 })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected degrade')
    expect(result.reason).toBe('validation-failed')
  })

  it('detects invalid JSON strings', () => {
    const parsed = parseStorageString('{oops')
    expect(parsed.ok).toBe(false)
    if (parsed.ok) throw new Error('expected parse failure')
    expect(parsed.error).toBeInstanceOf(SyntaxError)

    const runtime = new StorageMigrationRuntime<number>('n', 0, { version: 1 })
    const result = runtime.evaluate('{oops')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected degrade')
    expect(result.reason).toBe('invalid-json')
  })

  it('treats empty strings and null as absence', () => {
    expect(parseStorageString('')).toEqual({ ok: true, value: undefined })
    expect(parseStorageString(null)).toEqual({ ok: true, value: undefined })
    const runtime = new StorageMigrationRuntime<number>('n', 7, { version: 1 })
    const result = runtime.evaluate(undefined)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.value).toBe(7)
  })

  it('tolerates foreign versioned envelopes ({version, value/state})', () => {
    const runtime = new StorageMigrationRuntime<{ x: number }>(
      'f',
      { x: 0 },
      {
        version: 1,
        validate: (v): v is { x: number } =>
          typeof v === 'object' &&
          v !== null &&
          typeof (v as { x?: unknown }).x === 'number',
      },
    )
    const result = runtime.evaluate({ version: 1, value: { x: 5 } })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.value).toEqual({ x: 5 })
    expect(result.stamp?.g).toBe(0)
  })

  it('runs a one-shot migrate only when the stored version is behind target', () => {
    const migrate = vi.fn((value: unknown) => value)
    const runtime = new StorageMigrationRuntime<number>('n', 0, {
      version: 1,
      migrate,
    })
    const current = runtime.evaluate(envelope(42, 1, 1))
    expect(current.ok).toBe(true)
    expect(migrate).not.toHaveBeenCalled()

    const legacy = runtime.evaluate(42)
    expect(legacy.ok).toBe(true)
    if (!legacy.ok) throw new Error('expected ok')
    expect(legacy.value).toBe(42)
    expect(migrate).toHaveBeenCalledTimes(1)
    expect(migrate).toHaveBeenCalledWith(42, 0)
  })

  it('accepts schemaVersion and onError aliases', () => {
    const onError = vi.fn()
    const runtime = new StorageMigrationRuntime<number>('n', 0, {
      schemaVersion: 3,
      onError,
    })
    expect(runtime.targetVersion).toBe(3)
    const result = runtime.evaluate(envelope(1, 9, 1))
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected degrade')
    expect(result.reason).toBe('unknown-version')
    const info = runtime.markDegraded(
      {
        reason: result.reason,
        detectedVersion: result.detectedVersion,
        targetVersion: runtime.targetVersion,
        message: result.message,
      },
      () => {},
    )
    expect(onError).toHaveBeenCalledWith(info)
  })
})

describe('GenerationGuard last-confirmed merge', () => {
  it('accepts newer generations and rejects stale ones', () => {
    const guard = new GenerationGuard(true)
    guard.hydrate({ g: 5, id: 'a' })
    expect(guard.acceptIncoming({ g: 6, id: 'b' })).toBe(true)
    expect(guard.confirmedStamp.g).toBe(6)
    expect(guard.acceptIncoming({ g: 5, id: 'a' })).toBe(false)
    expect(guard.acceptIncoming({ g: 4, id: 'c' })).toBe(false)
  })

  it('uses the writer id as the equal-generation tie breaker', () => {
    const guard = new GenerationGuard(true)
    guard.hydrate({ g: 3, id: 'tab-b' })
    expect(guard.acceptIncoming({ g: 3, id: 'tab-a' })).toBe(false)
    expect(guard.acceptIncoming({ g: 3, id: 'tab-c' })).toBe(true)
  })

  it('always accepts unsigned legacy payloads so old clients keep working', () => {
    const guard = new GenerationGuard(true)
    guard.hydrate({ g: 9, id: 'a' })
    expect(guard.acceptIncoming(null)).toBe(true)
    // The legacy update does not move the confirmed generation backwards.
    expect(guard.confirmedStamp.g).toBe(9)
  })

  it('can be disabled', () => {
    const guard = new GenerationGuard(false)
    expect(guard.acceptIncoming({ g: 1, id: 'a' })).toBe(true)
    expect(guard.acceptIncoming({ g: 0, id: 'z' })).toBe(true)
  })

  it('orders stamps with compareGeneration', () => {
    expect(
      compareGeneration({ g: 2, id: 'a' }, { g: 1, id: 'z' }),
    ).toBeGreaterThan(0)
    expect(
      compareGeneration({ g: 1, id: 'a' }, { g: 1, id: 'b' }),
    ).toBeLessThan(0)
    expect(compareGeneration({ g: 1, id: 'a' }, { g: 1, id: 'a' })).toBe(0)
  })
})

describe('envelope helpers', () => {
  it('creates and recognizes envelopes', () => {
    const stamp = { g: 3, id: 'x' }
    const e = createEnvelope<number>(2, stamp, 42)
    expect(e).toEqual({ [BRAND]: true, v: 2, g: 3, id: 'x', d: 42 })
    expect(isStorageEnvelope(e)).toBe(true)
    expect(isStorageEnvelope({ v: 1, g: 1, id: '', d: 1 })).toBe(false)
    expect(unwrapStorageEnvelope(e)).toBe(42)
    expect(unwrapStorageEnvelope('flat')).toBe('flat')
  })
})

describe('createVersionedStorage adapter (sync)', () => {
  function createFakeSyncStorage(initial: Record<string, unknown> = {}) {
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
    return { storage, data }
  }

  it('hydrates legacy data, commits the envelope and exposes health', () => {
    const { storage, data } = createFakeSyncStorage({ count: 10 })
    const onDegrade = vi.fn()
    const versioned = createVersionedStorage<number>(storage, 'count', 1, {
      version: 1,
      onDegrade,
    })

    const value = versioned.getItem('count', 1)
    expect(value).toBe(10)
    expect(onDegrade).not.toHaveBeenCalled()
    expect(isStorageEnvelope(data.count)).toBe(true)
    const committed = data.count as ReturnType<typeof envelope>
    expect(committed.v).toBe(1)
    expect(committed.d).toBe(10)
    expect(versioned.getHealth().phase).toBe('ready')
    expect(versioned.getHealth().version).toBe(1)
    expect(versioned.getHealth().generation).toBe(committed.g)
  })

  it('gates subscribed cross-tab updates by generation and unsubscribes', () => {
    const { storage, data } = createFakeSyncStorage()
    const versioned = createVersionedStorage<number>(storage, 'count', 0, {
      version: 1,
    })
    const received: number[] = []
    const unsub = versioned.subscribe?.(
      'count',
      (value) => received.push(value),
      0,
    )
    // Establish confirmed generation via initial hydration.
    data.count = envelope(10, 1, 1, 'tab-a')
    expect(versioned.getItem('count', 0)).toBe(10)

    storage.emit('count', envelope(30, 1, 3, 'tab-b'))
    storage.emit('count', envelope(20, 1, 2, 'tab-c')) // stale
    storage.emit('count', envelope(40, 1, 4, 'tab-d'))
    storage.emit('count', 99) // legacy unsigned write
    expect(received).toEqual([30, 40, 99])

    unsub?.()
    storage.emit('count', envelope(50, 1, 5, 'tab-e'))
    expect(received).toEqual([30, 40, 99])
  })

  it('degrades on a bad remote payload without invoking the callback', () => {
    const { storage } = createFakeSyncStorage()
    const onDegrade = vi.fn()
    const versioned = createVersionedStorage<number>(storage, 'count', 0, {
      version: 1,
      validate: (v): v is number => typeof v === 'number',
      onDegrade,
    })
    const received: number[] = []
    versioned.subscribe?.('count', (value) => received.push(value), 0)
    storage.emit('count', envelope('nope', 1, 2))
    expect(received).toEqual([])
    expect(onDegrade).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'validation-failed', key: 'count' }),
    )
    expect(versioned.getHealth().phase).toBe('degraded')
  })

  it('recover removes the entry and returns health to ready', async () => {
    const { storage, data } = createFakeSyncStorage({
      count: '{broken',
    })
    // The value-level fake stores the raw string; the adapter parses strings.
    const versioned = createVersionedStorage<number>(storage, 'count', 42, {
      version: 1,
    })
    expect(versioned.getItem('count', 42)).toBe(42)
    expect(versioned.getHealth().phase).toBe('degraded')
    await versioned.recover()
    expect('count' in data).toBe(false)
    expect(versioned.getHealth().phase).toBe('ready')
  })

  it('writes values as envelopes with monotonic generations', () => {
    const { storage, data } = createFakeSyncStorage()
    const versioned = createVersionedStorage<number>(storage, 'count', 0, {
      version: 3,
    })
    versioned.setItem('count', 1)
    const first = data.count as ReturnType<typeof envelope>
    versioned.setItem('count', 2)
    const second = data.count as ReturnType<typeof envelope>
    expect(first.v).toBe(3)
    expect(first.d).toBe(1)
    expect(first.g).toBe(1)
    expect(second.v).toBe(3)
    expect(second.d).toBe(2)
    expect(second.g).toBe(2)
    expect(second.g).toBeGreaterThan(first.g)
    expect(versioned.getHealth().generation).toBe(2)
  })
})
