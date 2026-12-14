/**
 * HTTP server — wraps the code-evolver library as REST endpoints for website integration.
 *
 * No external dependencies: uses Node.js built-in `node:http`.
 *
 * Endpoints:
 *   GET  /api/health              — Server status + version
 *   GET  /api/doctor              — Tool version diagnostics
 *   POST /api/ask                 — Evidence retrieval + optional LLM generation
 *   POST /api/explain-impact      — Impact report explanation
 *   POST /api/workspace           — Create a workspace (clone GitHub repo or register local path)
 *   DELETE /api/workspace         — Remove a workspace directory (remote clone or local manifest)
 *
 * All responses: { ok: true, data: ... } or { ok: false, error: { code, message } }.
 */

import { createServer as httpCreateServer } from 'node:http'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { hostname } from 'node:os'
import { ask, explainImpact, doctor, CliError } from './api.mjs'
import { parseGithubUrl, ensureWorkspace, ensureLocalWorkspace, removeWorkspace, readManifest } from './workspace.mjs'

// ---------------------------------------------------------------------------
// Version (kept in sync with package.json)
// ---------------------------------------------------------------------------
const VERSION = '0.1.0'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResponse(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function ok(response, data, status = 200) {
  jsonResponse(response, status, { ok: true, data })
}

function fail(response, code, message, status = 400) {
  jsonResponse(response, status, { ok: false, error: { code, message } })
}

function parseMethodAndUrl(request) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
  return { method: request.method, url, pathname: url.pathname }
}

/**
 * Read the request body as a string, up to `limit` bytes.
 */
