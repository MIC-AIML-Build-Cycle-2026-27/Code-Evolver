import { performance } from 'node:perf_hooks'
import { CliError, git, readSnapshot } from './snapshot.mjs'
import { buildIndex, retrieve } from './retrieval.mjs'
import { boundedString, isRecord, loadReport, prepareImpact } from './impact.mjs'
import { answerSchema, modelClient, packEvidence, validateAnswer } from './generation.mjs'

// Stable programmatic surface. This module has no process-level side effects and is
// safe to import from an HTTP server, worker, or test harness.

const GITHUB_SAFE = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-'

function usage(message) {
  throw new CliError('INVALID_INPUT', message)
}

function requiredText(value, name, maximum) {
  if (!boundedString(value, maximum)) usage(`${name} must be a nonempty string of at most ${maximum} characters.`)
  return value
}

function optionalInteger(value, name, fallback, minimum, maximum) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    usage(`${name} must be an integer between ${minimum} and ${maximum}.`)
  }
  return value
}

export function assertRepositoryPath(path, name = 'path') {
  if (!boundedString(path, 1200) || path.includes('\\') || path.includes(':') ||
      path.split('/').some(part => !part || part === '.' || part === '..')) {
    usage(`${name} must be a repository-relative path using / separators.`)
  }
  return path
}

function optionalGithub(value) {
  if (value === undefined) return undefined
  const parts = value.split('/')
  if (parts.length !== 2 || parts.some(part => !boundedString(part, 100) || part === '.' || part === '..' ||
      [...part].some(char => !GITHUB_SAFE.includes(char)))) {
    usage('githubRepo must be an owner and repository name.')
  }
  return value
}

function resolveClient({ client, model }) {
  if (client !== undefined && client !== null) {
    if (typeof client !== 'function') usage('client must be an async function.')
    return client
  }
  if (model === undefined || model === null) return null
  if (!isRecord(model)) usage('model must be an object.')
  if (!boundedString(model.model, 250)) usage('model.model is required.')
  if (!boundedString(model.endpoint, 2000)) usage('model.endpoint is required.')
  if (model.signal !== undefined && !(model.signal instanceof AbortSignal)) usage('model.signal must be an AbortSignal.')
  return modelClient({
    ...model,
    timeoutMs: optionalInteger(model.timeoutMs, 'model.timeoutMs', 30_000, 100, 120_000),
    maxOutputTokens: optionalInteger(model.maxOutputTokens, 'model.maxOutputTokens', 768, 64, 4096)
  })
}

export function citation({ id, commit, path, startLine, endLine, kind, symbol }, github) {
  const result = { id, commit, path, startLine, endLine, kind, symbol }
  if (github) {
    const encoded = path.split('/').map(encodeURIComponent).join('/')
    result.url = `https://github.com/${github}/blob/${commit}/${encoded}#L${startLine}-L${endLine}`
  }
  return result
}

async function generate(client, packet, findings) {
  if (!packet.evidence.length) {
    return { status: 'insufficient_evidence', claims: [], gaps: ['No usable source evidence fit the request.'] }
  }
  if (!client) return { status: 'evidence_only', claims: [], gaps: [] }
  const start = performance.now()
  try {
    const response = await client(packet.messages, answerSchema(packet, findings))
    return { ...validateAnswer(response.text, packet, findings), modelMs: performance.now() - start, usage: response.usage }
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    return {
      status: 'model_error', claims: [], gaps: [],
      error: { code: error.code, message: error.message }, modelMs: performance.now() - start
    }
  }
}

function packetSummary(packet, budgetBytes) {
  return {
    promptBytes: packet.promptBytes, budgetBytes, selectedEvidenceIds: packet.selectedIds,
    includedFindingIds: packet.includedFindings, omittedEvidenceCount: packet.omittedEvidenceCount,
    omittedFindingCount: packet.omittedFindingCount
  }
}

