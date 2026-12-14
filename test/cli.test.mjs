import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import ts from 'typescript'
import { makeFixture } from '../examples/fixture.mjs'
import { prepareImpact } from '../src/impact.mjs'
import { packEvidence, validateAnswer } from '../src/generation.mjs'
import { buildIndex, retrieve } from '../src/retrieval.mjs'
import { readSnapshot, readSpan } from '../src/snapshot.mjs'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const execute = promisify(execFile)
let fixture
let base
let head
let index

before(async () => {
  fixture = makeFixture()
  base = readSnapshot(fixture.repo, fixture.base)
  head = readSnapshot(fixture.repo, fixture.head)
  index = await buildIndex(base)
})
after(() => fixture?.cleanup())

test('project parsers contain no regex literals or RegExp construction', () => {
  for (const folder of ['../src/', '../examples/']) {
    const directory = new URL(folder, import.meta.url)
    for (const file of readdirSync(directory).filter(name => name.endsWith('.mjs'))) {
      const source = ts.createSourceFile(file, readFileSync(new URL(file, directory), 'utf8'), ts.ScriptTarget.Latest, true)
      assert.equal(source.parseDiagnostics.length, 0)
      function visit(node) {
        assert.notEqual(node.kind, ts.SyntaxKind.RegularExpressionLiteral)
        if (ts.isNewExpression(node) || ts.isCallExpression(node)) assert.notEqual(node.expression.getText(source), 'RegExp')
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
  }
})

async function run(...args) {
  try {
    const { stdout, stderr } = await execute(process.execPath, [cli, ...args, '--repo', fixture.repo, '--json'], {
      timeout: 30_000, windowsHide: true
    })
    return { code: 0, data: JSON.parse(stdout), stderr }
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error
    return { code: error.code, data: error.stdout ? JSON.parse(error.stdout) : null, stderr: error.stderr }
  }
}

test('revision pins ignore dirty worktree and deleted documents', () => {
  assert.ok(base.files.get('docs/legacy.md').includes('staleMarkerPigeon'))
  assert.equal(head.files.has('docs/legacy.md'), false)
  const relative = 'packages/config/config.ts'
  const original = head.files.get(relative)
  writeFileSync(join(fixture.repo, relative), 'outsideSnapshot')
  try {
    assert.equal(readSnapshot(fixture.repo, fixture.head).files.get(relative), original)
  } finally {
    writeFileSync(join(fixture.repo, relative), original)
  }
})

test('source spans round-trip CRLF and Unicode without normalization', () => {
  const path = 'packages/config/config.ts'
  assert.equal(readSpan(base, path, 1, 3), base.files.get(path).slice(0, -2))
  const title = readSpan(base, 'packages/metrics/report.ts', 1, 1)
  assert.ok(title.endsWith('Observabilité 🚦"'))
  assert.throws(() => readSpan(base, path, 0, 1), { code: 'INVALID_SPAN' })
  assert.throws(() => readSpan(base, path, 1, 4), { code: 'INVALID_SPAN' })
})

test('resolved compiler edge crosses an alias without conflating a same-name export', () => {
  const chunks = [...index.chunks.values()]
  const caller = chunks.find(item => item.path === 'packages/web/main.ts' && item.startLine === 2)
  const target = chunks.find(item => item.path === 'packages/config/config.ts')
  const unrelated = chunks.find(item => item.path === 'packages/metrics/load.ts')
  assert.ok(index.neighbors.get(caller.id).has(target.id))
  assert.equal(index.neighbors.get(caller.id).has(unrelated.id), false)
})

test('bad explicit config is an actionable error', async () => {
  await assert.rejects(() => buildIndex(base, 'does-not-exist.json'), { code: 'CONFIG_NOT_FOUND' })
})

test('impact statuses and counts survive source resolution unchanged', () => {
  const impact = prepareImpact(fixture.repo, fixture.report)
  assert.equal(impact.counts.confirmed_regression, 1)
  assert.equal(impact.counts.unverified, 1)
  assert.equal(impact.coverage.status, 'partial')
  assert.equal(impact.findings[0].check.base.result, 'passed')
  assert.ok(impact.findings[0].check.head.detail.includes('TS2554'))
  assert.deepEqual(new Set([...impact.catalog.values()].map(item => item.commit)), new Set([fixture.base, fixture.head]))
})

test('impact rejects missing checks, duplicate finding IDs, and out-of-revision citations', () => {
  for (const mutate of [
    report => { delete report.findings[0].check },
    report => { report.findings[0].check.base.result = 'failed' },
    report => { report.findings[0].spans[0].commit = '1'.repeat(40) },
    report => { report.findings[1].id = report.findings[0].id }
  ]) {
    const report = structuredClone(fixture.report)
    mutate(report)
    assert.throws(() => prepareImpact(fixture.repo, report), { code: 'INVALID_REPORT' })
  }
})

test('packet enforces exact serialized-byte boundary with complete impact evidence per finding', () => {
  const impact = prepareImpact(fixture.repo, fixture.report)
  const ids = [...impact.catalog.keys()]
  const full = packEvidence('impact', 'Explain the change.', impact.catalog, ids, 24_000, impact.findings)
  const exact = packEvidence('impact', 'Explain the change.', impact.catalog, ids, full.promptBytes, impact.findings)
  assert.deepEqual(exact.selectedIds, full.selectedIds)
  const clipped = packEvidence('impact', 'Explain the change.', impact.catalog, ids, full.promptBytes - 1, impact.findings)
  assert.ok(clipped.omittedFindingCount > 0)
  assert.ok(clipped.promptBytes < full.promptBytes)
  for (const finding of impact.findings.filter(item => clipped.includedFindings.includes(item.id))) {
    assert.ok(finding.evidenceIds.every(id => clipped.selectedIds.includes(id)))
  }
})

test('rejects invented citations and another finding’s evidence', () => {
  const impact = prepareImpact(fixture.repo, fixture.report)
  const ids = [...impact.catalog.keys()]
  const packet = packEvidence('impact', 'Explain the change.', impact.catalog, ids, 24_000, impact.findings)
  const [first, second] = impact.findings
  const aliases = ids => [...packet.citationIds].filter(([, id]) => ids.includes(id)).map(([alias]) => alias)
  const response = evidenceIds => JSON.stringify({
    status: 'answered', claims: [{ text: 'There is a new compiler diagnostic.', findingId: first.id, evidenceIds }], gaps: []
  })
  assert.throws(() => validateAnswer(response(['unlisted']), packet, impact.findings), { code: 'MODEL_OUTPUT_INVALID' })
  assert.throws(() => validateAnswer(response(aliases(second.evidenceIds)), packet, impact.findings), { code: 'MODEL_OUTPUT_INVALID' })
  assert.deepEqual(validateAnswer(response(aliases(first.evidenceIds)), packet, impact.findings).claims[0].evidenceIds,
    first.evidenceIds)
})

test('unrelated terms yield an empty evidence set', () => {
  assert.deepEqual(retrieve(index, 'hyperzoologicalfuzzlemorphic').ranked, [])
})

test('graph expansion keeps the alias and adds its definition under a tight candidate cap', () => {
  const query = 'Where does readSettings come from?'
  const files = retrieve(index, query, { limit: 6 }).ranked.map(item => index.chunks.get(item.id).path)
  assert.ok(files.includes('packages/config/index.ts'))
  assert.ok(files.includes('packages/config/config.ts'))
})

test('CLI emits pinned citations and evidence-only impact output', async () => {
  const ask = await run('ask', '--ref', fixture.base, '--trace', '--github-repo', 'team/project', 'Where is loadConfig defined?')
  assert.equal(ask.code, 0)
  assert.equal(ask.data.answer.status, 'evidence_only')
  assert.ok(ask.data.citations.length)
  assert.ok(ask.data.citations.every(item => item.commit === fixture.base && item.url.includes(fixture.base)))
  assert.ok(ask.data.trace.evidence.every(item =>
    item.text === readSpan(base, item.path, item.startLine, item.endLine)))
  const impact = await run('explain-impact', '--report', fixture.reportFile)
  assert.equal(impact.code, 0)
  assert.equal(impact.data.counts.confirmed_regression, 1)
  assert.equal(impact.data.counts.unverified, 1)
})

test('CLI rejects duplicate arguments, traversal, and hosted calls without consent', async () => {
  for (const args of [
    ['ask', '--limit', '1', '--limit', '2', 'loadConfig'],
    ['ask', '--tsconfig', '../tsconfig.json', 'loadConfig'],
    ['ask', '--model', 'fixture', '--endpoint', 'https://example.invalid/v1/chat/completions', 'loadConfig']
  ]) assert.equal((await run(...args)).code, 2)
})

test('CLI handles real loopback HTTP exchange, malformed replies, and transport failures', async () => {
  let mode = 'valid'
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/chat/completions')
      assert.equal(body.model, 'fixture-stub')
      const evidence = JSON.parse(body.messages[1].content).evidence
      const entry = evidence.find(item => item.path === 'packages/config/config.ts')
      assert.ok(entry)
      if (mode === 'schema') {
        assert.equal(body.response_format.type, 'json_schema')
        assert.ok(body.response_format.json_schema.schema.properties.claims.items.properties.evidenceIds.items.enum.includes(entry.id))
      }
      const reply = mode !== 'invalid' ? {
        status: 'answered', claims: [{ text: 'The configuration sets a TTL of 600.', evidenceIds: [entry.id] }], gaps: []
      } : { status: 'answered', claims: [{ text: 'Fabricated citation.', evidenceIds: ['fake'] }], gaps: [] }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 60 }
      }))
    } catch {
      response.writeHead(500).end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/chat/completions`
  const args = ['ask', '--ref', fixture.base, '--model', 'fixture-stub', '--endpoint', endpoint,
    '--timeout-ms', '2500', 'Where is loadConfig defined?']
  try {
    const pass = await run(...args)
    assert.equal(pass.code, 0)
    assert.equal(pass.data.answer.status, 'answered')
    assert.equal(pass.data.answer.usage.promptTokens, 100)
    mode = 'schema'
    const constrained = await run(...args, '--json-schema')
    assert.equal(constrained.code, 0)
    assert.equal(constrained.data.answer.status, 'answered')
    mode = 'invalid'
    const invalid = await run(...args)
    assert.equal(invalid.code, 3)
    assert.equal(invalid.data.answer.error.code, 'MODEL_OUTPUT_INVALID')
    assert.ok(invalid.data.citations.length)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
  const unavailable = await run(...args)
  assert.equal(unavailable.code, 3)
  assert.equal(unavailable.data.answer.error.code, 'MODEL_UNAVAILABLE')
})
