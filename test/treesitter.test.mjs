import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { ask } from '../src/api.mjs'
import { buildIndex, retrieve } from '../src/retrieval.mjs'
import { readSnapshot, readSpan } from '../src/snapshot.mjs'
import { initRuntime, loadGrammar, resetRuntimeCacheForTests } from '../src/treesitter.mjs'

function makeMultiLangRepo(t) {
  const temp = realpathSync(tmpdir())
  const repo = mkdtempSync(join(temp, 'code-evolver-poly-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const write = (rel, text) => {
    const target = join(repo, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text, 'utf8')
  }
  const git = (...args) => {
    const res = spawnSync('git', [
      '-C', repo, '-c', 'user.name=Poly Test', '-c', 'user.email=poly@example.invalid',
      '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks',
      ...args
    ], { encoding: 'utf8', windowsHide: true })
    if (res.error || res.status !== 0) throw new Error(res.stderr || res.error?.message)
    return res.stdout.trim()
  }
  git('init', '--quiet')

  // JS / JSX (CRLF + BOM + Unicode)
  write('js/math.js', '\uFEFF// Computes scaled TTL\r\nexport function computeTtl(base) {\r\n  return base * 2\r\n}\r\nexport class CacheStore {\r\n  get(key) {\r\n    return key\r\n  }\r\n}\r\n')
  write('js/widget.jsx', 'import { computeTtl } from "./math.js"\nexport function Widget() {\n  return <div>{computeTtl(30)}</div>\n}\n')
  write('js/cjs_caller.cjs', 'const mod = require("./math")\nfunction runCjs() {\n  return mod.computeTtl(10)\n}\n')

  // Python (decorated class + method + relative import)
  write('pypkg/__init__.py', '')
  write('pypkg/core.py', '# Core helpers\ndef unique_py_helper(x):\n    return x + 1\n\nclass PyEngine:\n    def execute(self, val):\n        return val\n')
  write('pypkg/app.py', 'from .core import unique_py_helper\nimport external_missing_pkg\n\ndef run_py():\n    return unique_py_helper(42)\n')

  // Go (go.mod + cross-package + same-package)
  write('go.mod', 'module example.com/poly\n\ngo 1.22\n')
  write('goutil/helper.go', 'package goutil\n\ntype Store struct{}\n\nfunc (s *Store) Fetch(id string) string {\n\treturn id\n}\n\nfunc FormatKey(k string) string {\n\treturn "k:" + k\n}\n')
  write('gocmd/main.go', 'package main\n\nimport "example.com/poly/goutil"\n\nfunc main() {\n\t_ = goutil.FormatKey("abc")\n\tsamePkgHelper()\n}\n')
  write('gocmd/extra.go', 'package main\n\nfunc samePkgHelper() int {\n\treturn 7\n}\n')

  // Rust (mod + use crate:: + impl + attributes)
  write('src/lib.rs', 'pub mod engine;\nuse crate::engine::Runner;\n\npub fn boot_rust() {\n    Runner::start();\n}\n')
  write('src/engine.rs', 'pub struct Runner;\n\nimpl Runner {\n    #[inline]\n    pub fn start() -> i32 {\n        1\n    }\n}\n')

  // Negative-edge & multi-language collision files
  write('neg/dup_a.js', 'export function sharedDup() { return 1 }\n')
  write('neg/dup_b.js', 'export function sharedDup() { return 2 }\n')
  write('neg/caller.js', 'import missing from "external-pkg"\nfunction testNeg(sharedDup) {\n  return sharedDup()\n}\n')
  write('neg/collision.py', 'def computeTtl(x):\n    return x\n')

  // Ignored directories & env files
  write('target/debug/out.rs', 'fn ignored_target() {}\n')
  write('.venv/lib/site.py', 'def ignored_venv(): pass\n')
  write('.env.local', 'SECRET=123\n')

  git('add', '-A')
  git('commit', '--quiet', '-m', 'Initial polyglot commit')
  const baseCommit = git('rev-parse', 'HEAD')

  // Dirty worktree edit that must be ignored
  write('js/math.js', 'export function dirtyWorktreeOnly() {}\n')

  return { repo, baseCommit, write }
}

test('multi-language snapshot ingestion, exclusions, chunking, and cross-file references', async t => {
  const { repo, baseCommit } = makeMultiLangRepo(t)
  const snapshot = readSnapshot(repo, baseCommit)

  // Exclusions worked
  assert.equal(snapshot.files.has('target/debug/out.rs'), false)
  assert.equal(snapshot.files.has('.venv/lib/site.py'), false)
  assert.equal(snapshot.files.has('.env.local'), false)

  // Per-language counts
  assert.ok(snapshot.coverage.languages.javascript >= 2)
  assert.equal(snapshot.coverage.languages.jsx, 1)
  assert.ok(snapshot.coverage.languages.python >= 3)
  assert.ok(snapshot.coverage.languages.go >= 3)
  assert.ok(snapshot.coverage.languages.rust >= 2)

  // CRLF + BOM + dirty worktree isolation
  const mathSpan = readSpan(snapshot, 'js/math.js', 1, 4)
  assert.ok(mathSpan.includes('computeTtl'))
  assert.equal(mathSpan.includes('dirtyWorktreeOnly'), false)

  const index = await buildIndex(snapshot)
  assert.equal(index.coverage.parseErrors, 0)
  assert.deepEqual(index.coverage.syntaxFallbackFiles, [])

  const chunks = [...index.chunks.values()]
  const hasEdge = (fromPath, toPath, toSym) => {
    const srcChunks = chunks.filter(c => c.path === fromPath)
    const dstChunks = chunks.filter(c => c.path === toPath && (!toSym || c.symbol === toSym))
    return srcChunks.some(s => dstChunks.some(d => index.neighbors.get(s.id)?.has(d.id)))
  }

  // Cross-file edges across all 4 languages
  assert.ok(hasEdge('js/widget.jsx', 'js/math.js', 'computeTtl'))
  assert.ok(hasEdge('js/cjs_caller.cjs', 'js/math.js', 'computeTtl'))
  assert.ok(hasEdge('pypkg/app.py', 'pypkg/core.py', 'unique_py_helper'))
  assert.ok(hasEdge('gocmd/main.go', 'goutil/helper.go', 'FormatKey'))
  assert.ok(hasEdge('gocmd/main.go', 'gocmd/extra.go', 'samePkgHelper'))
  assert.ok(hasEdge('src/lib.rs', 'src/engine.rs', 'Runner::start'))

  // Qualified method symbols
  assert.ok(chunks.some(c => c.path === 'js/math.js' && c.symbol === 'CacheStore.get'))
  assert.ok(chunks.some(c => c.path === 'pypkg/core.py' && c.symbol === 'PyEngine.execute'))
  assert.ok(chunks.some(c => c.path === 'goutil/helper.go' && c.symbol === 'Store.Fetch'))
  assert.ok(chunks.some(c => c.path === 'src/engine.rs' && c.symbol === 'Runner::start'))

  // Negative edges: shadowed local & duplicate name must NOT link
  assert.equal(hasEdge('neg/caller.js', 'neg/dup_a.js'), false)
  assert.equal(hasEdge('neg/caller.js', 'neg/dup_b.js'), false)
  // Same name in Python must NOT link to JS
  assert.equal(hasEdge('js/widget.jsx', 'neg/collision.py'), false)

  // End-to-end ask() API works on non-TS languages
  const result = await ask({ repo, ref: baseCommit, question: 'Where is FormatKey defined?', limit: 6 })
  assert.ok(result.citations.some(c => c.path === 'goutil/helper.go'))
})

test('determinism: two builds of one snapshot produce identical chunks and edges', async t => {
  const { repo, baseCommit } = makeMultiLangRepo(t)
  const snapshot = readSnapshot(repo, baseCommit)
  const a = await buildIndex(snapshot)
  const b = await buildIndex(snapshot)
  assert.deepEqual([...a.chunks.keys()], [...b.chunks.keys()])
  const edgesOf = idx => [...idx.neighbors.entries()].map(([k, v]) => [k, [...v].sort()]).sort()
  assert.deepEqual(edgesOf(a), edgesOf(b))
})

test('syntax errors increment parseErrors once per file and keep lexical chunks', async () => {
  const snapshot = {
    commit: 'a'.repeat(40),
    files: new Map([
      ['broken.py', 'def valid_fn():\n    return 1\n\ndef broken_fn(:\n    pass\n']
    ]),
    directories: new Set(),
    coverage: { files: 1, languages: { python: 1 }, skippedCount: 0, skipped: [] }
  }
  const index = await buildIndex(snapshot)
  assert.equal(index.coverage.parseErrors, 1)
  assert.ok([...index.chunks.values()].some(c => c.text.includes('valid_fn')))
  const res = retrieve(index, 'valid_fn', { limit: 4 })
  assert.ok(res.ranked.length > 0)
})

test('missing/corrupt grammar fallback and runtime init retry after failure', async () => {
  resetRuntimeCacheForTests()
  let attempts = 0
  await assert.rejects(() => initRuntime(() => {
    attempts++
    throw new Error('simulated init failure')
  }))
  assert.equal(attempts, 1)
  // Retry succeeds after rejection cleared cache
  await initRuntime()

  const snapshot = {
    commit: 'b'.repeat(40),
    files: new Map([['app.py', 'def hello():\n    return "world"\n']]),
    directories: new Set(),
    coverage: { files: 1, languages: { python: 1 }, skippedCount: 0, skipped: [] }
  }
  const index = await buildIndex(snapshot, undefined, {
    grammarLoader: async () => { throw new Error('corrupt_wasm') }
  })
  assert.deepEqual(index.coverage.syntaxFallbackFiles, [{ path: 'app.py', reason: 'corrupt_wasm' }])
  assert.ok([...index.chunks.values()].some(c => c.text.includes('hello')))

  await assert.rejects(() => loadGrammar('nonexistent.wasm'))
})

test('pathological input: oversized line, deeply nested AST, edge cap, and WASM cleanup', async () => {
  const longLine = 'const x = "' + 'a'.repeat(13_000) + '";\n'
  const deep = 'fn deep() {\n' + '('.repeat(300) + '1' + ')'.repeat(300) + ';\n}\n'
  const snapshot = {
    commit: 'c'.repeat(40),
    files: new Map([
      ['minified.js', longLine],
      ['deep.rs', deep],
      ['a.py', 'from b import target_fn\ndef call_a():\n    return target_fn()\n'],
      ['b.py', 'def target_fn():\n    return 1\n']
    ]),
    directories: new Set(),
    coverage: { files: 4, languages: { javascript: 1, rust: 1, python: 2 }, skippedCount: 0, skipped: [] }
  }
  const index = await buildIndex(snapshot, undefined, { maxEdges: 1 })
  assert.ok(index.coverage.syntaxFallbackFiles.some(f => f.path === 'minified.js' && f.reason === 'oversized_line'))
  assert.ok(index.coverage.oversizedLines >= 1)
  assert.equal(index.coverage.edgeLimitReached, true)
  assert.ok([...index.chunks.values()].some(c => c.path === 'deep.rs' && c.symbol === 'deep'))
})
