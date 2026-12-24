// The state regions the covenants keep, encoded as the compiler's field prolog encodes them.
// There is one explicit data push per field, so a 1-byte field is `01 xx` and a 32-byte field
// `20 …`.

import { concat, equal, lessThan } from './bytes.js'

export const STATUS_ACTIVE = 0x02
export const DEED_STATE_LEN = 103
export const GAP_STATE_LEN = 117

/** The KCC-2 owner schemes a deed can carry, by scheme byte. */
export const OwnerType = {
  /** A 32-byte x-only schnorr public key. The address is its `kaspa:q…` form. */
  Pubkey: 0x00,
  /** A P2SH script-hash. The address is its `kaspa:p…` form. */
  ScriptHash: 0x03,
  /** A KIP-20 covenant id. Another covenant owns the deed, and the deed has no address. */
  CovenantId: 0x04,
  /**
   * An ECDSA key with odd y, stored as its x. The address carries the SEC1 `0x03` prefix. The
   * two p2pk-ecdsa bytes are the `0x05`/`0x06` proposed to KCC-2 in kaspanet/kccs#23, with bit 7
   * set. Bit 7 marks the half KCC-2 keeps for a convention's own schemes. The low bit is the
   * y-parity.
   */
  P2pkEcdsaOdd: 0x85,
  /** An ECDSA key with even y, stored as its x. The address carries the SEC1 `0x02` prefix. */
  P2pkEcdsaEven: 0x86,
} as const

export type OwnerTypeByte = (typeof OwnerType)[keyof typeof OwnerType]

export function isOwnerType(b: number): b is OwnerTypeByte {
  return Object.values(OwnerType).includes(b as OwnerTypeByte)
}

/**
 * Whether approval under a scheme needs a transaction signature. Such a scheme's payload is a
 * public key, and that is the one payload a client can test against the curve. A script hash and
 * a covenant id commit to a preimage nobody here can know.
 *
 * This list is the only one. A scheme named nowhere here takes no curve test, so name a new
 * scheme here in the same change that adds it to {@link OwnerType}.
 */
export function isSpenderType(ownerType: number): boolean {
  return ownerType === OwnerType.Pubkey || ownerType === OwnerType.P2pkEcdsaEven || ownerType === OwnerType.P2pkEcdsaOdd
}

function pushByte(b: number): Uint8Array {
  return new Uint8Array([0x01, b])
}

export function push32(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== 32) throw new TypeError(`expected 32 bytes, got ${bytes.length}`)
  return concat(new Uint8Array([0x20]), bytes)
}

/** An ACTIVE deed's state: status, key, owner scheme, owner payload, padded name. */
export function encodeActiveDeedState(
  key: Uint8Array,
  ownerType: number,
  owner: Uint8Array,
  name: Uint8Array
): Uint8Array {
  return concat(pushByte(STATUS_ACTIVE), push32(key), pushByte(ownerType), push32(owner), push32(name))
}

/**
 * A gap: the open interval `(lo, hi)` of unregistered keyspace, the root and the length of the list
 * of names that the migration moves in, and the index of the next name to move.
 */
export interface GapState {
  lo: Uint8Array
  hi: Uint8Array
  root: Uint8Array
  count: number
  next: number
}

/** An int field: an 8-byte little-endian push. */
function pushInt(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`expected a non-negative safe integer, got ${n}`)
  const out = new Uint8Array(9)
  out[0] = 0x08
  new DataView(out.buffer).setBigUint64(1, BigInt(n), true)
  return out
}

export function encodeGapState(gap: GapState): Uint8Array {
  return concat(push32(gap.lo), push32(gap.hi), push32(gap.root), pushInt(gap.count), pushInt(gap.next))
}

/** Whether a gap holds a name that the migration did not move yet. No release can merge such a gap. */
export function isFrontier(gap: GapState): boolean {
  return gap.next < gap.count
}

/** Whether a registration can split a gap, once the chain is past `open_daa`. */
export function isOpen(gap: GapState): boolean {
  return !equal(gap.root, new Uint8Array(32)) && gap.next === gap.count
}

/** Whether a key lies strictly inside a gap. */
export function gapContains(gap: GapState, key: Uint8Array): boolean {
  return lessThan(gap.lo, key) && lessThan(key, gap.hi)
}
