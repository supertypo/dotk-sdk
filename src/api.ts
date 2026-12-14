import { utf8 } from './bytes.js'
import { withDeadline, checkTimeout } from './deadline.js'
import { ApiError, ConfigError, RegistryMismatchError, type ApiErrorCode, ANSWERED } from './errors.js'
import type { Records } from './cards.js'
import type { Manifest } from './manifest.js'

/** `GET /names/{name}` */
export interface NameResponse {
  name: string
  ownerType: number
  owner: string
  address?: string | undefined
  deedAddress: string
  /**
   * The name's live card, where the name has one. A live card is output 1 of the transaction
   * that the deed's current UTXO came from, and it is unswept.
   */
  card?: CardOut | undefined
  registryCovenantId: string
}

/** `GET /owners/{ownerType}/{owner}` and `GET /addresses/{address}` */
export interface OwnerResponse {
  ownerType: number
  owner: string
  /** Absent for a covenant-id owner (`ownerType` 4), the one scheme with no address form. */
  address?: string | undefined
  names: string[]
  /** The live card of each of those names that has one. Every entry carries its `name`. */
  cards: CardOut[]
  registryCovenantId: string
}

/** One card as the index holds it, hex throughout. */
export interface CardOut {
  /** The bare name that the card's key is filed under. Absent only on a spender lookup where the key has no row. */
  name?: string | undefined
  key: string
  /** The minting transfer and the card's output index in it. The pair is the card's UTXO, while the card lives. */
  outpointTxid: string
  outpointIndex: number
  value: number
  /** The key that can sweep the card: a key-owned scheme byte, its payload, and its address. */
  spenderType: number
  spender: string
  spenderAddress: string
  /** The card's own P2SH address. The UTXO sits there, and the address is the anchor for rule 1. */
  cardAddress: string
  /** `blake3(blob)`, the hash the card's redeem script commits to. */
  recordsHash: string
  /** The record blob, hex, in deterministic CBOR. */
  blob: string
  /** The blob decoded, when it decodes. Absent for a blob that is not a record map. */
  records?: Records | undefined
  /**
   * Whether the card speaks for its name now. A live card is output 1 of the transaction that
   * the deed's current UTXO came from, and it is unswept. The field is always true on a name or
   * owner lookup. A spender lookup lists the retired cards too, which are the leftovers to sweep.
   */
  live: boolean
}

/** `GET /spenders/{spenderType}/{spender}/cards`: every unswept card that one key can sweep, live or retired. */
export interface SpenderCardsResponse {
  spenderType: number
  spender: string
  address: string
  cards: CardOut[]
  registryCovenantId: string
}

/** `GET /names/{name}/key` and `GET /keys/{key}` */
export interface KeyResponse {
  key: string
  kind: 'active' | 'pending' | 'ownerUnknown' | 'free'
  name?: string | undefined
  /** The key's own deed. Absent for a free key, and for one whose owner is unknown. */
  deed?: DeedOut | undefined
  /** `kind: "free"` only. This is the gap that a registration splits. */
  covering?: GapOut | undefined
  /** Occupied keys only. These are the two gaps that an exit co-spends. The field never appears with `covering`. */
  neighbours?: NeighbourGaps | undefined
  registryCovenantId: string
  /** Whether the last self-test proved this neighborhood. The field reports coverage, not freshness. */
  proven: boolean
  /** When that self-test finished, so a stale claim is visible rather than implied. */
  provenAt?: number | undefined
}

/**
 * One gap's open interval, hex. A gap of the new registry also carries its migration fields,
 * and its address hashes from all five.
 */
export interface GapOut {
  lo: string
  hi: string
  /** The migration root, hex. Present only where the registry's gaps carry it. */
  root?: string | undefined
  /** The number of leaves in the migration list. Present with `root`. */
  count?: number | undefined
  /** The index of the next leaf to migrate. Present with `root`. */
  next?: number | undefined
}

/** The two gaps that flank a live key. Each field name is the merge seat that its gap takes. */
export interface NeighbourGaps {
  predecessor: GapOut
  successor: GapOut
}

/**
 * One deed as the registry holds it, plus the address it lives at. That address also hashes from
 * `key` and the padded `name`, both on the enclosing {@link KeyResponse}. An ACTIVE deed carries
 * the owner pair, and a PENDING deed carries `claim`.
 */
