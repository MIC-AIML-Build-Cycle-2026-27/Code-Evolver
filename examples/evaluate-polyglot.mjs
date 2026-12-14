import { performance } from 'node:perf_hooks'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readSnapshot } from '../src/snapshot.mjs'
import { buildIndex, retrieve } from '../src/retrieval.mjs'

function makePolyFixture() {
  const temp = realpathSync(tmpdir())
  const repo = mkdtempSync(join(temp, 'code-evolver-poly-eval-'))
  const write = (rel, text) => {
    const target = join(repo, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text, 'utf8')
  }
  const git = (...args) => {
    const res = spawnSync('git', [
      '-C', repo, '-c', 'user.name=Poly Eval', '-c', 'user.email=eval@example.invalid',
      '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks',
      ...args
    ], { encoding: 'utf8', windowsHide: true })
    if (res.error || res.status !== 0) throw new Error(res.stderr || res.error?.message)
    return res.stdout.trim()
  }
  git('init', '--quiet')
  write('js/store.js', 'export function allocateSessionTtl(seed) {\n  return seed * 10\n}\n')
  write('js/app.jsx', 'import { allocateSessionTtl } from "./store.js"\nexport function SessionPanel() {\n  return <span>{allocateSessionTtl(6)}</span>\n}\n')
  write('pypkg/__init__.py', '')
  write('pypkg/tokens.py', 'def mint_ephemeral_token(user_id):\n    return "tok:" + user_id\n')
  write('pypkg/auth.py', 'from .tokens import mint_ephemeral_token\ndef login_handler(uid):\n    return mint_ephemeral_token(uid)\n')
  write('go.mod', 'module example.com/evalpoly\n\ngo 1.22\n')
  write('goutil/net.go', 'package goutil\nfunc DialUpstreamPool(addr string) string {\n\treturn addr\n}\n')
  write('gocmd/srv.go', 'package main\nimport "example.com/evalpoly/goutil"\nfunc StartServer() string {\n\treturn goutil.DialUpstreamPool("127.0.0.1")\n}\n')
  write('src/lib.rs', 'pub mod crypto;\nuse crate::crypto::SealBox;\npub fn encrypt_frame() {\n    SealBox::seal();\n}\n')
  write('src/crypto.rs', 'pub struct SealBox;\nimpl SealBox {\n    pub fn seal() -> bool {\n        true\n    }\n}\n')
  // Noise files sharing generic terms for negative/regression evaluation
  write('js/noise.js', 'export function panelHelper() { return 1 }\n')
  git('add', '-A')
  git('commit', '--quiet', '-m', 'Poly eval fixture')
  const commit = git('rev-parse', 'HEAD')
  return { repo, commit, cleanup: () => rmSync(repo, { recursive: true, force: true }) }
}

const cases = [
  ['js-jsx-caller', 'Where is SessionPanel implemented and what TTL allocator does it call?', [['js/app.jsx', 2], ['js/store.js', 1]]],
  ['py-import-chain', 'Where does login_handler get its token?', [['pypkg/auth.py', 2], ['pypkg/tokens.py', 1]]],
  ['go-cross-pkg', 'How does StartServer connect to the upstream pool?', [['gocmd/srv.go', 3], ['goutil/net.go', 2]]],
  ['rust-impl-call', 'Where is encrypt_frame implemented and how does it seal?', [['src/lib.rs', 3], ['src/crypto.rs', 3]]],
  ['js-noise-only', 'Where is panelHelper defined?', [['js/noise.js', 1]]]
]

const fixture = makePolyFixture()
const k = 4
try {
  const memBefore = process.memoryUsage().rss
  const t0 = performance.now()
  const snapshot = readSnapshot(fixture.repo, fixture.commit)
  const index = await buildIndex(snapshot)
  const indexMs = performance.now() - t0
  const memAfter = process.memoryUsage().rss

  const summary = []
  for (const [method, graph] of [['keyword', false], ['keyword_and_graph', true]]) {
    let recallSum = 0
    let mrrSum = 0
    const rows = []
    for (const [id, question, expected] of cases) {
      const ranked = retrieve(index, question, { limit: k, graph }).ranked
      const selected = ranked.map(item => index.chunks.get(item.id))
      const hits = expected.filter(([path, line]) =>
        selected.some(c => c.path === path && c.startLine <= line && c.endLine >= line))
      const recall = hits.length / expected.length
      let rr = 0
      for (let i = 0; i < selected.length; i++) {
        const c = selected[i]
        if (expected.some(([path, line]) => c.path === path && c.startLine <= line && c.endLine >= line)) {
          rr = 1 / (i + 1)
          break
        }
      }
      recallSum += recall
      mrrSum += rr
      rows.push({ id, recall, reciprocalRank: rr, found: hits.length, expected: expected.length })
    }
    summary.push({
      method,
      k,
      meanRecallAtK: Number((recallSum / cases.length).toFixed(4)),
      mrr: Number((mrrSum / cases.length).toFixed(4)),
      rows
    })
  }
  process.stdout.write(JSON.stringify({
    study: 'polyglot retrieval',
    indexMs: Number(indexMs.toFixed(2)),
    rssDeltaMiB: Number(((memAfter - memBefore) / (1024 * 1024)).toFixed(2)),
    languages: index.coverage.languages,
    summary
  }, null, 2) + '\n')
} finally {
  fixture.cleanup()
}
