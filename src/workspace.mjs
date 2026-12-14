/**
 * Workspace management — GitHub URL parsing, local path detection, cloning, and lifecycle.
 *
 * Supports two sources:
 *   1. Remote GitHub repos (cloned via shallow fetch)
 *   2. Local filesystem paths (used in-place with a provenance manifest)
 *
 * Key design decisions:
 *   - Shallow + single-branch clone by default (depth=1) for remote repos.
 *     Correct for ephemeral analysis workspaces: we only need HEAD
 *     and the file tree. Everything downstream still works (rev-parse,
 *     ls-tree, cat-file; blame/merge-base/describe are never called).
 *   - Local paths are used in-place — no copy. A manifest is written into
 *     the repo's .code-evolver/ directory for provenance tracking.
 *   - Remote workspace directory is deterministic (hash of owner/repo@ref),
 *     so re-running the same URL+ref reuses the existing clone.
 *     A different ref produces a different directory.
 *   - Auth token is embedded in the clone URL rather than passed as
 *     an env var, because the existing git() helper strips GIT_* vars.
 *     The token is redacted from the saved manifest.
 *   - Async spawn (non-blocking) with AbortSignal support, so SIGINT
 *     interrupts a clone-in-progress cleanly. Partial clones on abort
 *     are detected by missing .git and trigger a fresh clone on retry.
 *   - A manifest file (.code-evolver-manifest.json) is written into
 *     every workspace for provenance and cleanup tracking.
 *   - When the same repo is cloned again at a different ref, each gets
 *     its own workspace directory. No shared state between workspaces.
 *
 * Novelty over naive approaches:
 *   - Shorthand (owner/repo) and SSH (git@host:owner/repo.git) URLs
 *     are parsed alongside standard HTTPS URLs.
 *   - Pull request URLs (github.com/owner/repo/pull/123) are resolved
 *     to refs/pull/123/head automatically.
 *   - The manifest records the redacted URL, resolved commit, and clone
 *     timestamp — full provenance for audit.
 *   - Re-cloning is robust: if reuse fails (stale history, missing ref),
 *     the directory is cleaned up and a fresh clone is attempted.
 *   - Token auth uses x-access-token for GitHub and oauth2 for GitLab,
 *     matching each platform's documented PAT format.
 *   - Auto-detection: passing a local directory path checks if it's a
 *     git repo and works in-place instead of trying to clone.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

// ---------------------------------------------------------------------------
// URL parsing (no regex literals or RegExp construction — project constraint)
// ---------------------------------------------------------------------------

/**
 * Check if a character is safe for owner/repo names.
 */
function isUrlSafe(char) {
  if (char >= 'a' && char <= 'z') return true
  if (char >= 'A' && char <= 'Z') return true
  if (char >= '0' && char <= '9') return true
  return char === '_' || char === '.' || char === '-'
}

/**
 * Parse a GitHub URL, shorthand, or SSH string into structured parts.
 *
 * Supports:
 *   owner/repo                    — shorthand (defaults to github.com)
 *   https://github.com/owner/repo[.git]
 *   https://github.com/owner/repo/tree/branch[/path...]
 *   https://github.com/owner/repo/blob/branch/path
 *   https://github.com/owner/repo/pull/123
 *   git@github.com:owner/repo.git
 *
 * Also works for GitLab, Bitbucket, and any other host that uses the same
 * path convention: host/owner/repo.
 *
 * Returns null on invalid input (not an error — caller shows a usage hint).
 */
