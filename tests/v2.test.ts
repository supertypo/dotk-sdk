import { describe, expect, it } from 'vitest'
import { fromHex, toHex } from '../src/bytes.js'
import {
  cardAddress,
  cardRedeemScript,
  cardScriptPublicKey,
  cardState,
  decodeCardPayload,
  decodeCardState,
  encodeCardPayload,
  encodeCardState,
  recordsOf,
  sweepSigScript,
  sweepSigScriptByWitness,
} from '../src/cards.js'
import { DEPLOYMENTS, DEPLOYMENTS_V2 } from '../src/deployments.js'
import { ConfigError } from '../src/errors.js'
import { feeForName, prefixFor } from '../src/manifest.js'
import { keyBytesOf, paddedName } from '../src/names.js'
import { encodeActiveDeedState } from '../src/state.js'
import {
  type ManifestV2,
  cardHash,
  commitment,
  decodeCommitPayload,
  decodeCommitState,
  decodeGapStateV2,
  encodeCommitPayload,
  encodeCommitState,
  encodeGapStateV2,
  encodeLeaf,
  funderHash,
  isFrontier,
  isOpen,
  leafHash,
  loadRegistryV2,
  migrationDepth,
  migrationProof,
  migrationRoot,
  ownerScriptPublicKey,
  phase,
  switched,
  verifyMigrationProof,
} from '../src/v2.js'
import { CORPORA_V2 } from './vectors.js'

const NETWORKS = Object.keys(DEPLOYMENTS_V2)

describe('every bundled new registry', () => {
  it('has a corpus, and no corpus belongs to a registry that is not bundled', () => {
    expect(Object.keys(CORPORA_V2).sort()).toEqual([...NETWORKS].sort())
  })

  it.each(NETWORKS)('%s follows the old registry of its own network', (network) => {
    const manifest = DEPLOYMENTS_V2[network]!
    expect(manifest.network).toBe(network)
    expect(manifest.params.predecessor).toBe(DEPLOYMENTS[network]!.registryCovenantId)
    expect(manifest.registryCovenantId).not.toBe(DEPLOYMENTS[network]!.registryCovenantId)
  })
})