export interface DeedOut {
  status: string
  /** ACTIVE only. */
  ownerType?: number | undefined
  owner?: string | undefined
  /** `P2SH(deed template ‖ the deed's state)`: the address to probe against a node. */
  deedAddress: string
  /** PENDING only: the claim hash that the split committed to. */
  claim?: string | undefined
  outpointTxid?: string | undefined
  outpointIndex?: number | undefined
  acceptedDaa?: number | undefined
}

/** One thing that happened to a key, and the deed that it left behind. */
export interface HistoryEntry {
  /**
   * `register` · `activate` · `transfer` · `release` · `evict` · `discover` · `sweep` ·
   * `migrate`. A `sweep` is a card spent on its own. It takes a name's records away and leaves
   * the deed where it was. A `migrate` moves a name from the old registry into the new one.
   */
  op: string
  /** Apply order within the accepting block, so a reader reproduces the page's order. */
  seq: number
  blueScore: number
  daaScore: number
  blockTime: number
  blockHash: string
  txid: string
  /** The row's kind afterwards. Absent exactly when the deed ended here. */
  kind?: string | undefined
  name?: string | undefined
  ownerType?: number | undefined
  owner?: string | undefined
  claim?: string | undefined
  /**
   * What the event did to the name's card: `set`, `updated` or `deleted`. Absent where it left
   * the records alone.
   */
  cardChange?: string | undefined
  /** The covenant id of the registry that the entry happened in. */
  registry?: string | undefined
}

/** `GET /keys/{key}/history`, newest first. */
export interface HistoryResponse {
  key: string
  /** How many entries this key has in all, so a caller pages without probing for the end. */
  total: number
  limit: number
  offset: number
  /** Whether the oldest entry held is the key's own registration. */
  complete: boolean
  entries: HistoryEntry[]
  registryCovenantId: string
}

/** Registry totals. The deed counts are the sums of `keysByPrefix`. */
export interface KeyspaceTotals {
  active: number
  pending: number
  ownerUnknown: number
  gaps: number
}

/** Where the registered keys fall: one bucket per leading key byte, so 256 of each. */
export interface KeysByPrefix {
  active: number[]
  pending: number[]
  ownerUnknown: number[]
}

/** How wide the gaps are, in quarters of the average gap. */
export interface GapsByWidth {
  counts: number[]
  bucketsPerAverage: number
  /** Gaps wider than the last bucket. This count stays out of `counts` because it is a different kind of value. */
  wider: number
}

/** One UTC day, `YYYY-MM-DD`, and how many names were registered on it. */
export interface DayCount {
  day: string
  count: number
}

/** The last chain block an answer is current to. */
export interface BlockRef {
  hash: string
  blueScore: number
  daaScore: number
  timestamp: number
}

/** `GET /keyspace`: the whole keyspace at a glance, cheap enough to poll. */
export interface KeyspaceResponse {
  registryCovenantId: string
  totals: KeyspaceTotals
  keysByPrefix: KeysByPrefix
  gapsByWidth: GapsByWidth
  /**
   * Registrations per UTC day, oldest first, and only the days that had one. The count comes
   * from the register events. A name released later still counts on the day of its registration.
   */
  registrationsByDay: DayCount[]
  /** The last processed chain block. The value is `null` until the API processes one. */
  lastBlock?: BlockRef | null | undefined
}

/** `GET /health`, with the same body on 200 and on 503. */
export interface HealthResponse {
  healthy: boolean
  /**
   * Whether the API is level with the chain right now. The test is that `lastBlock` is under
   * 10 s old and under 60 s of blocks behind `tipBlueScore` less `tipDistance`. The API computes
   * this on every answer and never latches it, so an API that reached the tip and then stalled
   * says `false` again. `healthy` tolerates 10 s of `false` before it follows.
   */
  caughtUp: boolean
  /** Confirmation depth that the fetch loop polls at, so this much distance is level rather than late. */
  tipDistance: number
  /** The last chain block processed, or `null` before the API processed its first. */
  lastBlock?: BlockRef | null | undefined
  /** The sink's blue score at the last observation, or `null` before the API makes one. */
  tipBlueScore?: number | null | undefined
  /** The network's nominal block rate, which turns a blue-score distance into seconds. */
  netBps: number
  /** Live ACTIVE names. The same number that `/keyspace` calls `totals.active`. */
  active: number
  pending: number
  /** Rows whose key is proven registered but whose owner is not yet named. These rows are the healing backlog. */
  ownerUnknown: number
  registryCovenantId: string
  network: string
  /** The new registry and the switchover, when the API follows one. */
  successor?: SuccessorHealth | undefined
}

