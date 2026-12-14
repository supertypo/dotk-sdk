import { describe, expect, it, vi } from 'vitest'
import { Api } from '../src/api.js'
import { DEPLOYMENTS, DEPLOYMENTS_V2 } from '../src/deployments.js'
import { Dotk } from '../src/dotk.js'
import { ConfigError, RegistryMismatchError } from '../src/errors.js'
import type { Node, Utxo } from '../src/node.js'
import { type ManifestV2, encodeGapStateV2, loadRegistryV2 } from '../src/v2.js'
import { fromHex } from '../src/bytes.js'
import { CORPORA_V2 } from './vectors.js'

const NET = 'testnet-10'
const OLD = DEPLOYMENTS[NET]!.registryCovenantId
const V2 = DEPLOYMENTS_V2[NET]!
const NEW = V2.registryCovenantId
const OPEN = V2.params.open_daa
const corpus = CORPORA_V2[NET]!
const deed = corpus.deedAddress.find((d) => d.ownerType === 0)!

type Answer = { status: number; body: unknown } | undefined

/** An API answering from `route`, recording each URL it was asked. */
function fakeApi(route: (url: string) => Answer) {
  const calls: string[] = []
  const fetchFn = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(url)
    const answer = route(url)
    if (!answer) return new Response('nope', { status: 404 })
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { fetchFn, calls }
}

const health = (
  successor: Record<string, unknown> | undefined,
  daaScore = OPEN,
  over: Record<string, unknown> = {}
) => ({
  healthy: true,
  caughtUp: true,
  tipDistance: 0,
  netBps: 10,
  active: 1,
  pending: 0,
  ownerUnknown: 0,
  registryCovenantId: OLD,
  network: NET,
  lastBlock: { hash: '00'.repeat(32), blueScore: 1, daaScore, timestamp: 1 },
  ...(successor ? { successor } : {}),
  ...over,
})

const switchedOver = {
  registryCovenantId: NEW,
  current: true,
  rootMismatch: false,
  sellersHash: '00'.repeat(32),
  proven: true,
  chainRoot: '5a'.repeat(32),
  chainCount: 5313,
  chainNext: 5313,
}

const nameBody = (registryCovenantId: string) => ({
  name: deed.name,
  ownerType: deed.ownerType,
  owner: deed.owner,
  deedAddress: 'kaspatest:not-trusted',
  registryCovenantId,
})

/** An API that serves one name, under whichever registry `serving` names at the time. */
function registryApi(serving: { id: string }, successor: Record<string, unknown> | undefined = switchedOver) {
  return fakeApi((url) => {
    if (url.endsWith('/health')) return { status: 200, body: health(successor) }
    if (url.includes('/names/')) return { status: 200, body: nameBody(serving.id) }
    return undefined
  })
}