function readBody(request, limit = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    request.on('data', chunk => {
      total += chunk.length
      if (total > limit) {
        reject(Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE' }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function parseJsonBody(text) {
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Body must be a JSON object.')
    }
    return parsed
  } catch (cause) {
    const error = new Error('Request body must be valid JSON.')
    error.code = 'INVALID_JSON'
    error.cause = cause
    throw error
  }
}

/**
 * Handle CORS preflight and set response headers.
 */
function handleCors(request, response) {
  const origin = request.headers.origin || '*'
  response.setHeader('access-control-allow-origin', origin)
  response.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
  response.setHeader('access-control-allow-headers', 'content-type, authorization')
  response.setHeader('access-control-max-age', '86400')

  if (request.method === 'OPTIONS') {
    response.writeHead(204)
    response.end()
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleHealth(response) {
  ok(response, {
    status: 'healthy',
    version: VERSION,
    node: process.version,
    hostname: hostname()
  })
}

async function handleDoctor(response, body) {
  const repo = body && typeof body.repo === 'string' && body.repo.trim()
    ? body.repo.trim()
    : undefined
  const result = doctor({ repo })
  ok(response, result)
}

function extractString(body, key) {
  return typeof body[key] === 'string' && body[key].trim()
    ? body[key].trim()
    : undefined
}

function extractNumber(body, key) {
  return typeof body[key] === 'number' ? body[key] : undefined
}

async function cloneIfNeeded(body) {
  const repo = extractString(body, 'repo')
  const localPath = extractString(body, 'localPath')
  const githubUrl = extractString(body, 'githubUrl')

  if (!repo && !localPath && !githubUrl) {
    const error = new Error('One of repo, localPath, or githubUrl is required.')
    error.code = 'INVALID_INPUT'
    throw error
  }

  // localPath — use the local directory in-place
  if (localPath) {
    const ws = ensureLocalWorkspace(localPath)
    return { repo: ws.dir, ref: ws.ref }
  }

  // githubUrl — clone the remote repo
  if (githubUrl) {
    const parsed = parseGithubUrl(githubUrl)
    if (!parsed) {
      const error = new Error('Could not parse githubUrl. Use owner/repo or https://github.com/owner/repo.')
      error.code = 'INVALID_INPUT'
      throw error
    }

    const ws = await ensureWorkspace(parsed, {
      ref: extractString(body, 'ref'),
      depth: extractNumber(body, 'depth') ?? 1,
      timeoutMs: extractNumber(body, 'cloneTimeoutMs') ?? 120_000
    })

    return { repo: ws.dir, ref: ws.commit }
  }

  // repo — passed through as-is (already a local path)
  return { repo }
}

async function handleAsk(response, body) {
  const question = extractString(body, 'question')
  if (!question) {
    return fail(response, 'INVALID_INPUT', 'question is required.')
  }

  let effective
  try {
    effective = await cloneIfNeeded(body)
  } catch (error) {
    return fail(response, error.code || 'CLONE_FAILED', error.message, error.code === 'INVALID_INPUT' ? 400 : 502)
  }

  const ref = extractString(body, 'ref') ?? effective.ref

  const result = await ask({
    repo: effective.repo,
    ref,
    question,
    tsconfig: extractString(body, 'tsconfig'),
    anchor: extractString(body, 'anchor'),
    limit: extractNumber(body, 'limit'),
    budget: extractNumber(body, 'budget'),
    keywordOnly: body.keywordOnly === true,
    githubRepo: extractString(body, 'githubRepo'),
    trace: body.trace === true,
    model: typeof body.model === 'object' && body.model !== null ? body.model : undefined
  })

  ok(response, result)
}

async function handleExplainImpact(response, body) {
  const reportBody = body.report
  const reportPath = extractString(body, 'reportPath')

  if (!reportBody && !reportPath) {
    return fail(response, 'INVALID_INPUT', 'Either report (object) or reportPath (string) is required.')
  }

  let effective
  try {
    effective = await cloneIfNeeded(body)
  } catch (error) {
    return fail(response, error.code || 'CLONE_FAILED', error.message, error.code === 'INVALID_INPUT' ? 400 : 502)
  }

  const result = await explainImpact({
    repo: effective.repo,
    report: reportBody,
    reportPath,
    budget: extractNumber(body, 'budget'),
    githubRepo: extractString(body, 'githubRepo'),
    trace: body.trace === true,
    model: typeof body.model === 'object' && body.model !== null ? body.model : undefined
  })

  ok(response, result)
}

async function handleCreateWorkspace(response, body) {
  const url = extractString(body, 'url')
  const localPath = extractString(body, 'localPath')

  if (!url && !localPath) {
    return fail(response, 'INVALID_INPUT', 'Either url (GitHub) or localPath (local directory) is required.')
  }

  if (localPath) {
    try {
      const ws = ensureLocalWorkspace(localPath)
      return ok(response, {
        dir: ws.dir,
        commit: ws.commit,
        ref: ws.ref,
        source: 'local',
        isGit: ws.isGit
      }, 201)
    } catch (error) {
      return fail(response, error.code || 'LOCAL_PATH_ERROR', error.message, 400)
    }
  }

  const parsed = parseGithubUrl(url)
  if (!parsed) {
    return fail(response, 'INVALID_INPUT', 'Could not parse url.')
  }

  try {
    const ws = await ensureWorkspace(parsed, {
      ref: extractString(body, 'ref'),
      depth: extractNumber(body, 'depth') ?? 1,
      token: extractString(body, 'token'),
      refresh: body.refresh === true,
      timeoutMs: extractNumber(body, 'timeoutMs') ?? 120_000
    })

    ok(response, {
      dir: ws.dir,
      commit: ws.commit,
      ref: ws.ref,
      url: ws.url,
      owner: ws.owner,
      repo: ws.repo,
      host: ws.host,
      clonedAt: ws.clonedAt,
      source: 'remote'
    }, 201)
  } catch (error) {
    fail(response, error.code || 'CLONE_FAILED', error.message, 502)
  }
}

async function handleDeleteWorkspace(response, body) {
  const dir = extractString(body, 'dir')
  if (!dir) {
    return fail(response, 'INVALID_INPUT', 'dir is required.')
  }

  const manifest = readManifest(dir)
  if (!manifest) {
    return fail(response, 'NOT_A_WORKSPACE', 'Directory does not contain a code-evolver manifest.', 404)
  }

  try {
    removeWorkspace(dir)
    ok(response, { removed: true, dir })
  } catch (error) {
    fail(response, error.code || 'REMOVE_FAILED', error.message, 500)
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const ROUTES = [
  { method: 'GET', path: '/api/health', handler: handleHealth },
  { method: 'GET', path: '/api/doctor', handler: handleDoctor },
  { method: 'POST', path: '/api/ask', handler: handleAsk },
  { method: 'POST', path: '/api/explain-impact', handler: handleExplainImpact },
  { method: 'POST', path: '/api/workspace', handler: handleCreateWorkspace },
  { method: 'DELETE', path: '/api/workspace', handler: handleDeleteWorkspace }
]

function route(method, pathname) {
  for (const entry of ROUTES) {
    if (entry.method === method && entry.path === pathname) return entry.handler
  }
  return null
}

function availableRoutes() {
  return ROUTES.map(entry => `${entry.method} ${entry.path}`).join(', ')
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * Create and start an HTTP server.
 *
 * @param {object} [options]
 * @param {number} [options.port=3000]          — listen port
 * @param {string} [options.host='127.0.0.1']   — listen address
 * @param {number} [options.bodyLimit=10MB]     — max request body bytes
 * @param {AbortSignal} [options.signal]        — shutdown signal
 * @returns {Promise<import('node:http').Server>}
 */
export async function serve(options = {}) {
  const port = options.port ?? 3000
  const host = options.host ?? '127.0.0.1'
  const bodyLimit = options.bodyLimit ?? 10 * 1024 * 1024
  const signal = options.signal ?? null

  const server = httpCreateServer(async (request, response) => {
    // CORS headers and preflight
    if (handleCors(request, response)) return

    const { method, pathname } = parseMethodAndUrl(request)
    const handler = route(method, pathname)

    if (!handler) {
      return jsonResponse(response, 404, {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `No handler for ${method} ${pathname}. Available: ${availableRoutes()}`
        }
      })
    }

    // Read body for POST/DELETE
    let body = {}
    if (method === 'POST' || method === 'DELETE') {
      try {
        const text = await readBody(request, bodyLimit)
        if (text.trim()) body = parseJsonBody(text)
      } catch (error) {
        if (error.code === 'PAYLOAD_TOO_LARGE') {
          return fail(response, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the size limit.', 413)
        }
        return fail(response, 'INVALID_JSON', error.message, 400)
      }
    }

    try {
      await handler(response, body)
    } catch (error) {
      // Known error from the library
      if (error instanceof CliError) {
        return fail(response, error.code, error.message, 400)
      }
      // Unexpected internal error
      console.error('Unhandled server error:', error)
      return fail(response, 'INTERNAL', error.message || 'Unexpected internal error.', 500)
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)

    if (signal) {
      signal.addEventListener('abort', () => { server.close() }, { once: true })
    }

    server.listen(port, host, () => { resolve(server) })
  })
}

// ---------------------------------------------------------------------------
// CLI entry point for `node src/server.mjs`
// ---------------------------------------------------------------------------

const SERVER_HELP = `code-evolver server ${VERSION}

Start the REST API server.

USAGE
  node src/server.mjs [--port PORT] [--host HOST]

OPTIONS
  --port PORT   Listen port (default: 3000)
  --host HOST   Listen address (default: 127.0.0.1)
`

function isMain(metaUrl) {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

async function serverMain() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(SERVER_HELP)
    process.exit(0)
  }

  let port = 3000
  let host = '127.0.0.1'

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && i + 1 < args.length) port = parseInt(args[i + 1], 10)
    if (args[i] === '--host' && i + 1 < args.length) host = args[i + 1]
  }

  if (Number.isNaN(port) || port < 1 || port > 65535) {
    console.error('Error: --port must be between 1 and 65535.')
    process.exit(1)
  }

  console.error(`code-evolver server ${VERSION} listening on http://${host}:${port}`)
  const server = await serve({ port, host })

  const shutdown = () => {
    console.error('\nShutting down...')
    server.close(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (isMain(import.meta.url)) {
  serverMain().catch(error => {
    console.error('Fatal server error:', error)
    process.exit(1)
  })
}