/** The switchover rule as the API last evaluated it. */
export interface SuccessorHealth {
  registryCovenantId: string
  /** Whether the API reads from the new registry. */
  current: boolean
  /** Whether the root on the chain differs from the root of the API's own migration list. */
  rootMismatch: boolean
  sellersHash: string
  /** Whether the new registry's last self-test proved it, or null before one. */
  proven: boolean | null
  /** The top gap's migration root, hex. */
  chainRoot?: string | undefined
  chainCount?: number | undefined
  chainNext?: number | undefined
  /** The root and the leaf count of the API's own migration list. */
  listRoot?: string | undefined
  listCount?: number | undefined
  /** Why the old registry stays current. Absent after the switchover. */
  refusal?: string | undefined
}

/** One live commit of the new registry. */
export interface CommitOut {
  txid: string
  index: number
  commitment: string
  /** Versioned, `0x0000 ‖ script`, as the commit's payload carries it. */
  funderSpk: string
  value: number
  acceptedDaa: number
  /** The first DAA score at which a register can spend it. */
  maturesDaa: number
}

/** `GET /addresses/{address}/commits`: the live commits that an address funded, oldest first. */
export interface CommitsResponse {
  address: string
  commits: CommitOut[]
  /** The new registry, which every commit here names. */
  registryCovenantId: string
}

/** The new registry of the same network, as an {@link Api} judges answers about it. */
export interface RegistryV2Identity {
  registryCovenantId: string
  network: string
  /** The DAA score from which the new registry can take over. */
  openDaa: number
}

export interface CallOptions {
  signal?: AbortSignal | undefined
}

/** The version segment every route hangs off. A caller gives the host, and {@link Api} appends this. */
export const API_VERSION_PATH = '/v1'

/**
 * The most bytes a single answer can occupy. A registry answer is small: the widest is an owner
 * holding a thousand names with a card apiece, which is a few megabytes. The cap is here because
 * the body arrives before anything has judged the service that sent it, and a client running
 * inside a wallet cannot buffer whatever that service hands it.
 */
export const MAX_BODY_BYTES = 8 * 1024 * 1024

/**
 * The most items this package reads out of one list in an API answer: the names or the cards of
 * an address, and the entries of a history page. Each item costs a derivation, and with a node a
 * request, so the answer chooses how much work a call does. The cap bounds that choice.
 */
export const MAX_LIST_ITEMS = 10_000

/** What an `Api` is built with. A new capability is a new optional field here, never a changed signature. */
export interface ApiOptions {
  /** The API's base, without the version segment, which this class appends. */
  base: string
  /** The registry every lookup is checked against, as hex. */
  registryCovenantId: string
  /** The `fetch` to call, defaulting to the global one. */
  fetch?: typeof fetch | undefined
  /** How long one request can take, or null for no deadline. */
  timeoutMs?: number | null | undefined
  /**
   * The new registry of the same network. With it, the API can answer for that registry from the
   * switchover on, and from then on this client refuses an answer for the old one.
   */
  registryV2?: RegistryV2Identity | undefined
}

/**
 * The registry API, asked with `fetch`. Every answer a lookup returns is checked against the
 * client's own registry. {@link genesis} and {@link health} are outside that check by design.
 *
 * With a new registry, the identity rule is a latch. An answer for the old registry passes until
 * the first answer for the new one. That first answer passes only if `/health` agrees with the
 * pinned new registry that the switchover holds, and then the latch closes. After it closes, an
 * answer for the old registry is a {@link RegistryMismatchError}. The latch never opens again in
 * the life of this object.
 */
export class Api {
  readonly base: string
  private readonly registryCovenantId: string
  private readonly registryV2: RegistryV2Identity | undefined
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number | null
  private latched = false
  private admission: Promise<void> | null = null

