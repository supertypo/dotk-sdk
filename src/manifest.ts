import { type NetworkPrefix } from './bech32.js'
import { COMMIT_STATE_LEN } from './commit.js'
import { ConfigError } from './errors.js'
import { DEED_STATE_LEN, GAP_STATE_LEN } from './state.js'
import { type CompiledArtifact, Template } from './template.js'

/** A parameter type, as the ABI artifact spells it. */
export type AbiType =
  | { kind: 'int' | 'temporal' | 'bool' | 'byte' | 'bytes' | 'text' | 'pubkey' | 'sig' | 'datasig' }
  | { kind: 'fixed_bytes'; len: number }
  | { kind: 'fixed_array'; item: AbiType; len: number }
  | { kind: 'dynamic_array'; item: AbiType }
  | { kind: 'struct'; name: string }

/**
 * One entrypoint as the deployment declares it. `dispatch_tag` is
 * `blake3("name(argtypes)")[0:4]`, frozen with the templates, because an entrypoint's name and
 * argument types are part of what a deployed UTXO's spend path commits to. This package reads it
 * from here and never recomputes it.
 */
export interface AbiEntry {
  dispatch_tag: string
  params: { name: string; type: AbiType }[]
}

/** One covenant's ABI: its entrypoints and the bytecode they are spent against. */
export interface AbiContract {
  entries: Record<string, AbiEntry>
  compiled: CompiledArtifact
}

/**
 * The same artifact as the generated manifest module types it. The generator writes a plain
 * object literal, so `kind` infers as `string` and {@link AbiType} cannot describe it.
 * `loadRegistry` narrows it once.
 */
export interface AbiArtifact {
  entries: Record<string, { dispatch_tag: string; params: { name: string; type: { kind: string } }[] }>
  compiled: CompiledArtifact
}

/**
 * The deployment's constants, in sompi and DAA, as the covenants were compiled with them.
 *
 * The compiler bakes these into the template bytes, so a deployment with different values is a
 * different registry with different template hashes. The `fee_*` fields are the registration fee
 * by the name's byte length.
 */
export interface Params {
  devfund_spk: string
  /** The script that alone can move the names of the predecessor in. */
  migration_authority_spk: string
  /** The covenant id of the registry whose names this one took over. A history can name it. */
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
  /** The DAA score from which the predecessor accepts nothing. */
  cutoff_daa: number
  review_daa: number
  /** The DAA score from which the registry accepts registrations. */
  open_daa: number
}

/**
 * The subset of a deployment manifest (`genesis.json`) a client needs. It holds the
 * registry's identity, its constants and the three covenant templates, each pinned by
 * its hash.
 */
export interface Manifest {
  /** The manifest's shape. {@link MANIFEST_VERSION} is the one this package reads. */
  version: number
  network: string
  registryCovenantId: string
  gapTemplateHash: string
  deedTemplateHash: string
  commitTemplateHash: string
  params: Params
  gapAbi: { contracts: { DotkGap: AbiArtifact } }
  deedAbi: { contracts: { DotkDeed: AbiArtifact } }
  commitAbi: { contracts: { DotkCommit: AbiArtifact } }
}

/** A registry as a client works with it. `prefix` is the bech32 address prefix of its network. */
export interface Registry {
  network: string
  prefix: string
  registryCovenantId: string
  params: Params
  deed: Template
  gap: Template
  commit: Template
  /** The deed covenant's entrypoints, for a client building a spend of one. */
  deedAbi: AbiContract
  /** The gap covenant's entrypoints, for the same reason. */
  gapAbi: AbiContract
  commitAbi: AbiContract
}

/** The bech32 prefix of a Kaspa network id, as a node or a manifest names the network. */
export function prefixFor(network: string): NetworkPrefix {
  if (network === 'mainnet') return 'kaspa'
  if (network === 'testnet' || network.startsWith('testnet-')) return 'kaspatest'
  if (network === 'simnet') return 'kaspasim'
  if (network === 'devnet') return 'kaspadev'
  throw new ConfigError(`unknown network ${network}`)
}

