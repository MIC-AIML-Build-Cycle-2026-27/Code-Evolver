import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { makeFixture } from '../examples/fixture.mjs'
import { ask, doctor, explainImpact, CliError } from '../src/api.mjs'
import { answerSchema } from '../src/generation.mjs'
import { readSnapshot, readSpan } from '../src/snapshot.mjs'

let fixture
let base
before(() => {
  fixture = makeFixture()
  base = readSnapshot(fixture.repo, fixture.base)
})
after(() => fixture?.cleanup())

test('API ask returns pinned evidence without a model client', async () => {
  const result = await ask({
    repo: fixture.repo, ref: fixture.base, question: 'Where is loadConfig defined?', trace: true, limit: 6
  })
  assert.equal(result.operation, 'ask')
  assert.equal(result.schemaVersion, 1)
  assert.equal(result.answer.status, 'evidence_only')
  assert.ok(result.citations.length)
  assert.ok(result.citations.every(item => item.commit === fixture.base))
  for (const item of result.trace.evidence) {
    assert.equal(item.text, readSpan(base, item.path, item.startLine, item.endLine))
  }
  assert.equal(result.packet.promptBytes <= result.packet.budgetBytes, true)
})

test('API explainImpact accepts a parsed report object or a report path', async () => {
  const fromObject = await explainImpact({ repo: fixture.repo, report: fixture.report })
  assert.equal(fromObject.operation, 'explain-impact')
  assert.equal(fromObject.counts.confirmed_regression, 1)
  assert.equal(fromObject.counts.unverified, 1)
  assert.equal(fromObject.answer.status, 'evidence_only')
  const fromPath = await explainImpact({ repo: fixture.repo, reportPath: fixture.reportFile })
  assert.deepEqual(fromPath.revisions, fromObject.revisions)
  assert.deepEqual(fromPath.findings, fromObject.findings)
})

test('API ask accepts an injected client and resolves short labels to real evidence IDs', async () => {
  let seen
  const client = async (messages) => {
    const payload = JSON.parse(messages[1].content)
    const entry = payload.evidence.find(item => item.path === 'packages/config/config.ts')
    seen = { entryAlias: entry.id, payload }
    return {
      text: JSON.stringify({ status: 'answered', claims: [{ text: 'The config sets a TTL.', evidenceIds: [entry.id] }], gaps: [] }),
      usage: { promptTokens: 10, outputTokens: 5 }
    }
  }
  const result = await ask({
    repo: fixture.repo, ref: fixture.base, question: 'Where is loadConfig defined?', client, limit: 6
  })
  assert.equal(result.answer.status, 'answered')
  assert.equal(result.answer.usage.promptTokens, 10)
  assert.ok(seen.entryAlias.startsWith('e'))
  assert.ok(result.answer.claims[0].evidenceIds.length)
  assert.ok(!result.answer.claims[0].evidenceIds[0].startsWith('e'))
  assert.ok(result.citations.some(item => item.id === result.answer.claims[0].evidenceIds[0]))
})

test('API validates input instead of trusting callers', async () => {
  await assert.rejects(ask({ repo: fixture.repo, question: 'x', limit: 0 }), { code: 'INVALID_INPUT' })
  await assert.rejects(ask({ repo: '', question: 'x' }), { code: 'INVALID_INPUT' })
  await assert.rejects(ask({ repo: fixture.repo, question: 'x', tsconfig: '../tsconfig.json' }), { code: 'INVALID_INPUT' })
  await assert.rejects(explainImpact({ repo: fixture.repo }), { code: 'INVALID_INPUT' })
  await assert.rejects(explainImpact({ repo: fixture.repo, report: 'not-a-report' }), { code: 'REPORT_READ_FAILED' })
  assert.throws(() => doctor({ repo: '' }), { code: 'INVALID_INPUT' })
})

test('API surfaces invalid report spans as report errors', async () => {
  const report = structuredClone(fixture.report)
  report.findings[0].spans[0].startLine = 0
  await assert.rejects(explainImpact({ repo: fixture.repo, report }), { code: 'INVALID_REPORT' })
})

test('API doctor reports tool versions and repository resolution', () => {
  const info = doctor({ repo: fixture.repo })
  assert.equal(info.repositoryChecked, true)
  assert.match(info.git, /git version/i)
  assert.equal(doctor().repositoryChecked, false)
})

test('answerSchema stays valid when no evidence labels exist', () => {
  const schema = answerSchema({ citationIds: new Map(), includedFindings: [] }, [])
  assert.equal(schema.properties.claims.items.properties.evidenceIds.items.enum, undefined)
})

test('importing the CLI module does not run the command', async () => {
  const module = await import('../src/cli.mjs')
  assert.equal(typeof module.main, 'function')
  assert.equal(typeof CliError, 'function')
})