export function parseGithubUrl(raw) {
  if (!raw || typeof raw !== 'string') return null

  // Shorthand: owner/repo (must not look like a URL)
  if (!raw.startsWith('http') && !raw.includes('@') && !raw.includes(':')) {
    const slash = raw.indexOf('/')
    if (slash > 0 && slash < raw.length - 1 && raw.indexOf('/', slash + 1) < 0) {
      const owner = raw.slice(0, slash)
      const repo = raw.slice(slash + 1)
      if (owner.length > 0 && repo.length > 0 &&
          [...owner].every(isUrlSafe) && [...repo].every(isUrlSafe)) {
        return {
          url: `https://github.com/${owner}/${repo}.git`,
          owner,
          repo,
          ref: undefined,
          host: 'github.com'
        }
      }
    }
  }

  // SSH: git@host:owner/repo.git
  if (raw.startsWith('git@')) {
    const at = raw.indexOf('@')
    const colon = raw.indexOf(':', at + 1)
    if (at > 0 && colon > at + 1) {
      const host = raw.slice(at + 1, colon)
      const path = raw.slice(colon + 1)
      const dotGit = path.endsWith('.git') ? path.slice(0, -4) : path
      const parts = dotGit.split('/')
      if (parts.length >= 2) {
        const repoName = parts[parts.length - 1]
        const owner = parts.slice(0, -1).join('/')
        return {
          url: `https://${host}/${owner}/${repoName}.git`,
          owner,
          repo: repoName,
          ref: undefined,
          host
        }
      }
    }
    return null
  }

  // Full URL
  try {
    const parsed = new URL(raw)
    let path = parsed.pathname
    if (path.endsWith('.git')) path = path.slice(0, -4)
    const parts = path.split('/').filter(Boolean)
    if (parts.length < 2) return null

    const owner = parts[0]
    const repo = parts[1]

    // Detect branch/ref from common GitHub URL patterns
    let ref
    if (parts[2] === 'tree' && parts.length > 3) {
      ref = parts.slice(3).join('/')
    } else if (parts[2] === 'blob' && parts.length > 3) {
      ref = parts[3]
    } else if (parts[2] === 'pull' && parts.length > 3) {
      ref = `refs/pull/${parts[3]}/head`
    } else if (parts[2] && parts.length > 2) {
      ref = parts[2]
    }

    return {
      url: `https://${parsed.host}/${owner}/${repo}.git`,
      owner,
      repo,
      ref: ref || undefined,
      host: parsed.host
    }
  } catch {
    return null
  }
}

/**
 * Check if an input string looks like a local filesystem path rather than a URL.
 *
 * Returns true when:
 *   - Starts with /, ./, ~, or a Windows drive letter (C:)
 *   - Is an absolute or relative path that resolves to an existing directory
 */
export function isLocalPath(input) {
  if (!input || typeof input !== 'string') return false
  const trimmed = input.trim()
  // Starts with path-like prefix
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('~')) return true
  // Windows drive letter: X:\ or X:/
  if (trimmed.length >= 2 && ((trimmed[0] >= 'a' && trimmed[0] <= 'z') || (trimmed[0] >= 'A' && trimmed[0] <= 'Z')) && trimmed[1] === ':') return true
  // Contains \ (Windows path separator) — likely a local path
  if (trimmed.includes('\\')) return true
  // . and .. are always local (current/parent directory)
  if (trimmed === '.' || trimmed === '..') return true
  // No protocol, no @ — could be local; check if it exists on disk
  if (trimmed.includes('://') || trimmed.includes('@')) return false
  // Check if it exists on disk
  try {
    return statSync(trimmed).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve the workspace from mixed input — returns a normalized object
 * regardless of whether the input is a GitHub URL or a local path.
 *
 * @param {string}  input     — GitHub URL shorthand, full URL, or local filesystem path
 * @param {object}  [options]
 * @param {string}  [options.ref]      — branch/tag/commit (remote only)
 * @param {number}  [options.depth]    — shallow clone depth (remote only)
 * @param {string}  [options.token]    — GitHub token for private repos
 * @param {boolean} [options.refresh]  — force re-clone (remote only)
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ dir: string, commit: string, ref: string, source: 'local'|'remote', url?: string, owner?: string, repo?: string }>}
 */
export async function resolveWorkspace(input, options = {}) {
  if (isLocalPath(input)) {
    const dir = resolve(input.trim())
    return ensureLocalWorkspace(dir, options)
  }
  const parsed = parseGithubUrl(input)
  if (!parsed) {
    throw Object.assign(
      new Error(`Could not parse "${input}" as a GitHub URL or local path. Use owner/repo, https://github.com/..., or a valid directory path.`),
      { code: 'INVALID_INPUT' }
    )
  }
  const ws = await ensureWorkspace(parsed, options)
  return { ...ws, source: 'remote' }
}

