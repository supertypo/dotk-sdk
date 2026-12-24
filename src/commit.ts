// The commit of a registration. It locks a stake behind a salted commitment, and the register that
// spends it reveals what the commitment hides.

import { concat, equal, utf8 } from './bytes.js'
import { blake3 } from './hash.js'
import { validate } from './names.js'
import { isOwnerType, push32 } from './state.js'

export const COMMIT_STATE_LEN = 99

/** The longest funder script that a commit payload carries. */
export const MAX_FUNDER_SPK_LEN = 75

/** What a commit locks: the commitment, `blake3(funderSpk)` and the registry it is for. */
export interface CommitState {
  commitment: Uint8Array
  funder: Uint8Array
  registry: Uint8Array
}

export function encodeCommitState(state: CommitState): Uint8Array {
  return concat(push32(state.commitment), push32(state.funder), push32(state.registry))
}

const COMMIT_DOMAIN = utf8.encode('dotk.name/commit')

/** The magic that opens a commit's payload. */
export const COMMIT_MAGIC = utf8.encode('dotc')
export const COMMIT_PAYLOAD_VERSION = 1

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