  constructor(options: ApiOptions) {
    this.registryCovenantId = options.registryCovenantId.toLowerCase()
    const v2 = options.registryV2
    if (v2 !== undefined) {
      if (
        !/^[0-9a-f]{64}$/i.test(v2.registryCovenantId) ||
        v2.registryCovenantId.toLowerCase() === this.registryCovenantId
      )
        throw new ConfigError('the new registry needs a covenant id of its own')
      if (!Number.isSafeInteger(v2.openDaa) || v2.openDaa < 0)
        throw new ConfigError(`the new registry's open DAA score ${v2.openDaa} is not a DAA score`)
      this.registryV2 = { ...v2, registryCovenantId: v2.registryCovenantId.toLowerCase() }
    }
    this.fetchFn = options.fetch ?? ((...args) => fetch(...args))
    this.timeoutMs = checkTimeout(options.timeoutMs)
    const base = options.base
    const host = base.replace(/\/+$/, '')
    // A base that already carries the version reaches `/v1/v1/…`, where every route answers a
    // bodiless 404. `name` reads absence from the API's own `not_found` and never from the
    // status, so such a base fails loudly here instead of emptying the registry.
    if (host.endsWith(API_VERSION_PATH))
      throw new ConfigError(
        `the api option is a base without a version segment. This package appends ` +
          `${API_VERSION_PATH} itself. Pass ${host.slice(0, -API_VERSION_PATH.length)}`
      )
    this.base = host + API_VERSION_PATH
  }

  /**
   * A name's owner, or undefined when the name is not ACTIVE. A registration still PENDING is
   * absent here too, and so is one whose owner the index cannot name. {@link nameKey} tells them
   * apart.
   *
   * Absence is the API saying `not_found`, never the status alone. A 404 also answers a base
   * that points somewhere else, and reading that as an unowned name is a confident wrong answer
   * on the one call that becomes a payment.
   */
  async name(name: string, options?: CallOptions): Promise<NameResponse | undefined> {
    return this.get<NameResponse>(`/names/${encodeURIComponent(name)}`, options, 'not_found')
  }

  async address(address: string, options?: CallOptions): Promise<OwnerResponse> {
    return (await this.get<OwnerResponse>(`/addresses/${encodeURIComponent(address)}`, options))!
  }

  async nameKey(name: string, options?: CallOptions): Promise<KeyResponse> {
    return (await this.get<KeyResponse>(`/names/${encodeURIComponent(name)}/key`, options))!
  }

  /**
   * A key's neighborhood, asked by key. A PENDING row carries no name until the registration
   * completes, so this is the only way to see one.
   */
  async key(key: string, options?: CallOptions): Promise<KeyResponse> {
    return (await this.get<KeyResponse>(`/keys/${encodeURIComponent(key)}`, options))!
  }

  /** Every live name that one owner holds, asked by the `(ownerType, owner)` pair that a deed stores. */
  async owner(ownerType: number, owner: string, options?: CallOptions): Promise<OwnerResponse> {
    return (await this.get<OwnerResponse>(`/owners/${ownerType}/${encodeURIComponent(owner)}`, options))!
  }

  /**
   * Every unswept card that a key can sweep, live or retired, asked by the `(spenderType, spender)` pair that a card
   * stores.
   */
  async spenderCards(spenderType: number, spender: string, options?: CallOptions): Promise<SpenderCardsResponse> {
    return (await this.get<SpenderCardsResponse>(
      `/spenders/${spenderType}/${encodeURIComponent(spender)}/cards`,
      options
    ))!
  }

  /** One key's history, newest first, a page at a time. `limit` is 1 to 100 and defaults to 5. */
  async history(key: string, page?: { limit?: number; offset?: number } & CallOptions): Promise<HistoryResponse> {
    const query = new URLSearchParams()
    if (page?.limit !== undefined) query.set('limit', String(page.limit))
    if (page?.offset !== undefined) query.set('offset', String(page.offset))
    const suffix = query.size > 0 ? `?${query}` : ''
    return (await this.get<HistoryResponse>(`/keys/${encodeURIComponent(key)}/history${suffix}`, page))!
  }

  /** The keyspace summary: the two distributions over it and what they add up to. */
  async keyspace(options?: CallOptions): Promise<KeyspaceResponse> {
    return (await this.get<KeyspaceResponse>('/keyspace', options))!
  }

  /**
   * The deployment manifest that this API booted from.
   *
   * A convenience, never a trust root. A client judges answers by its own bundled manifest, never
   * by one the same service supplied.
   */
  async genesis(options?: CallOptions): Promise<Manifest> {
    return withDeadline('api', this.timeoutMs, options?.signal, async (signal) => {
      const response = await this.fetch('/genesis', signal)
      if (!response.ok) throw await this.failure(response)
      return this.body<Manifest>(response)
    })
  }