export async function ask(options = {}) {
  const started = performance.now()
  const repo = requiredText(options.repo, 'repo', 2000)
  const ref = options.ref === undefined ? 'HEAD' : requiredText(options.ref, 'ref', 300)
  const question = requiredText(options.question, 'question', 4000)
  const tsconfig = options.tsconfig === undefined ? undefined : assertRepositoryPath(options.tsconfig, 'tsconfig')
  const anchor = options.anchor === undefined ? undefined : assertRepositoryPath(options.anchor, 'anchor')
  const limit = optionalInteger(options.limit, 'limit', 12, 1, 40)
  const budget = optionalInteger(options.budget, 'budget', 24_000, 1024, 96_000)
  const github = optionalGithub(options.githubRepo)
  // Merge top-level signal into model config if not already set
  if (options.signal && options.model && !options.model.signal) {
    options.model = { ...options.model, signal: options.signal }
  }
  const client = resolveClient(options)

  const snapshot = readSnapshot(repo, ref)
  const index = await buildIndex(snapshot, tsconfig)
  const indexedAt = performance.now()
  const { ranked, matches } = retrieve(index, question, {
    limit, graph: options.keywordOnly !== true, anchor
  })
  const packet = packEvidence('ask', question, index.chunks, ranked.map(item => item.id), budget, [], { head: snapshot.commit })
  const result = {
    operation: 'ask', schemaVersion: 1,
    revisions: { head: snapshot.commit }, coverage: index.coverage, matches,
    timing: { snapshotAndIndexMs: indexedAt - started, retrievalAndPackingMs: performance.now() - indexedAt },
    citations: packet.evidence.map(item => citation(item, github)),
    packet: packetSummary(packet, budget)
  }
  const generationStart = performance.now()
  result.answer = await generate(client, packet)
  result.timing.generationMs = performance.now() - generationStart
  result.timing.totalMs = performance.now() - started
  if (options.trace) result.trace = { candidates: ranked, evidence: packet.evidence }
  return result
}

export async function explainImpact(options = {}) {
  const started = performance.now()
  const repo = requiredText(options.repo, 'repo', 2000)
  const budget = optionalInteger(options.budget, 'budget', 24_000, 1024, 96_000)
  const github = optionalGithub(options.githubRepo)
  // Merge top-level signal into model config if not already set
  if (options.signal && options.model && !options.model.signal) {
    options.model = { ...options.model, signal: options.signal }
  }
  const client = resolveClient(options)
  let report = options.report
  if (options.reportPath !== undefined) report = await loadReport(requiredText(options.reportPath, 'reportPath', 2000))
  else if (typeof report === 'string') report = await loadReport(requiredText(report, 'report', 2000))
  if (!isRecord(report)) usage('report must be a parsed impact report object or a report path.')

  const impact = prepareImpact(repo, report)
  const packet = packEvidence('impact', 'Explain the supplied impact findings and suggest relevant next checks.',
    impact.catalog, [...impact.catalog.keys()], budget, impact.findings, impact.revisions)
  const result = {
    operation: 'explain-impact', schemaVersion: 1,
    revisions: impact.revisions, coverage: impact.coverage, counts: impact.counts, findings: impact.findings,
    citations: [...impact.catalog.values()].map(item => citation(item, github)),
    timing: { reportAndPackingMs: performance.now() - started },
    packet: packetSummary(packet, budget)
  }
  const generationStart = performance.now()
  result.answer = await generate(client, packet, result.findings)
  result.timing.generationMs = performance.now() - generationStart
  result.timing.totalMs = performance.now() - started
  if (options.trace) result.trace = { candidates: [], evidence: packet.evidence }
  return result
}

export function doctor({ repo } = {}) {
  if (repo !== undefined) requiredText(repo, 'repo', 2000)
  const version = git(repo ?? '.', ['--version']).toString('utf8').trim()
  if (repo !== undefined) git(repo, ['rev-parse', '--git-dir'])
  return { node: process.version, git: version, repositoryChecked: repo !== undefined }
}

export { CliError, loadReport, prepareImpact }
