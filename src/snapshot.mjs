import { spawnSync } from 'node:child_process'
import { classifyPath } from './languages.mjs'

export class CliError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const MAX_FILES = 3000
const MAX_FILE_BYTES = 512 * 1024
const MAX_SOURCE_BYTES = 24 * 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const excluded = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'coverage', '.next', '.git',
  '.cache', '.venv', 'venv', '__pycache__', 'target'
])

function isExcludedSegment(segment) {
  return excluded.has(segment) ||
    segment === '.env' || segment.startsWith('.env.') ||
    segment.startsWith('.smoke')
}

export function git(repo, args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  env.GIT_NO_REPLACE_OBJECTS = '1'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_OPTIONAL_LOCKS = '0'
  const result = spawnSync('git', ['-C', repo, ...args], {
    env, input, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30_000
  })
  if (result.error || result.status !== 0) {
    const detail = result.stderr?.toString('utf8').trim() || result.error?.message || ''
    const hint = detail ? ` (${detail.slice(0, 200)})` : ''
    throw new CliError('GIT_FAILED', `Git ${args[0]} failed.${hint} Check the repository, revision, and local objects.`)
  }
  return result.stdout
}

export function isObjectId(value) {
  return typeof value === 'string' && [40, 64].includes(value.length) &&
    Array.from(value).every(char => '0123456789abcdef'.includes(char))
}

export function sourceKind(path) {
  return classifyPath(path)?.kind ?? null
}

function readTree(repo, commit) {
  try {
    const tree = utf8.decode(git(repo, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit]))
    return tree.split('\0').filter(Boolean).map(entry => {
      const separator = entry.indexOf('\t')
      const parts = entry.slice(0, separator).split(' ').filter(Boolean)
      if (separator < 0 || parts.length !== 4 || !isObjectId(parts[2])) throw new Error('invalid tree')
      const [mode, type, oid, size] = parts
      return { mode, type, oid, size: Number(size), path: entry.slice(separator + 1) }
    })
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError('UNSUPPORTED_TREE', 'Could not decode the Git tree as UTF-8 paths.')
  }
}

export function readSnapshot(repo, revision) {
  const commit = git(repo, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])
    .toString('ascii').trim()
  if (!isObjectId(commit)) throw new CliError('INVALID_REVISION', 'Git did not resolve a commit.')
  const skipped = []
  let skippedCount = 0
  function omit(path, reason) {
    skippedCount++
    if (skipped.length < 30) skipped.push({ path, reason })
  }

  const entries = []
  const directories = new Set()
  let bytes = 0
  for (const entry of readTree(repo, commit)) {
    const segments = entry.path.split('/')
    if (entry.type === 'commit') {
      omit(entry.path, 'submodule')
      continue
    }
    if (!sourceKind(entry.path)) continue
    if (segments.some(isExcludedSegment)) continue
    if (!['100644', '100755'].includes(entry.mode) || segments.some(part => !part || part === '..' || part.includes('\\'))) {
      omit(entry.path, 'unsupported_path_or_mode')
      continue
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_FILE_BYTES) {
      omit(entry.path, 'file_size_limit')
      continue
    }
    if (entries.length >= MAX_FILES || bytes + entry.size > MAX_SOURCE_BYTES) {
      throw new CliError('SNAPSHOT_LIMIT', 'Supported source exceeds the 3,000-file or 24 MiB snapshot limit.')
    }
    entries.push(entry)
    for (let depth = 1; depth < segments.length; depth++) directories.add(segments.slice(0, depth).join('/'))
    bytes += entry.size
  }

  const files = new Map()
  const languages = {}
  if (!entries.length) return { commit, files, directories, coverage: { files: 0, languages, skippedCount, skipped } }
  const batch = git(repo, ['cat-file', '--batch'], entries.map(entry => entry.oid).join('\n') + '\n')
  let offset = 0
  for (const entry of entries) {
    const line = batch.indexOf(10, offset)
    const end = line + 1 + entry.size
    if (line < 0 || batch.toString('ascii', offset, line) !== `${entry.oid} blob ${entry.size}` || batch[end] !== 10) {
      throw new CliError('CORRUPT_BATCH', 'Git returned an incomplete or mismatched blob.')
    }
    const blob = batch.subarray(line + 1, end)
    offset = end + 1
    try {
      const text = utf8.decode(blob)
      if (text.includes('\0')) omit(entry.path, 'binary')
      else {
        files.set(entry.path, text)
        const lang = classifyPath(entry.path)?.language
        if (lang) languages[lang] = (languages[lang] ?? 0) + 1
      }
    } catch {
      omit(entry.path, 'invalid_utf8')
    }
  }
  if (offset !== batch.length) throw new CliError('CORRUPT_BATCH', 'Unexpected trailing data in Git response.')
  return { commit, files, directories, coverage: { files: files.size, languages, skippedCount, skipped } }
}

export function sourceLines(text) {
  const lines = text.split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

export function lineExcerpt(lines, start, end) {
  const excerpt = lines.slice(start - 1, end).join('\n')
  return excerpt.endsWith('\r') ? excerpt.slice(0, -1) : excerpt
}

export function readSpan(snapshot, path, start, end) {
  const source = snapshot.files.get(path)
  if (source === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 1 || end < start || end - start >= 80) {
    throw new CliError('INVALID_SPAN', 'A report span has an unavailable path, invalid coordinates, or more than 80 lines.')
  }
  const lines = sourceLines(source)
  if (end > lines.length) throw new CliError('INVALID_SPAN', 'A report span exceeds its pinned source file.')
  return lineExcerpt(lines, start, end)
}