// ---------------------------------------------------------------------------
// Local workspace (in-place, no clone)
// ---------------------------------------------------------------------------

/** Directory where local workspace manifests are stored (inside the repo). */
export function localManifestDir(dir) {
  return join(dir, '.code-evolver')
}

/** Path to the provenance manifest for a local workspace. */
export function localManifestPath(dir) {
  return join(localManifestDir(dir), 'manifest.json')
}

/**
 * Ensure a local directory is ready for analysis.
 *
 * Validates the path exists, resolves git info if available, and writes
 * a provenance manifest. Does NOT copy or modify the source files.
 *
 * @param {string}  dir       — resolved absolute path to the local directory
 * @param {object}  [options]
 * @param {string}  [options.ref]      — optional git ref to pin
 * @param {AbortSignal} [options.signal]
 * @returns {{ dir: string, commit: string|null, ref: string, source: 'local', isGit: boolean }}
 */
export function ensureLocalWorkspace(dir, options = {}) {
  if (!existsSync(dir)) {
    throw Object.assign(new Error(`Local path does not exist: ${dir}`), { code: 'LOCAL_PATH_NOT_FOUND' })
  }
  if (!statSync(dir).isDirectory()) {
    throw Object.assign(new Error(`Local path is not a directory: ${dir}`), { code: 'LOCAL_PATH_NOT_DIR' })
  }

  const gitDir = join(dir, '.git')
  const isGit = existsSync(gitDir)

  let commit = null
  let ref = options.ref || 'working-tree'
  if (isGit) {
    try {
      commit = shaOf(dir, ref === 'working-tree' ? 'HEAD' : ref)
      ref = ref === 'working-tree' ? 'HEAD' : ref
    } catch {
      // No commits yet — use working-tree
      commit = null
      ref = 'working-tree'
    }
  }

  // Write manifest into .code-evolver/
  const manifestDir = localManifestDir(dir)
  mkdirSync(manifestDir, { recursive: true })
  const manifestData = {
    schemaVersion: 1,
    source: 'local',
    dir,
    isGit,
    ref,
    commit: commit || 'uncommitted',
    analysedAt: new Date().toISOString()
  }
  writeFileSync(localManifestPath(dir), JSON.stringify(manifestData, null, 2))

  return { dir, commit, ref, source: 'local', isGit }
}

// ---------------------------------------------------------------------------
// Workspace path (remote clones)
// ---------------------------------------------------------------------------

/** Root directory for all workspaces. Override via CODE_EVOLVER_WORKSPACE. */
export function workspaceRoot() {
  return process.env.CODE_EVOLVER_WORKSPACE || join(tmpdir(), 'code-evolver-workspaces')
}

/**
 * Deterministic workspace directory for a given URL+ref.
 *
 * The hash is derived from owner/repo/ref so that re-running the same
 * URL+ref reuses the clone without duplication.  Changing the ref or
 * the owner produces a different directory.
 */
export function workspaceDir(info, ref) {
  const key = `${info.owner}/${info.repo}@${ref || 'HEAD'}`
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16)
  function safeName(name) {
    const chars = []
    for (const char of name) {
      if ((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
          (char >= '0' && char <= '9') || char === '_' || char === '-') {
        chars.push(char)
      } else {
        chars.push('_')
      }
    }
    return chars.join('')
  }
  const safeOwner = safeName(info.owner)
  const safeRepo = safeName(info.repo)
  return join(workspaceRoot(), `${safeOwner}__${safeRepo}__${hash}`)
}

/** Path to the provenance manifest inside a workspace. */
export function manifestPath(dir) {
  return join(dir, '.code-evolver-manifest.json')
}

/**
 * Read the workspace manifest, or null if absent.
 *
 * Checks both remote-style (.code-evolver-manifest.json) and local-style
 * (.code-evolver/manifest.json) manifest locations.
 */