describe.each(NETWORKS)('the new registry on %s', (network) => {
  const manifest = DEPLOYMENTS_V2[network]!
  const registry = loadRegistryV2(manifest)
  const v = CORPORA_V2[network]!

  it('loads, with each template at its pinned hash', () => {
    expect(registry.registryCovenantId).toBe(v.manifest.registryCovenantId)
    expect(registry.gap.stateLen).toBe(117)
    expect(registry.commit.stateLen).toBe(99)
  })

  it('derives the keys and the fees', () => {
    expect(v.keyOf.length).toBeGreaterThan(0)
    for (const { name, key } of v.keyOf) expect(toHex(keyBytesOf(name))).toBe(key)
    for (const { name, fee } of v.feeForName) expect(feeForName(registry.params, name)).toBe(fee)
  })

  it('derives the script that pays each owner scheme', () => {
    for (const { ownerType, owner, spk } of v.ownerSpk) {
      const got = ownerScriptPublicKey(ownerType, fromHex(owner))
      expect(got === null ? null : toHex(got)).toBe(spk)
    }
  })

  it('derives every deed address', () => {
    expect(v.deedAddress.length).toBeGreaterThan(0)
    for (const d of v.deedAddress) {
      const state = encodeActiveDeedState(keyBytesOf(d.name), d.ownerType, fromHex(d.owner), paddedName(d.name))
      expect(toHex(state)).toBe(d.state)
      expect(registry.deed.address(prefixFor(d.network), state).text).toBe(d.address)
    }
  })

  it('encodes, decodes and addresses every gap', () => {
    expect(v.gapAddress.length).toBeGreaterThan(0)
    for (const g of v.gapAddress) {
      const gap = { lo: fromHex(g.lo), hi: fromHex(g.hi), root: fromHex(g.root), count: g.count, next: g.next }
      const state = encodeGapStateV2(gap)
      expect(toHex(state)).toBe(g.state)
      expect(decodeGapStateV2(state)).toEqual(gap)
      expect(registry.gap.address(prefixFor(g.network), state).text).toBe(g.address)
    }
  })

  it('derives every commit: commitment, state, address and payload', () => {
    expect(v.commit.length).toBeGreaterThan(0)
    for (const c of v.commit) {
      const funderSpk = fromHex(c.funderSpk)
      const got = commitment(c.name, c.ownerType, fromHex(c.owner), funderSpk, fromHex(c.cardHash), fromHex(c.salt))
      expect(toHex(got)).toBe(c.commitment)
      expect(toHex(funderHash(funderSpk))).toBe(c.funderHash)
      const state = encodeCommitState({
        commitment: got,
        funder: funderHash(funderSpk),
        registry: fromHex(registry.registryCovenantId),
      })
      expect(toHex(state)).toBe(c.state)
      expect(toHex(encodeCommitState(decodeCommitState(state)))).toBe(c.state)
      expect(toHex(registry.commit.scriptPublicKey(state))).toBe(c.spk)
      expect(registry.commit.address(prefixFor(c.network), state).text).toBe(c.address)
      const payload = encodeCommitPayload({ commitment: got, funderSpk })
      expect(toHex(payload)).toBe(c.payload)
      expect(decodeCommitPayload(payload)).toEqual({ commitment: got, funderSpk })
    }
  })

  it('hashes the card that a register mints into the commitment', () => {
    const withCard = v.commit.filter((c) => !/^0+$/.test(c.cardHash))
    expect(withCard.length).toBeGreaterThan(0)
    for (const c of withCard) {
      const card = c.card as { blob: string; spenderType: number; spender: string }
      const state = cardState(
        keyBytesOf(c.name),
        recordsOf(fromHex(card.blob)),
        card.spenderType,
        fromHex(card.spender)
      )
      const spk = new Uint8Array([0, 0, ...cardScriptPublicKey(state)])
      expect(toHex(cardHash(spk, 50_000_000))).toBe(c.cardHash)
    }
  })

  it('derives every card, with a script-hash spender sweeping by witness', () => {
    expect(v.card.some((c) => c.spenderType === 3)).toBe(true)
    for (const c of v.card) {
      const blob = fromHex(c.blob)
      const state = cardState(keyBytesOf(c.name), recordsOf(blob), c.spenderType, fromHex(c.spender))
      expect(toHex(encodeCardState(state))).toBe(c.state)
      expect(decodeCardState(fromHex(c.state))).toEqual(state)
      expect(toHex(cardRedeemScript(state))).toBe(c.redeemScript)
      expect(toHex(cardScriptPublicKey(state))).toBe(c.spk)
      expect(cardAddress(prefixFor(c.network), state)).toBe(c.address)
      const sweep =
        c.witness === undefined || c.witness === null
          ? sweepSigScript(state)
          : sweepSigScriptByWitness(state, c.witness)
      expect(toHex(sweep)).toBe(c.sweepSigScript)
      expect(toHex(encodeCardPayload({ state, blob }))).toBe(c.payload)
      expect(decodeCardPayload(fromHex(c.payload))).toEqual({ state, blob })
    }
  })

  it('builds every migration list: leaves, root and proofs', () => {
    expect(v.migrationList.length).toBeGreaterThan(0)
    for (const list of v.migrationList) {
      const leaves = list.leaves.map((l) => ({ name: l.name, ownerType: l.ownerType, owner: fromHex(l.owner) }))
      expect(migrationDepth(list.count)).toBe(list.depth)
      expect(toHex(migrationRoot(leaves))).toBe(list.root)
      const root = fromHex(list.root)
      list.leaves.forEach((l, i) => {
        const leaf = encodeLeaf(leaves[i]!)
        expect(toHex(leaf)).toBe(l.leaf)
        expect(toHex(leafHash(leaf))).toBe(l.hash)
        expect(toHex(migrationProof(leaves, i))).toBe(l.proof)
        expect(verifyMigrationProof(root, list.count, i, leaf, fromHex(l.proof))).toBe(true)
        const forged = leaf.slice()
        forged[forged.length - 1]! ^= 1
        expect(verifyMigrationProof(root, list.count, i, forged, fromHex(l.proof))).toBe(false)
      })
    }
  })

  it('applies the switchover rule as the corpus does', () => {
    expect(v.switchover.some((s) => s.switched)).toBe(true)
    expect(v.switchover.some((s) => !s.switched)).toBe(true)
    for (const s of v.switchover) {
      const top = { lo: fromHex(s.lo), hi: fromHex(s.hi), root: fromHex(s.root), count: s.count, next: s.next }
      expect(switched(registry.params, top, s.virtualDaa), s.why).toBe(s.switched)
    }
  })

  it('places every DAA score in the phase the corpus does', () => {
    expect(v.phase.length).toBeGreaterThan(0)
    for (const p of v.phase) {
      const params = { ...registry.params, cutoff_daa: p.cutoffDaa, open_daa: p.openDaa }
      expect(phase(params, p.virtualDaa)).toEqual({
        splitOpen: p.splitOpen,
        oldOpen: p.oldOpen,
        opened: p.opened,
      })
    }
  })
})

