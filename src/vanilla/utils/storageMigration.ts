/**
 * Versioned migration protocol for {@link atomWithStorage}.
 *
 * The protocol is opt-in: atoms created without migration options keep the
 * exact legacy read/write behavior (flat `JSON.stringify(value)` payloads).
 *
 * When migration is enabled every committed value is wrapped in a
 * {@link StorageEnvelope} that carries:
 *
 * - `v` — the schema version of `d` (flat/legacy payloads are version `0`),
 * - `g` — a monotonic generation used by the last-confirmed-generation merge
 *   for cross-tab updates,
 * - `id` — a unique tie-breaker for equal generations (concurrent writers),
 * - `d` — the complete, validated value.
 *
 * A payload is parsed and its version resolved BEFORE any value is handed to
 * the atom. The migration chain runs, the complete result is validated, and
 * only then is the atom hydrated in a single commit. Any failure degrades
 * explicitly: the atom keeps its default value and observers receive a
 * {@link StorageDegradeInfo} with a runtime `recover` action — no restart
 * required.
 */

/** Brand key used to recognise versioned envelopes in stored payloads. */
export const STORAGE_ENVELOPE_BRAND = '__jotai_atom_storage_envelope__' as const

/** Protocol revision of the envelope shape itself. */
export const STORAGE_PROTOCOL_VERSION = 1

/** Reason a stored payload could not be safely hydrated. */
export type StorageDegradeReason =
  | 'invalid-json'
  | 'unknown-version'
  | 'migration-failed'
  | 'validation-failed'
  | 'read-failed'
  | 'write-failed'

/** A monotonic write stamp used for cross-tab last-confirmed merging. */
export interface StorageGenerationStamp {
  /** Monotonic generation per storage key. */
  readonly g: number
  /** Unique writer tie-breaker (tab + write nonce). */
  readonly id: string
}

/** The versioned wire envelope persisted at the storage key. */
export interface StorageEnvelope<Value = unknown> {
  readonly [STORAGE_ENVELOPE_BRAND]: true
  /** Schema version of the embedded value `d`. */
  readonly v: number
  /** Generation stamp of this commit. */
  readonly g: number
  /** Unique writer tie-breaker. */
  readonly id: string
  /** The complete migrated and validated value. */
  readonly d: Value
}

export interface StorageDegradeInfo<Fallback = unknown> {
  readonly key: string
  readonly reason: StorageDegradeReason
  /** Version detected in the payload, or `null` when it was unreadable. */
  readonly detectedVersion: number | null
  /** Target version the atom is configured to migrate to. */
  readonly targetVersion: number
  readonly message: string
  /** Original error, when one caused the degradation. */
  readonly cause?: unknown
  /** The safe value the atom retains (its configured initial value). */
  readonly fallbackValue: Fallback
  /**
   * Removes the offending entry and restores a clean default state.
   * Returns a promise for asynchronous storages.
   */
  readonly recover: () => void | Promise<void>
}

export type StorageHealthPhase = 'hydrating' | 'ready' | 'degraded'

/** Observable health of a versioned storage atom. */
export interface StorageHealthState<Value = unknown> {
  readonly phase: StorageHealthPhase
  readonly key: string
  /** Last confirmed schema version (`null` for flat/legacy data). */
  readonly version: number | null
  /** Last confirmed generation (`0` before any commit). */
  readonly generation: number
  /** Last committed value; the default while degraded. */
  readonly value: Value
  /** Present when `phase === 'degraded'`. */
  readonly degrade?: StorageDegradeInfo<Value>
}

export type StorageHealthListener<Value> = (
  state: StorageHealthState<Value>,
) => void

/** Stepwise migrations: key = version to upgrade FROM, value = migrator. */
export type StorageMigrationMap = Record<number, (value: unknown) => unknown>

/** One-shot migration from the detected version to the target version. */
export type StorageMigrationFn = (
  value: unknown,
  fromVersion: number,
) => unknown

/**
 * Migration configuration shared by `atomWithStorage` options and
 * `createJSONStorage` options.
 */
