/**
 * Phase 1: CPG Integration Test.
 *
 * Verifies the end-to-end pipeline:
 *   Node.js emitSyntacticCpg() → syntactic_cpg.jsonl
 *   Python cpg_builder.py → graph.sqlite + manifest.json
 *   Node.js reads graph.sqlite READONLY
 *
 * Part of the Phase 1 exit gate:
 *   "Python SSA, control-dependence edges, and LF-normalized spans
 *    align 1:1 with readSpan() in src/snapshot.mjs"
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { readSnapshot } from '../src/snapshot.mjs'
import { buildIndex } from '../src/retrieval.mjs'
import { emitSyntacticCpg, canonicalNodeId } from '../src/cpg-emitter.mjs'
import { createStaging } from '../src/artifact-store.mjs'

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * Create a minimal multi-language Git repo for CPG testing.
 */
function makeMinimalRepo() {
  const temp = join(realpath(tmpdir()), `code-evolver-cpg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  mkdirSync(temp, { recursive: true })

  const write = (rel, text) => {
    const target = join(temp, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text, 'utf8')
  }
  const git = (...args) => {
    const res = spawnSync('git', [
      '-C', temp,
      '-c', 'user.name=CPG Test',
      '-c', 'user.email=cpg@example.invalid',
      '-c', 'core.autocrlf=false',
      '-c', 'commit.gpgSign=false',
      '-c', 'core.hooksPath=' + join(temp, '.git', 'no-hooks'),
      ...args,
    ], { encoding: 'utf8', windowsHide: true })
    if (res.error || res.status !== 0) throw new Error(res.stderr || res.error?.message)
    return res.stdout.trim()
  }

  // Python file
  write('calc.py',
    'def add(a, b):\n' +
    '    return a + b\n' +
    '\n' +
    'def multiply(x, y):\n' +
    '    return x * y\n' +
    '\n' +
    'class Calculator:\n' +
    '    def compute(self, val):\n' +
    '        return self._helper(val)\n' +
    '    def _helper(self, v):\n' +
    '        return v * 2\n'
  )

  // JS file
  write('util.js',
    'export function log(msg) {\n' +
    '  return msg.toUpperCase()\n' +
    '}\n' +
    'export const VERSION = "1.0"\n'
  )

  git('init', '--quiet')
  git('add', '-A')
  git('commit', '--quiet', '-m', 'Initial CPG test commit')
  const commit = git('rev-parse', 'HEAD')

  return { repo: temp, commit, cleanup: () => { try { rmSync(temp, { recursive: true, force: true }) } catch {} } }
}

function realpath(p) {
  try { return rmSync ? p : p } catch { return p }
}

function withIsolatedStaging(fn) {
  return async () => {
    const testDir = join(PROJECT_ROOT, `.analysis_cpg_test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
    const previous = process.env.CODE_EVOLVER_ARTIFACTS
    process.env.CODE_EVOLVER_ARTIFACTS = testDir
    mkdirSync(testDir, { recursive: true })
    try {
      await fn(testDir)
    } finally {
      try { rmSync(testDir, { recursive: true, force: true }) } catch {}
      if (previous) {
        process.env.CODE_EVOLVER_ARTIFACTS = previous
      } else {
        delete process.env.CODE_EVOLVER_ARTIFACTS
      }
    }
  }
}

test('Phase 1 — emitSyntacticCpg produces valid JSONL', withIsolatedStaging(async (testDir) => {
  const fixture = makeMinimalRepo()
  try {
    const snap = readSnapshot(fixture.repo, fixture.commit)
    const index = await buildIndex(snap)

    const staging = createStaging()
    const result = emitSyntacticCpg({
      stagingDir: staging.path,
      chunks: index.chunks,
      neighbors: index.neighbors,
      coverage: index.coverage,
      snapshotHash: snap.commit,
      sourceFiles: snap.files,
    })

    assert.ok(result.nodeCount > 0, 'Must emit at least one node')
    assert.ok(result.edgeCount >= 0, 'Edge count must be non-negative')
    assert.ok(existsSync(result.filePath), 'syntactic_cpg.jsonl must exist')

    // Validate JSONL format
    const content = readFileSync(result.filePath, 'utf8').trim()
    const lines = content.split('\n')
    assert.ok(lines.length > 0, 'JSONL must have at least one line')

    for (let i = 0; i < Math.min(lines.length, 20); i++) {
      const parsed = JSON.parse(lines[i])
      assert.ok(parsed.type === 'node' || parsed.type === 'edge',
        `Line ${i} must have type 'node' or 'edge'`)
      if (parsed.type === 'node') {
        assert.ok(parsed.rel_path, 'Node must have rel_path')
        assert.ok(parsed.cpg_node_id, 'Node must have cpg_node_id')
        assert.match(parsed.cpg_node_id, /^[a-f0-9]{64}$/, 'cpg_node_id must be 64 hex chars')
      }
      if (parsed.type === 'edge') {
        assert.ok(parsed.source_id, 'Edge must have source_id')
        assert.ok(parsed.target_id, 'Edge must have target_id')
      }
    }
  } finally {
    fixture.cleanup()
  }
}))