export function readManifest(dir) {
  // Remote workspace manifest
  const remotePath = manifestPath(dir)
  if (existsSync(remotePath)) {
    try {
      return JSON.parse(readFileSync(remotePath, 'utf8'))
    } catch {
      return null
    }
  }
  // Local workspace manifest
  const localPath = localManifestPath(dir)
  if (existsSync(localPath)) {
    try {
      return JSON.parse(readFileSync(localPath, 'utf8'))
    } catch {
      return null
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Clone / fetch
// ---------------------------------------------------------------------------

/**
 * Resolve an auth token from the environment.
 *
 * Priority:  explicit token option -> GITHUB_TOKEN -> GH_TOKEN
 * Returns undefined when no token is found.
 */
function resolveToken(options = {}) {
  return options.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined
}

/**
 * Build a clone URL with an embedded auth token.
 *
 * We embed the token in the URL rather than using GIT_ASKPASS or
 * credential helpers so that the existing strict git() helper (which
 * filters GIT_* env vars) does not interfere.  The token is redacted
 * in the saved manifest.
 *
 * GitHub:    https://x-access-token:TOKEN@github.com/owner/repo.git
 * GitLab:    https://oauth2:TOKEN@gitlab.com/owner/repo.git
 * Other:     https://TOKEN@host.com/owner/repo.git
 */
function authUrl(info, token) {
  if (!token) return info.url
  const parsed = new URL(info.url)
  if (parsed.hostname === 'github.com') {
    parsed.username = 'x-access-token'
  } else if (parsed.hostname.includes('gitlab')) {
    parsed.username = 'oauth2'
  }
  parsed.password = token
  return parsed.toString()
}

/** Redact credentials from a URL for logging. */
export function redactUrl(url) {
  try {
    const u = new URL(url)
    if (u.password) u.password = '***'
    if (u.username && u.username !== '') {
      u.username = u.username === 'x-access-token' ? 'token' : u.username
    }
    return u.toString()
  } catch {
    return url
  }
}

/**
 * Execute git clone or fetch with proper auth, progress on stderr,
 * and AbortSignal support.
 *
 * This function does NOT use the existing git() helper because:
 *   - Clone needs async I/O for cancellation support.
 *   - Auth must be handled differently (URL embedding).
 *   - We want to stream progress to stderr.
 */
function spawnGit(args, { cwd, signal, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      signal,
      timeout: timeoutMs
    })

    const stderrChunks = []
    child.stderr.on('data', chunk => {
      stderrChunks.push(chunk)
      // Forward clone progress to stderr (visible to the user)
      process.stderr.write(chunk)
    })

    child.on('close', (code, sig) => {
      if (sig) {
        reject(Object.assign(new Error(`git was terminated (${sig})`), { code: 'GIT_TERMINATED' }))
        return
      }
      if (code !== 0) {
        const msg = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 500)
        reject(Object.assign(new Error(`git failed: ${msg}`), { code: 'GIT_FAILED', detail: msg }))
        return
      }
      resolve()
    })

    child.on('error', err => {
      reject(Object.assign(new Error(`git spawn error: ${err.message}`), { code: 'GIT_SPAWN_ERROR' }))
    })
  })
}

/**
 * Resolve a git ref to its full SHA using spawnSync (synchronous, for
 * consistency with the rest of the git operations in the codebase).
 *
 * Uses spawnSync rather than the existing git() helper from snapshot.mjs
 * to avoid coupling this module to snapshot internals. The options match
 * the same env-stripping pattern.
 */
function shaOf(repoDir, ref) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
  )
  env.GIT_NO_REPLACE_OBJECTS = '1'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_OPTIONAL_LOCKS = '0'

  const result = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30_000
  })

  if (result.error || result.status !== 0) {
    const detail = result.stderr?.trim() || result.error?.message || ''
    throw Object.assign(new Error(`Could not resolve ref ${ref}: ${detail}`), { code: 'GIT_RESOLVE_FAILED' })
  }

  return result.stdout.trim()
}

