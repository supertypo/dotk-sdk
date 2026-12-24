// Refuse to publish a tarball that bundles another registry than the deployed one, because such a
// package raises RegistryMismatchError on every call while its whole suite passes.
//
// `DOTK_SDK_MANIFESTS` names the directory of tracked deployment manifests, one
// `genesis.v2.<network>.json` per deployed registry. Where it is unset, the gate says so and
// passes, so a clone can pack a tarball of its own. `--strict`, which `prepublishOnly` passes,
// refuses to run without it.
//
// The list of what ships comes from the imports of src/deployments.ts, never from what a build
// left under generated/.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('..', import.meta.url))
const manifests = process.env.DOTK_SDK_MANIFESTS ?? null

function refuse(why) {
  console.error(`sdk: ${why}`)
  process.exit(1)
}

/** The registry that a manifest, or a module written from one, declares. Null where there is none. */
function covenantIdIn(path) {
  try {
    return /"registryCovenantId"\s*:\s*"([0-9a-f]{64})"/.exec(readFileSync(path, 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}

if (manifests === null) {
  const unset = 'DOTK_SDK_MANIFESTS is unset, so nothing compares the bundled registries to the deployed ones'
  if (process.argv.includes('--strict')) refuse(unset)
  console.warn(`sdk: ${unset}`)
}

const listing = readFileSync(join(here, 'src/deployments.ts'), 'utf8')
const networks = [...listing.matchAll(/^import .+ from '\.\/generated\/([^/]+)\/genesis\.js'$/gm)].map((m) => m[1])
if (networks.length === 0) refuse('src/deployments.ts imports no manifest, so this package addresses no registry')

const failures = []
for (const network of networks) {
  const bundled = covenantIdIn(join(here, `src/generated/${network}/genesis.ts`))
  if (bundled === null) failures.push(`src/generated/${network}/genesis.ts names no registry`)
  else if (manifests !== null && covenantIdIn(join(manifests, `genesis.v2.${network}.json`)) !== bundled)
    failures.push(`${network}: no tracked genesis.v2.${network}.json carries the bundled registry ${bundled}`)
  else console.log(`sdk: ${network} carries registry ${bundled}`)
}

for (const file of manifests === null ? [] : readdirSync(manifests)) {
  const network = /^genesis\.v2\.([^.]+)\.json$/.exec(file)?.[1]
  if (network && !networks.includes(network))
    failures.push(`src/deployments.ts does not import the registry of ${file}`)
}

if (failures.length > 0) refuse(failures.join('; '))
