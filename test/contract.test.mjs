/**
 * Phase 0 Cross-Runtime Contract Test.
 *
 * Verifies that Python writes a valid manifest.json + CURRENT.json,
 * and Node.js validates it via src/generated/validators.mjs.
 * Throws CliError('STALE_SNAPSHOT', ...) on any hash mismatch.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { validate, assertMatchingSnapshot, isValidSnapshotHash } from '../src/generated/validators.mjs'
import {
  createStaging,
  readCurrentSnapshot,
  snapshotDir,
} from '../src/artifact-store.mjs'

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const STUB_WRITER = join(PROJECT_ROOT, 'code_evolver', 'py', 'stub_writer.py')

// Unique isolated directory for each test run (avoid stale state from crashed runs)
const TEST_RUN_ID = `contract_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
const TEST_ARTIFACTS = join(PROJECT_ROOT, `.analysis_artifacts_${TEST_RUN_ID}`)

// ---------------------------------------------------------------------------
// Static tests (no artifact store dependency) — run first, concurrently
// ---------------------------------------------------------------------------

test('Phase 0 — Snapshot hash validation', () => {
  assert.ok(isValidSnapshotHash('a'.repeat(64)), 'Valid 64-char hex hash')
  assert.equal(isValidSnapshotHash(''), false, 'Empty string rejected')
  assert.equal(isValidSnapshotHash('short'), false, 'Short string rejected')
  assert.equal(isValidSnapshotHash('x'.repeat(64)), false, 'Non-hex chars rejected')
  assert.equal(isValidSnapshotHash('a'.repeat(63)), false, '63 chars rejected')
  assert.equal(isValidSnapshotHash('a'.repeat(65)), false, '65 chars rejected')
})

test('Phase 0 — Validator structural checks work', () => {
  const validHeader = {
    schema_version: 1,
    snapshot_hash: 'a'.repeat(64),
    base_snapshot_hash: null,
    analyzer_version: '0.1.0',
    coverage: { status: 'complete', scope: 'test', gaps: [] },
    capabilities: {},
  }

  let r = validate('ArtifactHeader', validHeader)
  assert.ok(r.valid, `Valid header should pass: ${r.errors}`)

  r = validate('ArtifactHeader', { ...validHeader, snapshot_hash: undefined })
  assert.equal(r.valid, false, 'Missing snapshot_hash should fail')

  r = validate('ArtifactHeader', { ...validHeader, schema_version: 'not-a-number' })
  assert.equal(r.valid, false, 'Wrong type should fail')

  r = validate('ArtifactHeader', { ...validHeader, snapshot_hash: 'not-a-valid-hash' })
  assert.equal(r.valid, false, 'Bad pattern should fail')
})

test('Phase 0 — Snapshot hash determinism', async () => {
  const { computeSnapshotHash } = await import('../src/snapshot-hash.mjs')

  const files = new Map([
    ['test/a.js', 'const x = 1;\n'],
    ['test/b.js', 'const y = 2;\n'],
  ])
  const h1 = computeSnapshotHash({ mode: 'working_tree', files })
  assert.equal(h1.mode, 'working_tree')
  assert.match(h1.hex, /^[a-f0-9]{64}$/)

  const h2 = computeSnapshotHash({ mode: 'working_tree', files })
  assert.equal(h1.hex, h2.hex)

  const other = new Map([['test/a.js', 'const x = 999;\n']])
  const h3 = computeSnapshotHash({ mode: 'working_tree', files: other })
  assert.notEqual(h1.hex, h3.hex)
})

// ---------------------------------------------------------------------------
// Sequential integration tests (share a single artifact store directory)
// ---------------------------------------------------------------------------

test('Phase 0 — Cross-runtime contract (Python → manifest → publish → detect stale)', async () => {
  // Set up isolated artifacts directory
  const previous = process.env.CODE_EVOLVER_ARTIFACTS
  process.env.CODE_EVOLVER_ARTIFACTS = TEST_ARTIFACTS
  try { rmSync(TEST_ARTIFACTS, { recursive: true, force: true }) } catch {}
  mkdirSync(TEST_ARTIFACTS, { recursive: true })

  try {
    // ── Part A: Python stub writes valid manifest.json ─────────────────
    const staging = createStaging()

    const result = spawnSync('python', [
      '-u', STUB_WRITER,
      '--staging-dir', staging.path,
    ], {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    })

    assert.equal(result.status, 0, `Python stub failed:\n${result.stderr}`)
    assert.ok(result.stdout.includes('PYTHON_ANALYZER_COMPLETE'),
      `Python did not complete:\n${result.stdout}`)

    const manifestPath = join(staging.path, 'manifest.json')
    assert.ok(existsSync(manifestPath), 'manifest.json was not written by Python')

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.ok(manifest.header, 'manifest must have a header')
    assert.equal(manifest.header.schema_version, 1, 'schema_version must be 1')

    const validation = validate('ArtifactManifest', manifest)
    assert.ok(validation.valid, `manifest.json failed validation: ${validation.errors.join(', ')}`)
    assert.match(manifest.header.snapshot_hash, /^[a-f0-9]{64}$/, 'snapshot_hash must be 64 hex chars')

    const hash = manifest.header.snapshot_hash
    staging.publish(hash)

    const current = readCurrentSnapshot()
    assert.ok(current, 'CURRENT.json must exist after publish')
    assert.equal(current.snapshot_hash, hash, 'CURRENT.json hash must match manifest hash')

    // ── Part B: Node.js detects stale snapshot (STALE_SNAPSHOT) ─────────
    assertMatchingSnapshot(manifest, hash)

    const wrongHash = 'a'.repeat(64)
    try {
      assertMatchingSnapshot(manifest, wrongHash)
      assert.fail('Should have thrown STALE_SNAPSHOT')
    } catch (error) {
      assert.equal(error.code, 'STALE_SNAPSHOT')
      assert.ok(error.message.includes('Snapshot hash mismatch'))
    }

    // ── Part C: Artifact store lifecycle ─────────────────────────────────
    const { listSnapshots, snapshotExists } = await import('../src/artifact-store.mjs')

    assert.ok(snapshotExists(hash), 'Snapshot must exist after publish')
    const snapshots = listSnapshots()
    assert.equal(snapshots.length, 1)
    assert.equal(snapshots[0], hash)

    // Create a second snapshot by manually creating a staging dir
    const hash2 = '2222222222222222222222222222222222222222222222222222222222222222'
    const staging2 = createStaging()
    // Write a minimal manifest so the directory is non-empty
    mkdirSync(join(staging2.path, 'dummy'), { recursive: true })
    staging2.publish(hash2)

    assert.ok(snapshotExists(hash2))
    assert.equal(listSnapshots().length, 2)

  } finally {
    // Clean up
    try { rmSync(TEST_ARTIFACTS, { recursive: true, force: true }) } catch {}
    if (previous) {
      process.env.CODE_EVOLVER_ARTIFACTS = previous
    } else {
      delete process.env.CODE_EVOLVER_ARTIFACTS
    }
  }
})