describe('a gap of the new registry', () => {
  const zero = new Uint8Array(32)
  const root = new Uint8Array(32).fill(9)
  const gap = { lo: zero, hi: new Uint8Array(32).fill(0xff), root: zero, count: 0, next: 0 }

  it('is neither the frontier nor open before the root', () => {
    expect(isFrontier(gap) || isOpen(gap)).toBe(false)
    expect(isFrontier({ ...gap, root, count: 3, next: 1 })).toBe(true)
    expect(isOpen({ ...gap, root, count: 3, next: 3 })).toBe(true)
  })

  it('refuses a state with a wrong push', () => {
    const bytes = encodeGapStateV2(gap)
    bytes[99] = 0x07
    expect(() => decodeGapStateV2(bytes)).toThrow(/8-byte push/)
  })
})

describe('the commit payload', () => {
  it('is null without the magic and refuses a malformed one', () => {
    expect(decodeCommitPayload(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull()
    const good = encodeCommitPayload({ commitment: new Uint8Array(32), funderSpk: new Uint8Array([0, 0, 0x51]) })
    expect(() => decodeCommitPayload(new Uint8Array([...good, 0]))).toThrow(/bytes, expected/)
    expect(() => encodeCommitPayload({ commitment: new Uint8Array(32), funderSpk: new Uint8Array(76) })).toThrow(
      /1 to 75/
    )
  })
})

describe('loading a new-registry manifest', () => {
  const manifest = Object.values(DEPLOYMENTS_V2)[0]!
  const copy = (): ManifestV2 => JSON.parse(JSON.stringify(manifest)) as ManifestV2

  it('refuses another manifest version', () => {
    expect(() => loadRegistryV2({ ...copy(), version: 6 })).toThrow(ConfigError)
  })

  it('refuses params outside their bounds', () => {
    const m = copy()
    m.params.refund_fee = 100_000_001
    expect(() => loadRegistryV2(m)).toThrow(/refund_fee/)
    const early = copy()
    early.params.open_daa = early.params.cutoff_daa - 1
    expect(() => loadRegistryV2(early)).toThrow(/open_daa/)
  })

  it('refuses a template that misses its pinned hash', () => {
    const m = copy()
    m.commitTemplateHash = '00'.repeat(32)
    expect(() => loadRegistryV2(m)).toThrow(/commit template/)
  })
})
