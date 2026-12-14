// The new registry: the gap, deed and commit templates that a migrated deployment runs, and the
// pure derivations around them. A network can carry the old registry and the new one at once, and
// the switchover rule decides which one answers.

import { concat, equal, fromHex, lessThan, utf8 } from './bytes.js'
import { ConfigError } from './errors.js'
import { blake3 } from './hash.js'
import { type AbiArtifact, type AbiContract, prefixFor } from './manifest.js'
import { keyBytesOf, validate } from './names.js'
import { OwnerType, isOwnerType } from './state.js'
import { Template } from './template.js'

/** The lowest key, the `lo` of the first gap. */
export const KEY_MIN: Uint8Array = new Uint8Array(32)

/** The highest key, the `hi` of the top gap. */
export const KEY_MAX: Uint8Array = new Uint8Array(32).fill(0xff)

const ZERO32 = new Uint8Array(32)

/**
 * How long before `cutoff_daa` this package stops building a `split` on the old registry, in
 * DAA. Every honest registration can then still activate before the cutoff.
 */
export const SPLIT_STOP_DAA = 18_000

/**
 * How long before `cutoff_daa` this package stops building any transaction on the old registry,
 * in DAA. A transaction that waits ten minutes on a wallet prompt still lands before the cutoff.
 */
export const OLD_STOP_DAA = 6_000

/** The largest migration list a proof can reach. */
export const MAX_MIGRATION_LEAVES = 1 << 16

/** The longest funder script that a commit payload carries. */
export const MAX_FUNDER_SPK_LEN = 75

export const GAP_STATE_LEN_V2 = 117
export const COMMIT_STATE_LEN = 99

/** The new registry's constants, in sompi and DAA, as the covenants were compiled with them. */
export interface ParamsV2 {
  devfund_spk: string
  /** The script that alone can set the migration root and seal the old registry's names into it. */
  migration_authority_spk: string
  /** The old registry's covenant id. */
  predecessor: string
  fee_1ch: number
  fee_2ch: number
  fee_3ch: number
  fee_4ch: number
  fee_5plus: number
  bond: number
  gap_value: number
  /** The value that a commit locks until its register or its refund spends it. */
  commit_stake: number
  /** The most that a commit refund can pay as its fee. */
  refund_fee: number
  /** How long a commit waits before a register can spend it, in DAA. */
  t_commit: number
  /** The DAA score from which the old registry accepts nothing. */
  cutoff_daa: number
  review_daa: number
  /** The DAA score from which a public registration can split a gap of the new registry. */
  open_daa: number
}

/** A deployment manifest of the new registry, in the subset that a client reads. */
export interface ManifestV2 {
  version: number
  network: string
  registryCovenantId: string
  gapTemplateHash: string
  deedTemplateHash: string
  commitTemplateHash: string
  params: ParamsV2
  gapAbi: { contracts: { DotkGap: AbiArtifact } }
  deedAbi: { contracts: { DotkDeed: AbiArtifact } }
  commitAbi: { contracts: { DotkCommit: AbiArtifact } }
}

/** The new registry as a client works with it. */
export interface RegistryV2 {
  network: string
  prefix: string
  registryCovenantId: string
  params: ParamsV2
  deed: Template
  gap: Template
  commit: Template
  deedAbi: AbiContract
  gapAbi: AbiContract
  commitAbi: AbiContract
}

/** The manifest shapes of the new registry that this package reads. */
export const MANIFEST_VERSIONS_V2: readonly number[] = [7]

const HEX32 = /^[0-9a-f]{64}$/
const MIN_OUTPUT_VALUE = 20_000_000
const MAX_PARAM_VALUE = 1_000_000_000_000
const MAX_REFUND_FEE = 100_000_000
const MAX_RELATIVE_DAA = 0xffff_ffff
const LOCK_TIME_THRESHOLD = 500_000_000_000

function checkParams(p: ParamsV2): void {
  for (const label of ['devfund_spk', 'migration_authority_spk'] as const) {
    if (typeof p[label] !== 'string' || p[label].length === 0 || !/^([0-9a-f]{2})+$/.test(p[label]))
      throw new ConfigError(`the manifest's ${label} is not a script`)
  }
  if (typeof p.predecessor !== 'string' || !HEX32.test(p.predecessor))
    throw new ConfigError("the manifest's predecessor is not a covenant id")
  const int = (label: keyof ParamsV2, low: number, high: number): void => {
    const v = p[label]
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < low || v > high)
      throw new ConfigError(`the manifest's ${label} is ${String(v)}, outside ${low} to ${high}`)
  }
  for (const label of [
    'bond',
    'gap_value',
    'commit_stake',
    'fee_1ch',
    'fee_2ch',
    'fee_3ch',
    'fee_4ch',
    'fee_5plus',
  ] as const)
    int(label, MIN_OUTPUT_VALUE, MAX_PARAM_VALUE)
  int('refund_fee', 0, MAX_REFUND_FEE)
  int('t_commit', 0, MAX_RELATIVE_DAA)
  int('review_daa', 0, MAX_RELATIVE_DAA)
  int('cutoff_daa', 0, LOCK_TIME_THRESHOLD - 1)
  int('open_daa', p.cutoff_daa, LOCK_TIME_THRESHOLD - 1)
}

