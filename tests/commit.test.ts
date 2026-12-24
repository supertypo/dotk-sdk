import { describe, expect, it } from 'vitest'
import { fromHex, toHex } from '../src/bytes.js'
import { CARD_VALUE, cardScriptPublicKey, cardState, recordsOf } from '../src/cards.js'
import { MAX_FUNDER_SPK_LEN, cardHash, commitment, decodeCommitPayload, encodeCommitPayload } from '../src/commit.js'
import { InvalidNameError } from '../src/errors.js'
import { keyBytesOf } from '../src/names.js'
import { vectors } from './vectors.js'

// `deployments.test.ts` replays the commitment, the state, the address and the payload of every
// commit in the corpus.

const zero = new Uint8Array(32)
const funderSpk = Uint8Array.of(0, 0, 0x51)

it('hashes the card that a register mints as the corpus does', () => {
  const carrying = vectors.commit.filter((c) => c.card !== undefined)
  expect(carrying.length).toBeGreaterThan(0)
  for (const c of carrying) {
    const { blob, spenderType, spender } = c.card!
    const state = cardState(keyBytesOf(c.name), recordsOf(fromHex(blob)), spenderType, fromHex(spender))
    expect(toHex(cardHash(Uint8Array.of(0, 0, ...cardScriptPublicKey(state)), CARD_VALUE))).toBe(c.cardHash)
  }
})

it('commits to no name, owner scheme or funder that a register cannot reveal', () => {
  expect(() => commitment('-a', 0, zero, funderSpk, zero, zero)).toThrow(InvalidNameError)
  expect(() => commitment('a', 7, zero, funderSpk, zero, zero)).toThrow(/unknown owner scheme/)
  expect(() => commitment('a', 0, zero, new Uint8Array(0), zero, zero)).toThrow(/1 to 75/)
  expect(() => commitment('a', 0, zero, new Uint8Array(MAX_FUNDER_SPK_LEN + 1), zero, zero)).toThrow(/1 to 75/)
  expect(() => commitment('a', 0, zero, funderSpk, zero, new Uint8Array(31))).toThrow(/32 bytes each/)
})

describe('the commit payload', () => {
  it('reads as null without the magic, and is refused where it is malformed after it', () => {
    expect(decodeCommitPayload(Uint8Array.of(1, 2, 3, 4, 5))).toBeNull()
    const good = encodeCommitPayload({ commitment: zero, funderSpk })
    expect(() => decodeCommitPayload(Uint8Array.of(...good, 0))).toThrow(/bytes, expected/)
    expect(() => decodeCommitPayload(good.slice(0, 20))).toThrow(/truncated/)
    expect(() => decodeCommitPayload(Uint8Array.of(...good.slice(0, 4), 2, ...good.slice(5)))).toThrow(/version 2/)
  })
})