export interface StorageMigrationOptions<Value> {
  /**
   * Target schema version. Defaults to `1` whenever any migration option is
   * supplied. Legacy flat payloads are treated as version `0`.
   */
  version?: number
  /** Alias for {@link version}. */
  schemaVersion?: number
  /** Stepwise migration chain keyed by the source version. */
  migrations?: StorageMigrationMap
  /** One-shot migration applied with the detected source version. */
  migrate?: StorageMigrationFn
  /**
   * Validator for the COMPLETE value after the migration chain. A payload
   * whose migrated value fails this check enters explicit degradation.
   */
  validate?: (value: unknown) => value is Value
  /**
   * Enable last-confirmed-generation merging for cross-tab updates.
   * Defaults to `true`. Stale events (older generation) are ignored.
   */
  generation?: boolean
  /** Called after every health transition. */
  onStatusChange?: StorageHealthListener<Value>
  /** Called when a payload cannot be parsed, migrated or validated. */
  onDegrade?: (info: StorageDegradeInfo<Value>) => void
  /** Alias for {@link onDegrade}. */
  onError?: (info: StorageDegradeInfo<Value>) => void
}

/** Normalized migration configuration with all defaults resolved. */
export interface ResolvedMigrationOptions<Value> {
  readonly targetVersion: number
  readonly migrations?: StorageMigrationMap | undefined
  readonly migrate?: StorageMigrationFn | undefined
  readonly validate?: ((value: unknown) => value is Value) | undefined
  readonly generationEnabled: boolean
  readonly onStatusChange?: StorageHealthListener<Value> | undefined
  readonly onDegrade?: ((info: StorageDegradeInfo<Value>) => void) | undefined
  readonly active: boolean
}

/** Result of evaluating one stored payload through the migration pipeline. */
export type MigrationEvaluation<Value> =
  | {
      readonly ok: true
      /** Final validated value. */
      readonly value: Value
      /** Version detected in the raw payload (`0` for flat legacy data). */
      readonly detectedVersion: number
      /** Version the value is considered to be at after evaluation. */
      readonly resolvedVersion: number
      /** Generation stamp carried by an envelope, if any. */
      readonly stamp: StorageGenerationStamp | null
      /** Whether a migration step actually transformed the payload. */
      readonly migrated: boolean
      /** Whether the payload must be re-committed at the target version. */
      readonly needsCommit: boolean
    }
  | {
      readonly ok: false
      readonly reason: StorageDegradeReason
      readonly detectedVersion: number | null
      readonly message: string
      readonly cause?: unknown
    }

const TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36)

let writeNonce = 0

/** Create a fresh unique write stamp after `previousGeneration`. */
export function createWriteStamp(
  previousGeneration: number,
): StorageGenerationStamp {
  writeNonce += 1
  return {
    g: Math.max(0, Math.floor(previousGeneration)) + 1,
    id: `${TAB_ID}-${writeNonce}`,
  }
}

