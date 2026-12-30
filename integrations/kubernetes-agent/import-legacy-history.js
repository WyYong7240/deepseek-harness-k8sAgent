/** Offline import of a legacy Agent export under the same writer lock as the DSH Host. */
import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AnalysisStore } from './analysis-store.js'
import { importLegacyHistory } from './legacy-migration.js'

const [filename] = process.argv.slice(2)
const home = process.env.DSH_HOME?.trim()
if (!filename || process.argv.length !== 3 || !home || !isAbsolute(home)) {
  throw new Error('Set an absolute DSH_HOME and pass an exported JSON Lines file')
}

const root = join(home, 'kubernetes-agent')
mkdirSync(root, { recursive: true, mode: 0o700 })
const owner = new DatabaseSync(join(root, 'owner.sqlite'))
let store
try {
  owner.exec('BEGIN IMMEDIATE')
  store = new AnalysisStore(join(root, 'analysis.sqlite'))
  const counts = await importLegacyHistory(store, filename)
  process.stdout.write(`${JSON.stringify(counts)}\n`)
} finally {
  store?.close()
  owner.close()
}