/**
 * Ensure a repository exists in the workspace, cloning or fetching as needed.
 *
 * Returns the resolved commit and the workspace directory.
 *
 * @param {object}   info          — result of parseGithubUrl()
 * @param {object}   [options]
 * @param {string}   [options.ref]      — branch/tag/commit to check out (default: HEAD of default branch)
 * @param {number}   [options.depth]    — shallow clone depth (default 1; 0 = full history)
 * @param {string}   [options.token]    — GitHub token for private repos
 * @param {boolean}  [options.refresh]  — discard existing workspace and clone fresh
 * @param {AbortSignal} [options.signal]  — cancellation signal
 * @param {number}   [options.timeoutMs]  — per-operation timeout (default 120s)
 */
export async function ensureWorkspace(info, options = {}) {
  const ref = options.ref || info.ref
  const dir = workspaceDir(info, ref)
  const token = resolveToken(options)
  const depth = options.depth !== undefined ? options.depth : 1
  const useDepth = depth > 0

  // Reuse existing workspace --------------------------------------------
  const gitDir = join(dir, '.git')
  if (existsSync(gitDir) && !options.refresh) {
    try {
      if (useDepth) {
        await spawnGit(['fetch', 'origin', '--depth', String(depth)], { cwd: dir, signal: options.signal, timeoutMs: options.timeoutMs })
      } else {
        await spawnGit(['fetch', 'origin'], { cwd: dir, signal: options.signal, timeoutMs: options.timeoutMs })
      }

      if (ref) {
        await spawnGit(['checkout', '-q', ref], { cwd: dir, signal: options.signal, timeoutMs: 30_000 })
      } else {
        await spawnGit(['merge', '--ff-only', '@{u}'], { cwd: dir, signal: options.signal, timeoutMs: 30_000 })
      }
    } catch {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Fresh clone ---------------------------------------------------------
  if (!existsSync(gitDir)) {
    mkdirSync(dir, { recursive: true })

    const cloneArgs = ['clone']
    if (useDepth) cloneArgs.push('--depth', String(depth))
    cloneArgs.push('--single-branch', '--no-tags')
    if (ref) cloneArgs.push('--branch', ref)
    cloneArgs.push(authUrl(info, token), dir)

    await spawnGit(cloneArgs, { signal: options.signal, timeoutMs: options.timeoutMs })
  }

  // Resolve HEAD --------------------------------------------------------
  const commit = shaOf(dir, 'HEAD')

  // Write manifest ------------------------------------------------------
  const manifestData = {
    schemaVersion: 1,
    url: redactUrl(info.url),
    owner: info.owner,
    repo: info.repo,
    ref: ref || 'HEAD',
    commit,
    clonedAt: new Date().toISOString()
  }
  writeFileSync(manifestPath(dir), JSON.stringify(manifestData, null, 2))

  return { dir, commit, ref: ref || 'HEAD', ...manifestData }
}

/**
 * Remove a workspace directory and all its contents.
 *
 * This is safe: it only removes directories that look like code-evolver
 * workspaces (match the naming convention) or the .code-evolver manifest
 * directory inside a local repo, to avoid accidental deletion.
 */
export function removeWorkspace(dir) {
  if (!existsSync(dir)) return false
  // Split on both forward slashes and backslashes without regex
  const splitChars = []
  let segment = ''
  for (const char of dir) {
    if (char === '/' || char === '\\') {
      if (segment) splitChars.push(segment)
      segment = ''
    } else {
      segment += char
    }
  }
  if (segment) splitChars.push(segment)
  const baseName = splitChars.at(-1) || ''

  // Allow removing the .code-evolver manifest directory inside a local repo
  if (baseName === '.code-evolver') {
    rmSync(dir, { recursive: true, force: true })
    return true
  }

  if (!baseName.includes('__') && !baseName.startsWith('code-evolver-')) {
    throw Object.assign(
      new Error(`Refusing to remove ${dir}: does not look like a code-evolver workspace`),
      { code: 'SAFETY_CHECK_FAILED' }
    )
  }
  rmSync(dir, { recursive: true, force: true })
  return true
}