/** Load a manifest of the new registry. A template that misses its pinned hash is refused. */
export function loadRegistryV2(manifest: ManifestV2): RegistryV2 {
  const given = manifest as Partial<Record<keyof ManifestV2, unknown>> & {
    params?: unknown
    gapAbi?: { contracts?: { DotkGap?: { compiled?: unknown } } }
    deedAbi?: { contracts?: { DotkDeed?: { compiled?: unknown } } }
    commitAbi?: { contracts?: { DotkCommit?: { compiled?: unknown } } }
  }
  if (!MANIFEST_VERSIONS_V2.includes(manifest.version))
    throw new ConfigError(
      `this package reads new-registry manifest versions ${MANIFEST_VERSIONS_V2.join(', ')}, and the one it was given is ${String(manifest.version)}`
    )
  if (typeof given.registryCovenantId !== 'string' || !HEX32.test(given.registryCovenantId))
    throw new ConfigError('the manifest carries no registry covenant id')
  if (typeof given.network !== 'string' || given.network.length === 0)
    throw new ConfigError('the manifest names no network')
  if (typeof given.params !== 'object' || given.params === null)
    throw new ConfigError('the manifest carries no deployment params')
  checkParams(manifest.params)
  if (manifest.params.predecessor === manifest.registryCovenantId)
    throw new ConfigError('the manifest names itself as its predecessor')
  const parts: [string, unknown, unknown][] = [
    ['gap', given.gapAbi?.contracts?.DotkGap?.compiled, given.gapTemplateHash],
    ['deed', given.deedAbi?.contracts?.DotkDeed?.compiled, given.deedTemplateHash],
    ['commit', given.commitAbi?.contracts?.DotkCommit?.compiled, given.commitTemplateHash],
  ]
  for (const [which, compiled, hash] of parts) {
    if (!compiled) throw new ConfigError(`the manifest carries no compiled ${which} template`)
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash))
      throw new ConfigError(`the manifest carries no ${which} template hash`)
  }
  const template = (artifact: AbiArtifact, hash: string, which: string): Template => {
    try {
      return Template.fromArtifact(artifact.compiled, hash, which)
    } catch (e) {
      throw new ConfigError(
        `the manifest's ${which} template does not load: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e }
      )
    }
  }
  const gap = template(manifest.gapAbi.contracts.DotkGap, manifest.gapTemplateHash, 'gap')
  const deed = template(manifest.deedAbi.contracts.DotkDeed, manifest.deedTemplateHash, 'deed')
  const commit = template(manifest.commitAbi.contracts.DotkCommit, manifest.commitTemplateHash, 'commit')
  if (gap.stateLen !== GAP_STATE_LEN_V2 || commit.stateLen !== COMMIT_STATE_LEN)
    throw new ConfigError("the manifest's templates do not hold the new registry's state")
  return {
    network: manifest.network,
    prefix: prefixFor(manifest.network),
    registryCovenantId: manifest.registryCovenantId,
    params: manifest.params,
    gap,
    deed,
    commit,
    gapAbi: manifest.gapAbi.contracts.DotkGap as unknown as AbiContract,
    deedAbi: manifest.deedAbi.contracts.DotkDeed as unknown as AbiContract,
    commitAbi: manifest.commitAbi.contracts.DotkCommit as unknown as AbiContract,
  }
}

// ---- state ---------------------------------------------------------------------------------

/**
 * A gap of the new registry: the open interval `(lo, hi)`, the migration root, the number of
 * leaves in the migration list, and the index of the next leaf to migrate.
 */
export interface GapStateV2 {
  lo: Uint8Array
  hi: Uint8Array
  root: Uint8Array
  count: number
  next: number
}

function push32(bytes: Uint8Array, what: string): Uint8Array {
  if (bytes.length !== 32) throw new TypeError(`${what} must be 32 bytes, got ${bytes.length}`)
  return concat(Uint8Array.of(0x20), bytes)
}

/** An int field: an 8-byte little-endian push of a non-negative safe integer. */
function pushInt(n: number, what: string): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`${what} must be a non-negative safe integer`)
  const out = new Uint8Array(9)
  out[0] = 0x08
  new DataView(out.buffer).setBigUint64(1, BigInt(n), true)
  return out
}

function take32(bytes: Uint8Array, at: number, what: string): Uint8Array {
  if (bytes[at] !== 0x20) throw new TypeError(`${what} is not a 32-byte push`)
  return bytes.slice(at + 1, at + 33)
}

function takeInt(bytes: Uint8Array, at: number, what: string): number {
  if (bytes[at] !== 0x08) throw new TypeError(`${what} is not an 8-byte push`)
  const v = new DataView(bytes.buffer, bytes.byteOffset + at + 1, 8).getBigUint64(0, true)
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new TypeError(`${what} is out of range`)
  return Number(v)
}

export function encodeGapStateV2(gap: GapStateV2): Uint8Array {
  return concat(
    push32(gap.lo, 'lo'),
    push32(gap.hi, 'hi'),
    push32(gap.root, 'root'),
    pushInt(gap.count, 'count'),
    pushInt(gap.next, 'next')
  )
}

/** Decode a gap state. Every push opcode is checked, because the bytes come from outside. */
export function decodeGapStateV2(bytes: Uint8Array): GapStateV2 {
  if (bytes.length !== GAP_STATE_LEN_V2)
    throw new TypeError(`gap state must be ${GAP_STATE_LEN_V2} bytes, got ${bytes.length}`)
  return {
    lo: take32(bytes, 0, 'lo'),
    hi: take32(bytes, 33, 'hi'),
    root: take32(bytes, 66, 'root'),
    count: takeInt(bytes, 99, 'count'),
    next: takeInt(bytes, 108, 'next'),
  }
}

/** Whether a gap holds a leaf that is not yet migrated. Only the migration authority spends it. */
export function isFrontier(gap: GapStateV2): boolean {
  return gap.next < gap.count
}

/** Whether a public registration can split a gap, once the chain is past `open_daa`. */
export function isOpen(gap: GapStateV2): boolean {
  return !equal(gap.root, ZERO32) && gap.next === gap.count
}

/** Whether a key lies strictly inside a gap. */
export function gapContains(gap: GapStateV2, key: Uint8Array): boolean {
  return lessThan(gap.lo, key) && lessThan(key, gap.hi)
}

/** What a commit locks: the commitment, `blake3(funderSpk)` and the registry it is for. */
export interface CommitState {
  commitment: Uint8Array
  funder: Uint8Array
  registry: Uint8Array
}

export function encodeCommitState(state: CommitState): Uint8Array {
  return concat(
    push32(state.commitment, 'commitment'),
    push32(state.funder, 'funder'),
    push32(state.registry, 'registry')
  )
}

export function decodeCommitState(bytes: Uint8Array): CommitState {
  if (bytes.length !== COMMIT_STATE_LEN)
    throw new TypeError(`commit state must be ${COMMIT_STATE_LEN} bytes, got ${bytes.length}`)
  return {
    commitment: take32(bytes, 0, 'commitment'),
    funder: take32(bytes, 33, 'funder'),
    registry: take32(bytes, 66, 'registry'),
  }
}

// ---- the switchover ------------------------------------------------------------------------

/**
 * The switchover rule. It holds when `top` is the top gap of the new registry, the chain is past
 * `open_daa`, the gap holds a root and a count, and no leaf is left to migrate. From then on the
 * new registry is the only one.
 */
export function switched(params: ParamsV2, top: GapStateV2, virtualDaa: number): boolean {
  return (
    equal(top.hi, KEY_MAX) &&
    virtualDaa >= params.open_daa &&
    !equal(top.root, ZERO32) &&
    top.count > 0 &&
    top.next === top.count
  )
}

/** What this package builds at a DAA score. */
export interface Phase {
  /** A `split` on the old registry. */
  splitOpen: boolean
  /** Any transaction on the old registry. */
  oldOpen: boolean
  /** The chain is past `open_daa`. */
  opened: boolean
}

export function phase(params: ParamsV2, virtualDaa: number): Phase {
  return {
    splitOpen: virtualDaa + SPLIT_STOP_DAA < params.cutoff_daa,
    oldOpen: virtualDaa + OLD_STOP_DAA < params.cutoff_daa,
    opened: virtualDaa >= params.open_daa,
  }
}

// ---- the commit ----------------------------------------------------------------------------

const COMMIT_DOMAIN = utf8.encode('dotk.name/commit')

/** The magic that opens a commit's payload. */
export const COMMIT_MAGIC = utf8.encode('dotc')
export const COMMIT_PAYLOAD_VERSION = 1

/**
 * The versioned script public key that pays an owner, or null for a covenant id. A register
 * mints a card only when its funder pays from this script.
 */
export function ownerScriptPublicKey(ownerType: number, owner: Uint8Array): Uint8Array | null {
  if (owner.length !== 32) throw new TypeError('owner must be 32 bytes')
  const version = Uint8Array.of(0, 0)
  switch (ownerType) {
    case OwnerType.Pubkey:
      return concat(version, Uint8Array.of(0x20), owner, Uint8Array.of(0xac))
    case OwnerType.P2pkEcdsaEven:
    case OwnerType.P2pkEcdsaOdd:
      return concat(version, Uint8Array.of(0x21, 0x02 | (ownerType & 1)), owner, Uint8Array.of(0xab))
    case OwnerType.ScriptHash:
      return concat(version, Uint8Array.of(0xaa, 0x20), owner, Uint8Array.of(0x87))
    case OwnerType.CovenantId:
      return null
    default:
      throw new TypeError(`unknown owner scheme ${ownerType}`)
  }
}

function funderScript(funderSpk: Uint8Array): Uint8Array {
  if (funderSpk.length === 0 || funderSpk.length > MAX_FUNDER_SPK_LEN)
    throw new TypeError(`a funder script is 1 to ${MAX_FUNDER_SPK_LEN} bytes, got ${funderSpk.length}`)
  return funderSpk
}

/**
 * `blake3("dotk.name/commit" ‖ name ‖ ownerType ‖ owner ‖ funderSpk ‖ cardHash ‖ salt)`, the value
 * that a commit locks and its register reveals. `funderSpk` is versioned.
 */
export function commitment(
  name: string,
  ownerType: number,
  owner: Uint8Array,
  funderSpk: Uint8Array,
  cardHash: Uint8Array,
  salt: Uint8Array
): Uint8Array {
  validate(name)
  if (!isOwnerType(ownerType)) throw new TypeError(`unknown owner scheme ${ownerType}`)
  if (owner.length !== 32 || cardHash.length !== 32 || salt.length !== 32)
    throw new TypeError('owner, cardHash and salt are 32 bytes each')
  return blake3(
    concat(COMMIT_DOMAIN, utf8.encode(name), Uint8Array.of(ownerType), owner, funderScript(funderSpk), cardHash, salt)
  )
}

/** `blake3(funderSpk)`, the commit's record of who funds it. */
export function funderHash(funderSpk: Uint8Array): Uint8Array {
  return blake3(funderScript(funderSpk))
}

/**
 * `blake3(versioned spk ‖ value as 8 bytes little-endian)` of the card output that a register
 * mints. A register without a card commits to 32 zero bytes instead.
 */
export function cardHash(versionedSpk: Uint8Array, value: number): Uint8Array {
  const le = new Uint8Array(8)
  new DataView(le.buffer).setBigUint64(0, BigInt(value), true)
  return blake3(concat(versionedSpk, le))
}

/** The commitment and the funder script. Any wallet rebuilds the commit's address from these. */
export interface CommitPayload {
  commitment: Uint8Array
  funderSpk: Uint8Array
}

/** `"dotc" ‖ version ‖ commitment ‖ len8(funderSpk) ‖ funderSpk`. */
export function encodeCommitPayload(payload: CommitPayload): Uint8Array {
  const spk = funderScript(payload.funderSpk)
  if (payload.commitment.length !== 32) throw new TypeError('commitment must be 32 bytes')
  return concat(COMMIT_MAGIC, Uint8Array.of(COMMIT_PAYLOAD_VERSION), payload.commitment, Uint8Array.of(spk.length), spk)
}

/** Null without the commit magic. A malformed payload after the magic throws. */
export function decodeCommitPayload(payload: Uint8Array): CommitPayload | null {
  if (payload.length < 5 || !equal(payload.subarray(0, 4), COMMIT_MAGIC)) return null
  if (payload[4] !== COMMIT_PAYLOAD_VERSION)
    throw new TypeError(`commit payload version ${payload[4]} is not ${COMMIT_PAYLOAD_VERSION}`)
  if (payload.length < 38) throw new TypeError('commit payload truncated')
  const len = payload[37]!
  if (len === 0 || len > MAX_FUNDER_SPK_LEN)
    throw new TypeError(`a funder script is 1 to ${MAX_FUNDER_SPK_LEN} bytes, got ${len}`)
  if (payload.length !== 38 + len)
    throw new TypeError(`commit payload is ${payload.length} bytes, expected ${38 + len}`)
  return { commitment: payload.slice(5, 37), funderSpk: payload.slice(38) }
}

// ---- the migration list --------------------------------------------------------------------

/** One name of the old registry, as the migration list seals it into the new one. */
export interface MigrationLeaf {
  name: string
  ownerType: number
  owner: Uint8Array
}

/** `key ‖ len8(name) ‖ name ‖ ownerType ‖ owner`. */
export function encodeLeaf(leaf: MigrationLeaf): Uint8Array {
  validate(leaf.name)
  if (!isOwnerType(leaf.ownerType) || leaf.ownerType === OwnerType.CovenantId)
    throw new TypeError(`a migrated name never goes to owner scheme ${leaf.ownerType}`)
  if (leaf.owner.length !== 32 || equal(leaf.owner, ZERO32)) throw new TypeError('a leaf owner is 32 non-zero bytes')
  const name = utf8.encode(leaf.name)
  return concat(keyBytesOf(leaf.name), Uint8Array.of(name.length), name, Uint8Array.of(leaf.ownerType), leaf.owner)
}

/** `blake3(0x00 ‖ leaf)`. */
export function leafHash(leaf: Uint8Array): Uint8Array {
  return blake3(concat(Uint8Array.of(0), leaf))
}

/** `blake3(0x01 ‖ left ‖ right)`. A node never passes for a leaf. */
export function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return blake3(concat(Uint8Array.of(1), left, right))
}

/** `ceil(log2 count)`, the number of siblings in every proof of a list of `count` leaves. */
export function migrationDepth(count: number): number {
  let depth = 0
  while (2 ** depth < count) depth++
  return depth
}

function levels(leaves: readonly MigrationLeaf[]): Uint8Array[][] {
  if (leaves.length === 0) throw new TypeError('an empty list has no root')
  if (leaves.length > MAX_MIGRATION_LEAVES)
    throw new TypeError(`${leaves.length} leaves is more than the ${MAX_MIGRATION_LEAVES} a proof can reach`)
  const keys = leaves.map((l) => keyBytesOf(l.name))
  for (let i = 1; i < keys.length; i++)
    if (!lessThan(keys[i - 1]!, keys[i]!)) throw new TypeError('the leaves are not in strict key order')
  let level = leaves.map((l) => leafHash(encodeLeaf(l)))
  const width = 2 ** migrationDepth(leaves.length)
  while (level.length < width) level.push(ZERO32)
  const out = [level]
  while (level.length > 1) {
    const up: Uint8Array[] = []
    for (let i = 0; i < level.length; i += 2) up.push(nodeHash(level[i]!, level[i + 1]!))
    out.push(up)
    level = up
  }
  return out
}

/** The root of a list in strict key order. The list pads to a power of two with zero hashes. */
export function migrationRoot(leaves: readonly MigrationLeaf[]): Uint8Array {
  const all = levels(leaves)
  return all[all.length - 1]![0]!
}

/** The siblings from the leaf up, as `migrate` takes them. */
export function migrationProof(leaves: readonly MigrationLeaf[], index: number): Uint8Array {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length)
    throw new TypeError(`no leaf ${index} in a list of ${leaves.length}`)
  const all = levels(leaves)
  const out: Uint8Array[] = []
  let i = index
  for (const level of all.slice(0, -1)) {
    out.push(level[i ^ 1]!)
    i = Math.floor(i / 2)
  }
  return concat(...out)
}

/** The covenant's check: a proof of exactly `migrationDepth(count)` siblings for `leaf` at `index`. */
export function verifyMigrationProof(
  root: Uint8Array,
  count: number,
  index: number,
  leaf: Uint8Array,
  proof: Uint8Array
): boolean {
  if (
    !Number.isInteger(count) ||
    !Number.isInteger(index) ||
    count <= 0 ||
    count > MAX_MIGRATION_LEAVES ||
    index < 0 ||
    index >= count ||
    proof.length !== 32 * migrationDepth(count)
  )
    return false
  let node = leafHash(leaf)
  let i = index
  for (let at = 0; at < proof.length; at += 32) {
    const sibling = proof.subarray(at, at + 32)
    node = i % 2 === 0 ? nodeHash(node, sibling) : nodeHash(sibling, node)
    i = Math.floor(i / 2)
  }
  return equal(node, root)
}

/** The deployment's devfund script, versioned, as a register's fee output pays it. */
export function devfundScriptPublicKey(params: ParamsV2): Uint8Array {
  return concat(Uint8Array.of(0, 0), fromHex(params.devfund_spk, 'devfund_spk'))
}
