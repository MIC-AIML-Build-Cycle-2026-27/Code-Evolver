/**
 * Dual-Mode Content-Addressable Snapshot Hash.
 *
 * Two modes:
 *   git_pinned  — sha256(git_tree_oid + "\0" + analyzer_version + "\0" + sorted_config_hashes)
 *   working_tree — Sorted Merkle hash of (rel_path, lf_normalized_sha256, mode)
 *
 * Uses the same exclusion rules as snapshot.mjs for working-tree mode.
 * LF byte-offset normalization: all parsers normalize CRLF → LF before hashing.
 */

import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { readFile as readFileAsync } from 'node:fs/promises'
import { normalize } from 'node:path/posix'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { git } from './snapshot.mjs'

const ANALYZER_VERSION = '0.1.0'

// Config files whose hashes are included in the git-pinned hash
const CONFIG_FILES = new Set([
  'pyproject.toml', 'package.json', 'package-lock.json',
  'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json',
])

const LOCKFILE_SUFFIXES = ['.lockfile', '.lock', '-lock.json']

/**
 * Compute a dual-mode snapshot hash.
 *
 * @param {object} options
 * @param {string} options.repo — repository path
 * @param {string} [options.ref] — git ref (for git_pinned mode)
 * @param {'git_pinned'|'working_tree'} options.mode
 * @param {Map<string, string>} [options.files] — file map for working_tree mode
 * @returns {{ hex: string, mode: string, inputs: string[] }}
 */
export function computeSnapshotHash({ repo, ref, mode, files } = {}) {
  if (mode === 'git_pinned') {
    return computeGitPinnedHash(repo, ref)
  }
  if (mode === 'working_tree') {
    return computeWorkingTreeHash(files)
  }
  throw new Error(`Unknown snapshot mode: ${mode}`)
}

/**
 * Git-pinned hash: sha256(git_tree_oid + "\0" + analyzer_version + "\0" + config_hashes).
 */
function computeGitPinnedHash(repo, ref) {
  const revision = ref || 'HEAD'
  const treeOid = git(repo, ['rev-parse', '--verify', '--end-of-options', `${revision}^{tree}`])
    .toString('ascii').trim()

  // Collect config file hashes from the git tree
  const treeEntries = git(repo, ['ls-tree', '-r', '-z', '--full-tree', revision])
    .toString('utf8').split('\0').filter(Boolean)

  const configHashes = []
  for (const entry of treeEntries) {
    const separator = entry.indexOf('\t')
    if (separator < 0) continue
    const meta = entry.slice(0, separator).split(' ').filter(Boolean)
    const path = entry.slice(separator + 1)
    if (meta.length >= 3 && isConfigFile(path)) {
      configHashes.push(meta[2]) // oid
    }
  }
  configHashes.sort()

  const hash = createHash('sha256')
  hash.update(treeOid)
  hash.update('\0')
  hash.update(ANALYZER_VERSION)
  hash.update('\0')
  hash.update(configHashes.join(','))

  return {
    hex: hash.digest('hex'),
    mode: 'git_pinned',
    inputs: [treeOid, ANALYZER_VERSION, ...configHashes],
  }
}

/**
 * Working-tree hash: Sorted Merkle hash of (rel_path, lf_sha256, mode).
 */
function computeWorkingTreeHash(files) {
  if (!files || !(files instanceof Map)) {
    throw new Error('Working tree hash requires a files Map')
  }

  const entries = []
  for (const [path, text] of files) {
    const mode = '100644' // working tree files are always 100644
    const lfNormalized = normalizeLf(text)
    const lfSha256 = createHash('sha256').update(lfNormalized).digest('hex')
    entries.push({ rel_path: path, lf_sha256: lfSha256, mode })
  }

  // Sort by rel_path for deterministic ordering
  entries.sort((a, b) => a.rel_path.localeCompare(b.rel_path))

  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(entry.rel_path)
    hash.update('\0')
    hash.update(entry.lf_sha256)
    hash.update('\0')
    hash.update(entry.mode)
    hash.update('\0')
  }
  hash.update(ANALYZER_VERSION)

  return {
    hex: hash.digest('hex'),
    mode: 'working_tree',
    inputs: entries.map(e => `${e.mode} ${e.rel_path}`),
  }
}

/**
 * Compute LF-normalized SHA256 of a file path.
 * Used by the cache.sqlite per-file cache key.
 */
export function fileLfHash(filePath) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  const normalized = normalizeLf(text)
  return createHash('sha256').update(normalized).digest('hex')
}

/**
 * Normalize CRLF → LF for consistent hashing.
 * Uses manual character scanning (no regex literals — project constraint).
 */
export function normalizeLf(text) {
  let result = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '\r' && i + 1 < text.length && text[i + 1] === '\n') {
      result += '\n'
      i += 2
    } else {
      result += text[i]
      i++
    }
  }
  return result
}

/**
 * Check if a path is a config file that affects the snapshot hash.
 */
function isConfigFile(path) {
  const name = path.split('/').at(-1)
  if (CONFIG_FILES.has(name)) return true
  return LOCKFILE_SUFFIXES.some(suffix => name.endsWith(suffix))
}

/**
 * Create a snapshot hash from a snapshot object (used by buildIndex).
 */
export function snapshotHashFromSnapshot(snapshot) {
  return computeSnapshotHash({
    mode: 'working_tree',
    files: snapshot.files,
  })
}

export { ANALYZER_VERSION }
