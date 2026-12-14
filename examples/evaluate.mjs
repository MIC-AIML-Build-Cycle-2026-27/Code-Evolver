import { performance } from 'node:perf_hooks'
import { makeFixture } from './fixture.mjs'
import { readSnapshot } from '../src/snapshot.mjs'
import { buildIndex, retrieve } from '../src/retrieval.mjs'
import { packEvidence } from '../src/generation.mjs'

// These are synthetic diagnostics. A location is covered if the selected span contains its line.
const cases = [
  ['base-default', 'base', 'What is the base loadConfig TTL?', [['packages/config/config.ts', 2]]],
  ['head-signature', 'head', 'What parameter did loadConfig require?', [['packages/config/config.ts', 2]]],
  ['barrel-alias', 'base', 'Where does readSettings come from?', [['packages/config/index.ts', 1], ['packages/config/config.ts', 1]]],
  ['caller-contract', 'head', 'What does the readSettings call need in main?', [['packages/web/main.ts', 2], ['packages/config/config.ts', 2]]],
  ['metrics-same-name', 'head', 'What sampleRate does the metrics loadConfig use?', [['packages/metrics/load.ts', 2]]],
  ['derived-interval', 'base', 'How is warmInterval calculated?', [['packages/web/warm.ts', 2], ['packages/web/cache.ts', 2]]],
  ['test-usage', 'head', 'Where does integrationTarget get its path?', [['packages/web/web.test.ts', 2], ['packages/web/main.ts', 2]]],
  ['docs-expiry', 'head', 'Where do the cache docs mention expiration?', [['docs/cache.md', 2]]],
  ['accented-literal', 'head', 'What is Observabilité?', [['packages/metrics/report.ts', 1]]],
  ['present-doc', 'base', 'Find staleMarkerPigeon.', [['docs/legacy.md', 2]]],
  ['deleted-doc', 'head', 'Find staleMarkerPigeon.', []],
  ['no-match', 'head', 'quartzxylophonemicroscopic', []],
  ['csv-helper', 'head', 'How does splitRow separate fields?', [['packages/shared/csv.ts', 1]]],
  ['ttl-flow', 'base', 'Where does cacheSeconds come from?', [['packages/web/cache.ts', 2], ['packages/web/main.ts', 2]]],
  ['options-type', 'head', 'Where is ConfigOptions declared?', [['packages/config/config.ts', 1]]]
]
const fixture = makeFixture()
const limit = 6
const budget = 6000
try {
  const snapshots = {}
  for (const revision of ['base', 'head']) {
    const start = performance.now()
    const snapshot = readSnapshot(fixture.repo, fixture[revision])
    snapshots[revision] = { snapshot, index: await buildIndex(snapshot), indexMs: performance.now() - start }
  }
  const results = []
  for (const [method, graph] of [['keyword', false], ['keyword_and_compiler', true]]) {
    for (const [id, revision, question, expected] of cases) {
      const { snapshot, index } = snapshots[revision]
      const start = performance.now()
      const ranked = retrieve(index, question, { limit, graph }).ranked
      const packet = packEvidence('ask', question, index.chunks, ranked.map(item => item.id), budget, [], { head: snapshot.commit })
      const hits = expected.filter(([path, line]) => packet.evidence.some(item =>
        item.path === path && item.startLine <= line && item.endLine >= line))
      results.push({
        method, id, revision, commit: snapshot.commit, expected: expected.length, found: hits.length,
        noEvidence: !packet.evidence.length, wrongRevision: packet.evidence.filter(item => item.commit !== snapshot.commit).length,
        promptBytes: packet.promptBytes, elapsedMs: performance.now() - start,
        selected: packet.evidence.map(({ path, startLine, endLine }) => ({ path, startLine, endLine }))
      })
    }
  }
  const summary = ['keyword', 'keyword_and_compiler'].map(method => {
    const rows = results.filter(row => row.method === method)
    const answerable = rows.filter(row => row.expected)
    return {
      method,
      answerable: answerable.length,
      allEvidenceFound: answerable.filter(row => row.expected === row.found).length,
      expectedLocations: answerable.reduce((sum, row) => sum + row.expected, 0),
      foundLocations: answerable.reduce((sum, row) => sum + row.found, 0),
      emptyOnUnanswerable: rows.filter(row => !row.expected && row.noEvidence).length,
      wrongRevision: rows.reduce((sum, row) => sum + row.wrongRevision, 0)
    }
  })
  process.stdout.write(JSON.stringify({
    study: 'synthetic fixture retrieval', node: process.version, limit, promptBudgetBytes: budget,
    indexMs: Object.fromEntries(Object.entries(snapshots).map(([name, data]) => [name, data.indexMs])),
    summary, results
  }, null, 2) + '\n')
} finally {
  fixture.cleanup()
}
