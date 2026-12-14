/**
 * Windows-Safe Atomic Artifact Store.
 *
 * Immutable staging layout:
 *   .analysis_artifacts/
 *     .staging-<uuid>/    ← all writes happen here
 *     <snapshot_hash>/    ← atomically published from staging
 *     CURRENT.json        ← pointer to current <snapshot_hash>/
 *     cache.sqlite        ← per-file LF-SHA256 cache (WAL mode, 500 MB cap)
 *
 * No symlinks — uses CURRENT.tmp → atomic rename for the pointer.
 * Readers only ever open published, immutable <snapshot_hash>/ directories READONLY.
 */

import { randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, renameSync, readFileSync, writeFileSync,
  rmSync, readdirSync, statSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Resolve artifacts root at call time so tests can override via process.env
function artifactsRoot() {
  return process.env.CODE_EVOLVER_ARTIFACTS || resolve(
    process.cwd(),
    '.analysis_artifacts',
  )
}

const CURRENT_FILE = 'CURRENT.json'
const STAGING_PREFIX = '.staging-'
const CACHE_DB = 'cache.sqlite'
const MAX_CACHE_BYTES = 500 * 1024 * 1024  // 500 MB
const DEFAULT_KEEP = 10

/** Path to the artifacts root directory. */
export { artifactsRoot }

/** Path to a specific snapshot artifact directory. */
export function snapshotDir(snapshotHash) {
  return join(artifactsRoot(), snapshotHash)
}

/** Path to a staging directory. */
function stagingDir(uuid) {
  return join(artifactsRoot(), `${STAGING_PREFIX}${uuid}`)
}

/** Path to the CURRENT.json pointer. */
function currentPath() {
  return join(artifactsRoot(), CURRENT_FILE)
}

/** Path to the CURRENT.tmp temporary pointer. */
function currentTmpPath() {
  return join(artifactsRoot(), `${CURRENT_FILE}.tmp`)
}

/** Path to the cache database. */
function cacheDbPath() {
  return join(artifactsRoot(), CACHE_DB)
}

// ---------------------------------------------------------------------------
// CURRENT.json pointer
// ---------------------------------------------------------------------------

/**
 * Read the current active snapshot hash from CURRENT.json.
 * Returns null if no valid CURRENT.json exists.
 */
export function readCurrentSnapshot() {
  try {
    const data = JSON.parse(readFileSync(currentPath(), 'utf8'))
    if (data && typeof data.snapshot_hash === 'string' && data.snapshot_hash.length === 64) {
      return data
    }
    return null
  } catch {
    return null
  }
}

/**
 * Write CURRENT.json atomically via CURRENT.tmp → rename.
 * This is the Windows-safe equivalent of a symlink update.
 */
export function writeCurrentSnapshot(snapshotHash, metadata = {}) {
  const data = {
    snapshot_hash: snapshotHash,
    updated_at: new Date().toISOString(),
    ...metadata,
  }
  const tmpPath = currentTmpPath()
  const finalPath = currentPath()
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmpPath, finalPath)
}

// ---------------------------------------------------------------------------
// Staging lifecycle
// ---------------------------------------------------------------------------

/**
 * Create a new staging directory with a unique UUID.
 * Returns { uuid, path, publish(snapshotHash), discard(), touchHeartbeat() }.
 */
export function createStaging() {
  const uuid = randomUUID()
  const dir = stagingDir(uuid)
  mkdirSync(dir, { recursive: true })

  /** Heartbeat file written periodically by the Python subprocess. */
  const heartbeatPath = join(dir, 'heartbeat')

  return {
    uuid,
    path: dir,

    /**
     * Touch the heartbeat file (called by the subprocess guard).
     */
    touchHeartbeat() {
      try {
        writeFileSync(heartbeatPath, Date.now().toString(), 'utf8')
      } catch {
        // Best-effort if the process is being killed
      }
    },

    /**
     * Publish the staging directory atomically.
     * Renames .staging-<uuid>/ → <snapshot_hash>/, then updates CURRENT.json.
     * Throws if the target already exists.
     */
    publish(snapshotHash) {
      const target = snapshotDir(snapshotHash)
      if (existsSync(target)) {
        throw new Error(`Snapshot ${snapshotHash.slice(0, 12)} already exists in artifacts`)
      }
      renameSync(dir, target)
      writeCurrentSnapshot(snapshotHash)
      return target
    },

    /**
     * Discard the staging directory (e.g., after a timeout or error).
     */
    discard() {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup
      }
    },
  }
}

/**
 * Read the heartbeat from a staging directory.
 * Returns null if the heartbeat file is missing or corrupt.
 */