/** The registration fee for a name, by its length in bytes on the chain. */
export function feeForName(params: Params, name: string): number {
  const bytes = new TextEncoder().encode(name).length
  if (bytes <= 1) return params.fee_1ch
  if (bytes === 2) return params.fee_2ch
  if (bytes === 3) return params.fee_3ch
  if (bytes === 4) return params.fee_4ch
  return params.fee_5plus
}

/**
 * The manifest shape this package writes its bundled deployments in.
 *
 * `DotkOptions.genesis` lets a caller hand in another deployment's manifest, so this
 * package checks the shape a manifest declares. A document written to a later shape otherwise
 * parses as far as it happens to, and derives a wrong address instead of refusing.
 */
export const MANIFEST_VERSION = 7

const HEX32 = /^[0-9a-f]{64}$/
const MIN_OUTPUT_VALUE = 20_000_000
const MAX_PARAM_VALUE = 1_000_000_000_000
const MAX_REFUND_FEE = 100_000_000
const MAX_RELATIVE_DAA = 0xffff_ffff
const LOCK_TIME_THRESHOLD = 500_000_000_000

/** Refuse params that a covenant cannot carry, because an amount to sign comes straight from them. */
function checkParams(p: Params): void {
  for (const label of ['devfund_spk', 'migration_authority_spk'] as const) {
    if (typeof p[label] !== 'string' || !/^([0-9a-f]{2})+$/.test(p[label]))
      throw new ConfigError(`the manifest's ${label} is not a script`)
  }
  if (typeof p.predecessor !== 'string' || !HEX32.test(p.predecessor))
    throw new ConfigError("the manifest's predecessor is not a covenant id")
  const int = (label: keyof Params, low: number, high: number): void => {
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

export function loadRegistry(manifest: Manifest): Registry {
  // A manifest a caller hands in can miss any part, and a missing one must be a refusal rather
  // than a crash, because a crash names no cause. The reads below assume nothing the type says.
  const given = manifest as {
    network?: unknown
    registryCovenantId?: unknown
    params?: unknown
    deedAbi?: { contracts?: { DotkDeed?: AbiArtifact } }
    gapAbi?: { contracts?: { DotkGap?: AbiArtifact } }
    commitAbi?: { contracts?: { DotkCommit?: AbiArtifact } }
  }
  if (manifest.version !== MANIFEST_VERSION)
    throw new ConfigError(
      `this package reads manifest version ${MANIFEST_VERSION}, and the one it was given is ${String(manifest.version)}`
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
  // A template that does not load is refused by name too, whatever the loader threw.
  const template = (which: string, artifact: AbiArtifact | undefined, hash: unknown, stateLen: number): Template => {
    const compiled: unknown = artifact?.compiled
    if (!compiled) throw new ConfigError(`the manifest carries no compiled ${which} template`)
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash))
      throw new ConfigError(`the manifest carries no ${which} template hash`)
    let loaded: Template
    try {
      loaded = Template.fromArtifact(compiled as CompiledArtifact, hash, which)
    } catch (e) {
      throw new ConfigError(
        `the manifest's ${which} template does not load: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e }
      )
    }
    if (loaded.stateLen !== stateLen)
      throw new ConfigError(`the manifest's ${which} template holds ${loaded.stateLen} bytes of state, not ${stateLen}`)
    return loaded
  }
  return {
    network: manifest.network,
    prefix: prefixFor(manifest.network),
    registryCovenantId: manifest.registryCovenantId,
    params: manifest.params,
    deed: template('deed', given.deedAbi?.contracts?.DotkDeed, manifest.deedTemplateHash, DEED_STATE_LEN),
    gap: template('gap', given.gapAbi?.contracts?.DotkGap, manifest.gapTemplateHash, GAP_STATE_LEN),
    commit: template('commit', given.commitAbi?.contracts?.DotkCommit, manifest.commitTemplateHash, COMMIT_STATE_LEN),
    deedAbi: manifest.deedAbi.contracts.DotkDeed as unknown as AbiContract,
    gapAbi: manifest.gapAbi.contracts.DotkGap as unknown as AbiContract,
    commitAbi: manifest.commitAbi.contracts.DotkCommit as unknown as AbiContract,
  }
}
