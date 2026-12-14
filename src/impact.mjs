import { open } from 'node:fs/promises'
import { CliError, isObjectId, readSnapshot, readSpan } from './snapshot.mjs'
import { evidence } from './retrieval.mjs'

const STATUSES = ['confirmed_regression', 'potentially_affected', 'checked_and_passing', 'unverified']
const CHECK_RESULTS = ['passed', 'failed', 'skipped', 'unavailable']
const KINDS = new Set(['declaration', 'caller', 'test', 'doc', 'implementation'])
const MAX_REPORT_BYTES = 512 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })

function bad(field) {
  throw new CliError('INVALID_REPORT', `Invalid impact report field ${field}.`)
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function boundedString(value, maximum) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maximum
}

export async function loadReport(path) {
  const file = await open(path, 'r').catch(() => { throw new CliError('REPORT_READ_FAILED', 'Cannot open the impact report.') })
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) bad('size')
    const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset > MAX_REPORT_BYTES) bad('size')
    return JSON.parse(decoder.decode(buffer.subarray(0, offset)))
  } catch (error) {
    if (error instanceof CliError) throw error
    bad('JSON')
  } finally {
    await file.close().catch(() => {})
  }
}

function parseCheck(check, report, status, field) {
  if (check === undefined) {
    if (status === 'confirmed_regression' || status === 'checked_and_passing') bad(field)
    return null
  }
  if (!isRecord(check) || !boundedString(check.id, 150) || !boundedString(check.command, 1000) ||
      !boundedString(check.environment, 300) || !isRecord(check.head)) bad(field)
  const readOutcome = (item, commit) => {
    if (!isRecord(item) || item.commit !== commit || !CHECK_RESULTS.includes(item.result) ||
        (item.detail !== undefined && !boundedString(item.detail, 2500))) bad(field)
    return { commit: item.commit, result: item.result, detail: item.detail ?? null }
  }
  const base = check.base === undefined ? null : readOutcome(check.base, report.baseCommit)
  const head = readOutcome(check.head, report.headCommit)
  if (status === 'confirmed_regression' && (base?.result !== 'passed' || head.result !== 'failed' || !head.detail)) bad(field)
  if (status === 'checked_and_passing' && head.result !== 'passed') bad(field)
  return { id: check.id, command: check.command, environment: check.environment, base, head }
}

export function prepareImpact(repo, report) {
  if (!isRecord(report) || report.schemaVersion !== 1 || !isObjectId(report.baseCommit) ||
      !isObjectId(report.headCommit) || report.baseCommit === report.headCommit ||
      !Array.isArray(report.findings) || report.findings.length > 200 ||
      !isRecord(report.coverage) || !['complete', 'partial'].includes(report.coverage.status) ||
      !boundedString(report.coverage.scope, 1000) || !Array.isArray(report.coverage.gaps) ||
      report.coverage.gaps.length > 50 || report.coverage.gaps.some(gap => !boundedString(gap, 1000)) ||
      (report.coverage.status === 'complete' && report.coverage.gaps.length) ||
      (report.coverage.status === 'partial' && !report.coverage.gaps.length)) bad('header, coverage, or findings')
  const snapshots = new Map([report.baseCommit, report.headCommit].map(commit => {
    const snapshot = readSnapshot(repo, commit)
    if (snapshot.commit !== commit) bad('commit')
    return [commit, snapshot]
  }))
  const catalog = new Map()
  const ids = new Set()
  const counts = Object.fromEntries(STATUSES.map(status => [status, 0]))
  const findings = report.findings.map((finding, index) => {
    const field = `findings[${index}]`
    if (!isRecord(finding) || !boundedString(finding.id, 150) || ids.has(finding.id) ||
        !boundedString(finding.title, 300) || !STATUSES.includes(finding.status) ||
        !Array.isArray(finding.spans) || finding.spans.length > 16 ||
        (!finding.spans.length && finding.status !== 'unverified')) bad(field)
    ids.add(finding.id)
    counts[finding.status]++
    const check = parseCheck(finding.check, report, finding.status, `${field}.check`)
    const evidenceIds = finding.spans.map(span => {
      if (!isRecord(span) || !snapshots.has(span.commit) || !boundedString(span.path, 1200) || !KINDS.has(span.kind)) {
        bad(`${field}.spans`)
      }
      let text
      try {
        text = readSpan(snapshots.get(span.commit), span.path, span.startLine, span.endLine)
      } catch (error) {
        if (error instanceof CliError && error.code === 'INVALID_SPAN') bad(`${field}.spans`)
        throw error
      }
      if (Buffer.byteLength(text) > 16_000) bad(`${field}.spans size`)
      const entry = evidence(span.commit, span.path, span.startLine, span.endLine, span.kind, text)
      catalog.set(entry.id, entry)
      return entry.id
    })
    return { id: finding.id, title: finding.title, status: finding.status, check, evidenceIds: [...new Set(evidenceIds)] }
  })
  return {
    revisions: { base: report.baseCommit, head: report.headCommit },
    coverage: { status: report.coverage.status, scope: report.coverage.scope, gaps: report.coverage.gaps },
    findings, counts, catalog
  }
}