export function readStagingHeartbeat(stagingPath) {
  try {
    const text = readFileSync(join(stagingPath, 'heartbeat'), 'utf8').trim()
    const ts = Number(text)
    return Number.isFinite(ts) ? ts : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// LRU Pruner
// ---------------------------------------------------------------------------

/**
 * Prune old snapshot directories, keeping only the most recent N.
 * Skips .staging-* directories and CURRENT.json.
 * Default: keep 10.
 */
export function pruneArtifacts(keep = DEFAULT_KEEP) {
  const root = artifactsRoot()
  if (!existsSync(root)) return []

  const entries = readdirSync(root, { withFileTypes: true })
  const snapshots = entries
    .filter(e => e.isDirectory() && !e.name.startsWith(STAGING_PREFIX) && e.name.length === 64)
    .map(e => ({
      hash: e.name,
      path: join(root, e.name),
      mtime: statSync(join(root, e.name)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime)

  if (snapshots.length <= keep) return []

  const toRemove = snapshots.slice(keep)
  for (const entry of toRemove) {
    try {
      rmSync(entry.path, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup
    }
  }
  return toRemove.map(e => e.hash)
}

// ---------------------------------------------------------------------------
// Per-file Cache (cache.sqlite)
// ---------------------------------------------------------------------------

let cacheDb = null

/**
 * Open (or create) the per-file cache database.
 * Uses WAL mode for concurrent read safety.
 * Only Python writes; Node.js only reads.
 */
function openCacheDb() {
  if (cacheDb) return cacheDb
  const root = artifactsRoot()
  mkdirSync(root, { recursive: true })
  cacheDb = new DatabaseSync(cacheDbPath())
  cacheDb.exec('PRAGMA journal_mode=WAL')
  cacheDb.exec(`
    CREATE TABLE IF NOT EXISTS file_cache (
      lf_sha256 TEXT PRIMARY KEY,
      analyzer_version TEXT NOT NULL,
      graph_subgraph BLOB,
      created_at INTEGER NOT NULL,
      file_size INTEGER NOT NULL
    )
  `)
  cacheDb.exec(`
    CREATE TABLE IF NOT EXISTS cache_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
  cacheDb.exec(`
    INSERT OR IGNORE INTO cache_metadata (key, value) VALUES ('total_bytes', '0')
  `)
  return cacheDb
}

/**
 * Check if a file's LF-SHA256 is cached.
 * Returns the cached data or null.
 */
export function checkFileCache(lfSha256) {
  try {
    const db = openCacheDb()
    const stmt = db.prepare(
      'SELECT analyzer_version, graph_subgraph FROM file_cache WHERE lf_sha256 = ?',
    )
    const row = stmt.get(lfSha256)
    if (!row) return null
    return {
      analyzerVersion: row.analyzer_version,
      subgraph: row.graph_subgraph,
    }
  } catch {
    return null
  }
}

/**
 * Store a per-file analysis result in the cache.
 * Enforces the 500 MB cap by evicting oldest entries.
 */
export function storeFileCache(lfSha256, analyzerVersion, subgraph) {
  try {
    const db = openCacheDb()
    const size = Buffer.byteLength(subgraph || '')

    const metaStmt = db.prepare("SELECT value FROM cache_metadata WHERE key = 'total_bytes'")
    const totalBytes = Number(metaStmt.get()?.value || 0)

    if (totalBytes + size > MAX_CACHE_BYTES) {
      evictOldestCacheEntries(db, size)
    }

    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO file_cache (lf_sha256, analyzer_version, graph_subgraph, created_at, file_size)
      VALUES (?, ?, ?, ?, ?)
    `)
    insertStmt.run(lfSha256, analyzerVersion, subgraph, Date.now(), size)

    db.exec(`UPDATE cache_metadata SET value = CAST(CAST((SELECT value FROM cache_metadata WHERE key = 'total_bytes') AS INTEGER) + ${size} AS TEXT) WHERE key = 'total_bytes'`)
  } catch {
    // Best-effort caching
  }
}

/**
 * Evict oldest cache entries until the new entry fits.
 */
function evictOldestCacheEntries(db, neededSize) {
  const selectStmt = db.prepare(
    'SELECT lf_sha256, file_size FROM file_cache ORDER BY created_at ASC LIMIT 100',
  )
  const deleteStmt = db.prepare('DELETE FROM file_cache WHERE lf_sha256 = ?')

  let freed = 0
  for (const row of selectStmt.all()) {
    if (freed >= neededSize) break
    deleteStmt.run(row.lf_sha256)
    freed += row.file_size
    db.exec(`UPDATE cache_metadata SET value = CAST(CAST((SELECT value FROM cache_metadata WHERE key = 'total_bytes') AS INTEGER) - ${row.file_size} AS TEXT) WHERE key = 'total_bytes'`)
  }
}

/**
 * Close the cache database.
 */
export function closeCache() {
  if (cacheDb) {
    try { cacheDb.close() } catch {}
    cacheDb = null
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * Check if a snapshot hash directory exists.
 */
export function snapshotExists(snapshotHash) {
  return existsSync(snapshotDir(snapshotHash))
}

/**
 * Ensure the artifacts root exists.
 */
export function ensureArtifactsRoot() {
  const root = artifactsRoot()
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true })
  }
}

/**
 * List all published snapshot hashes.
 */
export function listSnapshots() {
  const root = artifactsRoot()
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith(STAGING_PREFIX) && e.name.length === 64)
    .map(e => e.name)
    .sort()
}