  /**
   * The live commits of the new registry that an address funded, oldest first. This client must
   * know the new registry, and the answer must be for it, whichever registry is current.
   */
  async commits(address: string, options?: CallOptions): Promise<CommitsResponse> {
    if (!this.registryV2) throw new ConfigError('this client knows no new registry, so it reads no commits')
    return (await this.get<CommitsResponse>(
      `/addresses/${encodeURIComponent(address)}/commits`,
      options,
      undefined,
      this.registryV2.registryCovenantId
    ))!
  }

  /** Whether this client saw the switchover and reads only the new registry from now on. */
  get switched(): boolean {
    return this.latched
  }

  /** The covenant id of the registry that this client accepts answers for now. */
  get currentRegistryCovenantId(): string {
    return this.latched ? this.registryV2!.registryCovenantId : this.registryCovenantId
  }

  /**
   * Close the latch if a health body shows the switchover, and say why not otherwise. The
   * checks hold the body to the pinned new registry. They prove that the API agrees with itself
   * and with the manifest, and nothing on the chain.
   */
  admitFrom(health: HealthResponse): string | null {
    const v2 = this.registryV2
    if (!v2) return 'this client knows no new registry'
    if (this.latched) return null
    const why = switchoverRefusal(health, v2)
    if (why === null) this.latched = true
    return why
  }

  /** The health body, whether the API called itself healthy (200) or not (503). */
  async health(options?: CallOptions): Promise<HealthResponse> {
    return withDeadline('api', this.timeoutMs, options?.signal, async (signal) => {
      const response = await this.fetch('/health', signal)
      if (response.status !== ANSWERED && response.status !== 503) throw await this.failure(response)
      return this.body<HealthResponse>(response)
    })
  }

  private get<T extends { registryCovenantId: string }>(
    path: string,
    options: CallOptions | undefined,
    absent?: ApiErrorCode,
    only?: string
  ): Promise<T | undefined> {
    return withDeadline('api', this.timeoutMs, options?.signal, async (signal) => {
      const response = await this.fetch(path, signal)
      if (!response.ok) {
        const failure = await this.failure(response)
        if (absent !== undefined && failure.code === absent) return undefined
        throw failure
      }
      const body = await this.body<T>(response)
      if (typeof body.registryCovenantId !== 'string')
        throw new ApiError('the API answered without a registry covenant id', ANSWERED)
      const id = body.registryCovenantId.toLowerCase()
      if (only !== undefined) {
        if (id !== only) throw new RegistryMismatchError(only, body.registryCovenantId)
      } else await this.judge(id, body.registryCovenantId, signal)
      return body
    })
  }

  /** The identity rule for one answer. The class comment states it. */
  private async judge(id: string, served: string, signal: AbortSignal | undefined): Promise<void> {
    const v2 = this.registryV2
    if (id === this.registryCovenantId) {
      if (this.latched)
        throw new RegistryMismatchError(
          v2!.registryCovenantId,
          served,
          'the API answered for the new registry before, and the old registry ends at the switchover'
        )
      return
    }
    if (v2?.registryCovenantId !== id) throw new RegistryMismatchError(this.currentRegistryCovenantId, served)
    if (this.latched) return
    // One admission for every answer in flight, and none kept after a failure, so a later call
    // asks again. The shared call takes no caller's signal, and each caller waits under its own.
    const admission = (this.admission ??= (async () => {
      const why = this.admitFrom(await this.health())
      if (why !== null) throw new RegistryMismatchError(this.registryCovenantId, served, why)
    })().finally(() => {
      this.admission = null
    }))
    await withDeadline('api', null, signal, () => admission)
  }

  private async fetch(path: string, signal: AbortSignal | undefined): Promise<Response> {
    // `no-store` because this is a client of whatever API it was pointed at. An answer
    // about who owns a name is only worth what it was worth when the client asked for it. A
    // response with a long `max-age` otherwise outlives the reading of it in the caller's own
    // http cache, and no caller here chose that lifetime.
    const init: RequestInit = { headers: { accept: 'application/json' }, cache: 'no-store' }
    if (signal) init.signal = signal
    try {
      return await this.fetchFn(`${this.base}${path}`, init)
    } catch (e) {
      if (signal?.aborted) throw e
      throw new ApiError(
        `this package failed to reach the API: ${e instanceof Error ? e.message : String(e)}`,
        0,
        undefined,
        undefined,
        e
      )
    }
  }