describe('the identity latch', () => {
  it('accepts the old registry until the API answers for the new one', async () => {
    const serving = { id: OLD }
    const { fetchFn, calls } = registryApi(serving)
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn })
    expect(dotk.registryCovenantId).toBe(OLD)
    expect((await dotk.resolveName(deed.name))!.owner).toBe(deed.owner)
    expect(calls.some((c) => c.endsWith('/health'))).toBe(false)
    expect(dotk.switched).toBe(false)
  })

  it('admits the new registry once health shows the switchover, and then refuses the old one for good', async () => {
    const serving = { id: NEW }
    const { fetchFn, calls } = registryApi(serving)
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn })
    const resolved = (await dotk.resolveName(deed.name))!
    expect(resolved.deedAddress).toBe(deed.address)
    expect(dotk.switched).toBe(true)
    expect(dotk.registryCovenantId).toBe(NEW)
    await dotk.resolveName(deed.name)
    expect(calls.filter((c) => c.endsWith('/health'))).toHaveLength(1)

    serving.id = OLD
    const refused = await dotk.resolveName(deed.name).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(RegistryMismatchError)
    expect((refused as RegistryMismatchError).expected).toBe(NEW)
  })

  it.each([
    [
      'the API reads the old registry',
      { ...switchedOver, current: false, refusal: 'the top gap is the frontier' },
      OPEN,
    ],
    ['the API follows another registry', { ...switchedOver, registryCovenantId: '11'.repeat(32) }, OPEN],
    ['the root differs from the list', { ...switchedOver, rootMismatch: true }, OPEN],
    ['no root is set', { ...switchedOver, chainRoot: '00'.repeat(32) }, OPEN],
    ['a leaf is left to migrate', { ...switchedOver, chainNext: 5312 }, OPEN],
    ['the chain is before OPEN_DAA', switchedOver, OPEN - 1],
    ['the API reports no new registry', undefined, OPEN],
  ])('refuses the new registry where %s, and stays open', async (_why, successor, daa) => {
    const serving = { id: NEW }
    const { fetchFn } = fakeApi((url) => {
      if (url.endsWith('/health')) return { status: 200, body: health(successor, daa) }
      if (url.includes('/names/')) return { status: 200, body: nameBody(serving.id) }
      return undefined
    })
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn })
    const refused = await dotk.resolveName(deed.name).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(RegistryMismatchError)
    expect((refused as RegistryMismatchError).reason).toBeDefined()
    expect(dotk.switched).toBe(false)
    serving.id = OLD
    await expect(dotk.resolveName(deed.name)).resolves.not.toBeNull()
  })

  // One admission serves every answer in flight. A caller that gives up must not take the others
  // down with it.
  it('admits the other callers when the caller that started the admission aborts', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const route = (url: string): Answer => {
      if (url.endsWith('/health')) return { status: 200, body: health(switchedOver) }
      if (url.includes('/names/')) return { status: 200, body: nameBody(NEW) }
      return undefined
    }
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/health')) await held
      const answer = route(url)!
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }) as unknown as typeof fetch
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn })
    const first = new AbortController()
    const aborted = dotk.resolveName(deed.name, { signal: first.signal }).catch((e: unknown) => e)
    const other = dotk.resolveName(deed.name)
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledWith(expect.stringContaining('/health'), expect.anything()))
    first.abort(new Error('the caller gave up'))
    expect(await aborted).toMatchObject({ message: 'the caller gave up' })
    release()
    expect((await other)!.deedAddress).toBe(deed.address)
    expect(dotk.switched).toBe(true)
  })

  it('refuses a registry it knows nothing of', async () => {
    const { fetchFn } = registryApi({ id: '22'.repeat(32) })
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn })
    await expect(dotk.resolveName(deed.name)).rejects.toBeInstanceOf(RegistryMismatchError)
  })

  it('refuses the new registry on a network that has none bundled', async () => {
    const { fetchFn } = registryApi({ id: NEW })
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn, genesisV2: null })
    expect(dotk.protocolV2).toBeNull()
    await expect(dotk.resolveName(deed.name)).rejects.toBeInstanceOf(RegistryMismatchError)
  })

  it('runs a batch that straddles the switchover again, under the new registry', async () => {
    let asked = 0
    const { fetchFn } = fakeApi((url) => {
      if (url.endsWith('/health')) return { status: 200, body: health(switchedOver) }
      if (url.includes('/names/')) return { status: 200, body: nameBody(asked++ === 0 ? OLD : NEW) }
      return undefined
    })
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn, concurrency: 1 })
    const other = corpus.deedAddress.find((d) => d.name !== deed.name)!.name
    const both = await dotk.resolveMany([deed.name, other])
    expect(both.every((r) => r !== null)).toBe(true)
    expect(both[0]!.deedAddress).toBe(deed.address)
    expect(dotk.switched).toBe(true)
  })

  it('closes the latch from status, with the same checks', async () => {
    const { fetchFn } = registryApi({ id: OLD })
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn })
    const status = await dotk.status()
    expect(status).toMatchObject({ sameRegistry: true, switched: true })
    expect(dotk.registryCovenantId).toBe(NEW)
  })

  it('reports another API as another registry where it follows another new registry', async () => {
    const { fetchFn } = registryApi({ id: OLD }, { ...switchedOver, registryCovenantId: '33'.repeat(32) })
    const status = await new Dotk({ network: NET, api: 'http://x', fetch: fetchFn }).status()
    expect(status).toMatchObject({ sameRegistry: false, switched: false })
  })
})