/** Lexicographic ordering of generation stamps; newer is positive. */
export function compareGeneration(
  a: StorageGenerationStamp,
  b: StorageGenerationStamp,
): number {
  if (a.g !== b.g) {
    return a.g - b.g
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Runtime guard implementing last-confirmed-generation merging. */
export class GenerationGuard {
  private confirmed: StorageGenerationStamp = { g: 0, id: '' }

  constructor(private readonly enabled: boolean = true) {}

  get confirmedStamp(): StorageGenerationStamp {
    return this.confirmed
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  /** Adopt a stamp observed during the initial hydration. */
  hydrate(stamp: StorageGenerationStamp | null): void {
    if (stamp && compareGeneration(stamp, this.confirmed) > 0) {
      this.confirmed = stamp
    }
  }

  /**
   * Decide whether an incoming cross-tab payload may be applied.
   * Unsigned (flat/legacy) payloads always apply so old clients' writes keep
   * working during the migration window.
   */
  acceptIncoming(stamp: StorageGenerationStamp | null): boolean {
    if (!this.enabled || stamp === null) {
      return true
    }
    if (compareGeneration(stamp, this.confirmed) <= 0) {
      return false
    }
    this.confirmed = stamp
    return true
  }

  /** Record a stamp produced by a locally committed write. */
  confirmLocal(stamp: StorageGenerationStamp): void {
    if (compareGeneration(stamp, this.confirmed) > 0) {
      this.confirmed = stamp
    }
  }

  /** Allocate the next stamp for a local write. */
  nextStamp(): StorageGenerationStamp {
    return createWriteStamp(this.confirmed.g)
  }
}

export function isStorageEnvelope(value: unknown): value is StorageEnvelope {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    record[STORAGE_ENVELOPE_BRAND] === true &&
    typeof record.v === 'number' &&
    Number.isInteger(record.v) &&
    record.v >= 0 &&
    typeof record.g === 'number' &&
    Number.isFinite(record.g) &&
    typeof record.id === 'string' &&
    'd' in record
  )
}

/**
 * Unwrap a versioned envelope for the legacy (non-migration) read path.
 *
 * This keeps a rolled-back / unversioned client working against data written
 * by a migration-enabled client: the legacy atom sees the embedded value
 * instead of the envelope, and its next write stores a flat payload again.
 * Non-envelope values are returned untouched.
 */
export function unwrapStorageEnvelope<T>(value: T): T | unknown {
  return isStorageEnvelope(value) ? value.d : value
}

/**
 * Recognise common versioned envelope shapes written by other versioning
 * conventions (e.g. `{ version, value }` / `{ version, state }`). This keeps
 * the migration window tolerant of mixed producers.
 */
function asForeignEnvelope(
  value: Record<string, unknown>,
): StorageEnvelope | null {
  if (typeof value.version !== 'number' || !Number.isInteger(value.version)) {
    return null
  }
  const embedded =
    'd' in value
      ? value.d
      : 'value' in value
        ? value.value
        : 'state' in value
          ? value.state
          : undefined
  if (
    embedded === undefined &&
    !('d' in value || 'value' in value || 'state' in value)
  ) {
    return null
  }
  return {
    [STORAGE_ENVELOPE_BRAND]: true,
    v: value.version,
    g: typeof value.g === 'number' ? value.g : 0,
    id: typeof value.id === 'string' ? value.id : '',
    d: embedded,
  }
}

/** Parse a raw storage string, preserving the parse error for degradation. */
export function parseStorageString(
  str: string | null | undefined,
  reviver?: (key: string, value: unknown) => unknown,
): { ok: true; value: unknown } | { ok: false; error: unknown } {
  if (str === null || str === undefined || str === '') {
    // Absence is not corruption: callers treat empty as the default.
    return { ok: true, value: undefined }
  }
  try {
    return { ok: true, value: JSON.parse(str, reviver) }
  } catch (error) {
    return { ok: false, error }
  }
}

function normalizeOptions<Value>(
  options?: StorageMigrationOptions<Value>,
): ResolvedMigrationOptions<Value> {
  if (!options) {
    return { targetVersion: 1, generationEnabled: true, active: false }
  }
  const hasMigrationConfig =
    options.version !== undefined ||
    options.schemaVersion !== undefined ||
    options.migrations !== undefined ||
    options.migrate !== undefined ||
    options.validate !== undefined
  const versionSource = options.version ?? options.schemaVersion
  return {
    targetVersion:
      versionSource !== undefined && versionSource >= 0
        ? Math.floor(versionSource)
        : 1,
    migrations: options.migrations,
    migrate: options.migrate,
    validate: options.validate,
    generationEnabled: options.generation ?? true,
    onStatusChange: options.onStatusChange,
    onDegrade: options.onDegrade ?? options.onError,
    active: hasMigrationConfig,
  }
}

/**
 * Stateful migration runtime bound to one atom/key.
 *
 * The runtime is framework-agnostic: it evaluates payloads and owns the
 * health snapshot; the storage adapter wires I/O and subscription events.
 */
export class StorageMigrationRuntime<Value> {
  readonly config: ResolvedMigrationOptions<Value>
  private health: StorageHealthState<Value>
  private readonly healthListeners = new Set<StorageHealthListener<Value>>()

  constructor(
    private readonly key: string,
    readonly fallbackValue: Value,
    options?: StorageMigrationOptions<Value>,
  ) {
    this.config = normalizeOptions(options)
    this.health = {
      phase: this.config.active ? 'hydrating' : 'ready',
      key,
      version: null,
      generation: 0,
      value: fallbackValue,
    }
    if (this.config.onStatusChange) {
      this.healthListeners.add(this.config.onStatusChange)
    }
  }

  get targetVersion(): number {
    return this.config.targetVersion
  }

  get isActive(): boolean {
    return this.config.active
  }

  getHealth(): StorageHealthState<Value> {
    return this.health
  }

  subscribeHealth(listener: StorageHealthListener<Value>): () => void {
    this.healthListeners.add(listener)
    return () => {
      this.healthListeners.delete(listener)
    }
  }

  private emitHealth(next: StorageHealthState<Value>): void {
    this.health = next
    for (const listener of this.healthListeners) {
      try {
        listener(next)
      } catch {
        // A faulty observer must not break storage synchronization.
      }
    }
  }

  markReady(
    value: Value,
    version: number | null,
    stamp: StorageGenerationStamp | null,
  ): void {
    this.emitHealth({
      phase: 'ready',
      key: this.key,
      version,
      generation: stamp ? stamp.g : this.health.generation,
      value,
    })
  }

  markDegraded(
    degrade: Omit<
      StorageDegradeInfo<Value>,
      'key' | 'fallbackValue' | 'recover'
    >,
    recover: () => void | Promise<void>,
  ): StorageDegradeInfo<Value> {
    const info: StorageDegradeInfo<Value> = {
      ...degrade,
      key: this.key,
      fallbackValue: this.fallbackValue,
      recover,
    }
    this.emitHealth({
      phase: 'degraded',
      key: this.key,
      version: degrade.detectedVersion,
      generation: this.health.generation,
      value: this.fallbackValue,
      degrade: info,
    })
    try {
      this.config.onDegrade?.(info)
    } catch {
      // Observer errors are isolated from the hydration flow.
    }
    return info
  }

  /** Reset health to the default after a remove/reset/recover. */
  markReset(): void {
    this.emitHealth({
      phase: 'ready',
      key: this.key,
      version: null,
      generation: this.health.generation,
      value: this.fallbackValue,
    })
  }

  /**
   * Run the full parse-version -> migrate chain -> complete validation
   * pipeline against a storage read.
   *
   * Raw strings are parsed as JSON first (custom storages may return the
   * raw serialized payload). Already-parsed values are classified directly.
   */
  evaluate(raw: unknown): MigrationEvaluation<Value> {
    if (typeof raw === 'string') {
      const result = parseStorageString(raw)
      if (!result.ok) {
        return {
          ok: false,
          reason: 'invalid-json',
          detectedVersion: null,
          message: `Stored value for key "${this.key}" is not valid JSON.`,
          cause: result.error,
        }
      }
      return this.evaluateParsed(result.value)
    }
    return this.evaluateParsed(raw)
  }

  /**
   * Evaluate an already JSON-parsed payload (the string storage layer parses
   * the raw string itself and reports parse failures before calling this).
   */
  evaluateParsed(parsed: unknown): MigrationEvaluation<Value> {
    // Absent entry: the storage contract substitutes the initial value, but
    // an explicit `undefined` is treated as legacy absence.
    if (parsed === undefined) {
      return this.evaluateLegacy(this.fallbackValue, false)
    }

    let envelope: StorageEnvelope | null = null
    if (isStorageEnvelope(parsed)) {
      envelope = parsed
    } else if (typeof parsed === 'object' && parsed !== null) {
      envelope = asForeignEnvelope(parsed as Record<string, unknown>)
    }

    if (envelope) {
      return this.evaluateEnvelope(envelope)
    }
    return this.evaluateLegacy(parsed, true)
  }

  private evaluateEnvelope(
    envelope: StorageEnvelope,
  ): MigrationEvaluation<Value> {
    const detectedVersion = envelope.v
    const stamp: StorageGenerationStamp = { g: envelope.g, id: envelope.id }

    if (detectedVersion > this.targetVersion) {
      return {
        ok: false,
        reason: 'unknown-version',
        detectedVersion,
        message:
          `Stored version ${detectedVersion} for key "${this.key}" is newer ` +
          `than the supported target version ${this.targetVersion}.`,
      }
    }

    const migrated = this.runMigrations(envelope.d, detectedVersion)
    if (!migrated.ok) {
      return {
        ok: false,
        reason: 'migration-failed',
        detectedVersion,
        message: `Migration from version ${detectedVersion} failed for key "${this.key}".`,
        cause: migrated.cause,
      }
    }

    const candidate = migrated.value
    if (this.config.validate && !this.config.validate(candidate)) {
      return {
        ok: false,
        reason: 'validation-failed',
        detectedVersion,
        message: `Migrated value for key "${this.key}" failed complete validation.`,
      }
    }

    const needsCommit = detectedVersion !== this.targetVersion
    return {
      ok: true,
      value: candidate as Value,
      detectedVersion,
      resolvedVersion: this.targetVersion,
      stamp,
      migrated: migrated.migrated,
      needsCommit,
    }
  }

  private evaluateLegacy(
    legacyValue: unknown,
    present: boolean,
  ): MigrationEvaluation<Value> {
    const detectedVersion = 0
    const migrated = this.runMigrations(legacyValue, detectedVersion)
    if (!migrated.ok) {
      return {
        ok: false,
        reason: 'migration-failed',
        detectedVersion: 0,
        message: `Migration of legacy value for key "${this.key}" failed.`,
        cause: migrated.cause,
      }
    }
    const candidate = migrated.value
    if (this.config.validate && !this.config.validate(candidate)) {
      return {
        ok: false,
        reason: 'validation-failed',
        detectedVersion: 0,
        message: `Legacy value for key "${this.key}" failed validation.`,
      }
    }
    return {
      ok: true,
      value: candidate as Value,
      detectedVersion,
      resolvedVersion: this.targetVersion,
      stamp: null,
      migrated: migrated.migrated || present,
      // Flat legacy data is always re-committed as a versioned envelope so the
      // migration becomes durable only after this point.
      needsCommit: this.config.active,
    }
  }

  private runMigrations(
    input: unknown,
    fromVersion: number,
  ):
    | { ok: true; value: unknown; migrated: boolean }
    | { ok: false; cause: unknown } {
    let current = input
    let migrated = false
    try {
      const chain = this.config.migrations
      if (chain) {
        for (
          let version = fromVersion;
          version < this.targetVersion;
          version += 1
        ) {
          const migrator = chain[version]
          if (migrator) {
            current = migrator(current)
            migrated = true
          }
        }
      }
      if (this.config.migrate && fromVersion < this.targetVersion) {
        current = this.config.migrate(current, fromVersion)
        migrated = true
      }
      return { ok: true, value: current, migrated }
    } catch (cause) {
      return { ok: false, cause }
    }
  }
}

/** Build a versioned envelope for a value about to be committed. */
export function createEnvelope<Value>(
  targetVersion: number,
  stamp: StorageGenerationStamp,
  value: Value,
): StorageEnvelope<Value> {
  return {
    [STORAGE_ENVELOPE_BRAND]: true,
    v: targetVersion,
    g: stamp.g,
    id: stamp.id,
    d: value,
  }
}

export function isPromiseLike<T = unknown>(x: unknown): x is PromiseLike<T> {
  return typeof (x as PromiseLike<T> | null | undefined)?.then === 'function'
}

/**
 * Normalize a storage read result that may be sync or async into a promise
 * of the raw payload.
 */
export function resolveStorageRead<T>(read: T | PromiseLike<T>): Promise<T> {
  return isPromiseLike(read) ? Promise.resolve(read) : Promise.resolve(read)
}