  /**
   * The parsed body, or an {@link ApiError} that names what arrived instead.
   *
   * A base URL pointing at something else returns a login page or a proxy's error page. Letting
   * `response.json()` throw hands the integrator a bare `SyntaxError` about an unexpected `<`,
   * which names neither the request nor the cause.
   */
  private async body<T>(response: Response): Promise<T> {
    const text = await this.text(response)
    try {
      return JSON.parse(text) as T
    } catch {
      const type = response.headers.get('content-type') ?? 'no content type'
      throw new ApiError(
        `the API answered ${response.status} with ${type}, which is not the JSON this call expects. ` +
          `Make sure that the api option points at a dotk registry API`,
        response.status
      )
    }
  }

  /**
   * The body as text, up to {@link MAX_BODY_BYTES}.
   *
   * `response.text()` buffers whatever arrives, and the service chooses what arrives. Reading a
   * chunk at a time abandons an oversized answer while it is still small.
   */
  private async text(response: Response): Promise<string> {
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw this.tooLarge(response, declared)
    if (!response.body) {
      // A fetch with no stream, such as a polyfill, buffers the whole body. The cap still holds,
      // measured after the fact.
      const text = await response.text()
      // No code point takes fewer UTF-8 bytes than UTF-16 units, so a text over the cap by
      // units is over it by bytes, and the exact measure is taken only where the units allow it.
      if (text.length > MAX_BODY_BYTES) throw this.tooLarge(response, text.length)
      const size = utf8.encode(text).byteLength
      if (size > MAX_BODY_BYTES) throw this.tooLarge(response, size)
      return text
    }

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_BODY_BYTES) throw this.tooLarge(response, size)
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
    // Joined by a loop rather than a spread. A body that arrives a byte at a time is more chunks
    // than one call can take as arguments.
    const out = new Uint8Array(size)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.byteLength
    }
    return new TextDecoder().decode(out)
  }

  private tooLarge(response: Response, size: number): ApiError {
    return new ApiError(
      `the API answered ${response.status} with at least ${size} bytes, past the ${MAX_BODY_BYTES} this call reads. ` +
        `Make sure that the api option points at a dotk registry API`,
      response.status
    )
  }

  private async failure(response: Response): Promise<ApiError> {
    let detail: string | undefined
    let code: string | undefined
    try {
      const body = JSON.parse(await this.text(response)) as { error?: string; code?: string }
      detail = body.error
      code = body.code
    } catch (e) {
      // Not a JSON body, so the status is the message. An oversized one is its own answer.
      if (e instanceof ApiError) return e
    }
    return new ApiError(
      `the API answered ${response.status}${detail ? `: ${detail}` : ''}`,
      response.status,
      detail,
      code
    )
  }
}

const HEX32 = /^[0-9a-f]{64}$/

/** Why a health body does not show the switchover to `v2`, or null where it does. */
function switchoverRefusal(health: HealthResponse, v2: RegistryV2Identity): string | null {
  // The body is the API's, so every field is read as what it is at run time.
  if (health.network !== v2.network) return `the API is on ${health.network}, not ${v2.network}`
  const s = health.successor as Partial<Record<keyof SuccessorHealth, unknown>> | null | undefined
  if (!s || typeof s !== 'object') return 'the API reports no new registry'
  if (typeof s.registryCovenantId !== 'string' || s.registryCovenantId.toLowerCase() !== v2.registryCovenantId)
    return `the API follows the new registry ${String(s.registryCovenantId)}`
  if (s.current !== true)
    return `the API reads the old registry${typeof s.refusal === 'string' ? `: ${s.refusal}` : ''}`
  if (s.rootMismatch !== false) return "the root on the chain differs from the API's own migration list"
  const root = typeof s.chainRoot === 'string' ? s.chainRoot.toLowerCase() : ''
  if (!HEX32.test(root) || /^0+$/.test(root)) return 'the API reports no migration root'
  const count = s.chainCount
  const next = s.chainNext
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 || next !== count)
    return 'the API reports names left to migrate'
  const daa = health.lastBlock?.daaScore
  if (typeof daa !== 'number' || !Number.isSafeInteger(daa) || daa < v2.openDaa)
    return `the API's last block is before DAA score ${v2.openDaa}`
  return null
}