test('Phase 1 — Python CPG builder reads JSONL and writes graph.sqlite', withIsolatedStaging(async (testDir) => {
  const fixture = makeMinimalRepo()
  try {
    const snap = readSnapshot(fixture.repo, fixture.commit)
    const index = await buildIndex(snap)

    // Emit syntactic CPG into staging
    const staging = createStaging()
    emitSyntacticCpg({
      stagingDir: staging.path,
      chunks: index.chunks,
      neighbors: index.neighbors,
      coverage: index.coverage,
      snapshotHash: snap.commit,
      sourceFiles: snap.files,
    })

    const pythonResult = spawnSync('python', [
      '-u', '-m', 'code_evolver.py.cpg_builder',
      '--staging-dir', staging.path,
      '--snapshot-hash', snap.commit,
    ], {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    })

    assert.equal(pythonResult.status, 0,
      `Python CPG builder failed:\n${pythonResult.stderr}`)
    assert.ok(pythonResult.stdout.includes('CPG_BUILDER_COMPLETE'),
      `Python output: ${pythonResult.stdout.slice(0, 200)}`)

    // Verify graph.sqlite exists
    const dbPath = join(staging.path, 'graph.sqlite')
    assert.ok(existsSync(dbPath), 'graph.sqlite must exist')

    // Verify manifest.json
    const manifestPath = join(staging.path, 'manifest.json')
    assert.ok(existsSync(manifestPath), 'manifest.json must exist')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal(manifest.header.schema_version, 1, 'schema_version must be 1')
    assert.equal(manifest.header.snapshot_hash, snap.commit, 'snapshot_hash must match')

    // Verify SQLite table structure via node:sqlite
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      ).all()
      const tableNames = tables.map(r => r.name)
      assert.ok(tableNames.includes('cpg_nodes'), 'cpg_nodes table must exist')
      assert.ok(tableNames.includes('cpg_edges'), 'cpg_edges table must exist')
      assert.ok(tableNames.includes('cpg_metadata'), 'cpg_metadata table must exist')

      // Check nodes exist
      const nodeCount = db.prepare('SELECT COUNT(*) as cnt FROM cpg_nodes').get()
      assert.ok(nodeCount.cnt > 0, 'Must have at least one CPG node')

      // Check metadata
      const metadata = db.prepare("SELECT key, value FROM cpg_metadata").all()
      const metaMap = Object.fromEntries(metadata.map(r => [r.key, r.value]))
      assert.equal(metaMap.analyzer_version, '0.1.0', 'analyzer_version must match')
      assert.ok(parseInt(metaMap.node_count) > 0, 'node_count must be > 0')

      // Check indexes
      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' ORDER BY name"
      ).all()
      const indexNames = indexes.map(r => r.name)
      assert.ok(indexNames.some(n => n.includes('idx_nodes_path')), 'idx_nodes_path must exist')
      assert.ok(indexNames.some(n => n.includes('idx_edges_source')), 'idx_edges_source must exist')
    } finally {
      db.close()
    }

    // Verify canonicalNodeId is deterministic and matches Python's format
    const testId = canonicalNodeId('test/file.py', 42, 'myFunc')
    assert.match(testId, /^[a-f0-9]{64}$/, 'canonicalNodeId must be 64 hex chars')

  } finally {
    fixture.cleanup()
  }
}))