describe('the commits of an address', () => {
  const commits = (registryCovenantId: string) => ({ address: 'kaspatest:x', commits: [], registryCovenantId })

  it('reads them under the new registry before the switchover, and leaves the latch open', async () => {
    const { fetchFn } = fakeApi((url) => (url.endsWith('/commits') ? { status: 200, body: commits(NEW) } : undefined))
    const api = new Api({
      base: 'http://x',
      registryCovenantId: OLD,
      fetch: fetchFn,
      registryV2: { registryCovenantId: NEW, network: NET, openDaa: OPEN },
    })
    expect((await api.commits('kaspatest:x')).commits).toEqual([])
    expect(api.switched).toBe(false)
  })

  it('refuses an answer for the old registry, and a client that knows no new one', async () => {
    const { fetchFn } = fakeApi(() => ({ status: 200, body: commits(OLD) }))
    const api = new Api({
      base: 'http://x',
      registryCovenantId: OLD,
      fetch: fetchFn,
      registryV2: { registryCovenantId: NEW, network: NET, openDaa: OPEN },
    })
    await expect(api.commits('kaspatest:x')).rejects.toBeInstanceOf(RegistryMismatchError)
    const bare = new Api({ base: 'http://x', registryCovenantId: OLD, fetch: fetchFn })
    await expect(bare.commits('kaspatest:x')).rejects.toBeInstanceOf(ConfigError)
  })
})

describe('availability on the new registry', () => {
  const lo = '00'.repeat(32)
  const hi = 'ff'.repeat(32)
  const keyBody = (covering: Record<string, unknown>) => ({
    key: '00',
    kind: 'free',
    covering,
    registryCovenantId: NEW,
    proven: true,
  })
  const client = (covering: Record<string, unknown>, node?: Node) => {
    const { fetchFn } = fakeApi((url) => {
      if (url.endsWith('/health')) return { status: 200, body: health(switchedOver) }
      if (url.endsWith('/key')) return { status: 200, body: keyBody(covering) }
      return undefined
    })
    return new Dotk({ network: NET, api: 'http://x', fetch: fetchFn, node })
  }

  it('is false under a gap that is not open', async () => {
    expect(await client({ lo, hi, root: '00'.repeat(32), count: 0, next: 0 }).available('kaspa')).toBe(false)
    expect(await client({ lo, hi, root: '5a'.repeat(32), count: 3, next: 1 }).available('kaspa')).toBe(false)
  })

  it('probes the open gap at its new-registry address', async () => {
    const covering = { lo, hi, root: '5a'.repeat(32), count: 5313, next: 5313 }
    const registry = loadRegistryV2(V2)
    const state = { lo: fromHex(lo), hi: fromHex(hi), root: fromHex(covering.root), count: 5313, next: 5313 }
    const address = registry.gap.address(registry.prefix, encodeGapStateV2(state)).text
    const asked: string[][] = []
    const node: Node = {
      async getUtxosByAddresses(addresses) {
        asked.push(addresses)
        return addresses.map((address): Utxo => ({ address, covenantId: NEW }))
      },
    }
    expect(await client(covering, node).available('kaspa')).toBe(true)
    expect(asked).toEqual([[address]])
  })

  it('refuses a gap of the new registry without its migration fields', async () => {
    await expect(client({ lo, hi }).available('kaspa')).rejects.toThrow(/migration fields/)
  })
})

describe('the quote', () => {
  it('follows the registry that the client reads', async () => {
    const { fetchFn } = registryApi({ id: OLD })
    const dotk = new Dotk({ network: NET, api: 'http://x', fetch: fetchFn })
    expect(dotk.quote('kaspa').commitStake).toBeUndefined()
    await dotk.status()
    const quote = dotk.quote('kaspa')
    expect(quote.commitStake).toBe(V2.params.commit_stake)
    expect(quote.totalToFund).toBe(
      Math.max(V2.params.fee_5plus + V2.params.bond + V2.params.gap_value, V2.params.commit_stake)
    )
  })
})

describe('construction with a new registry', () => {
  const copy = (): ManifestV2 => JSON.parse(JSON.stringify(V2)) as ManifestV2

  it('carries the bundled new registry of its network', () => {
    expect(new Dotk({ network: NET, api: null }).protocolV2?.registryCovenantId).toBe(NEW)
    expect(new Dotk({ network: 'mainnet', api: null }).protocolV2).toBeNull()
  })

  it('refuses a new registry that follows another registry', () => {
    const m = copy()
    m.params.predecessor = '44'.repeat(32)
    expect(() => new Dotk({ network: NET, api: null, genesisV2: m })).toThrow(/follows another registry/)
  })

  it('refuses a new registry on another network', () => {
    expect(() => new Dotk({ network: 'mainnet', api: null, genesisV2: V2 })).toThrow(ConfigError)
  })
})
