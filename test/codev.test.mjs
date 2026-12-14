import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Shell } from '../interactive/shell.mjs'
import { listSessions, newSession, saveSession } from '../interactive/sessions.mjs'
import { terminal } from '../interactive/terminal.mjs'
import { applyEdit, openWorkspace, proposeEdit } from '../interactive/workspace.mjs'

const entry = fileURLToPath(new URL('../interactive/codev.mjs', import.meta.url))

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'codev-test-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const root = join(directory, 'repo')
  mkdirSync(root)
  const state = join(directory, 'state')
  return { root, state }
}

function launch({ root, state }, argv, input, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [entry, ...argv], {
      cwd: root, env: { ...process.env, CODEV_STATE_DIR: state, CODEV_REPO: root, ...extraEnv },
      timeout: 20_000, windowsHide: true
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || stdout || error.message, { cause: error }))
      else resolve(stdout)
    })
    child.stdin.end(input)
  })
}

test('codev opens the working tree, retrieves pinned evidence, and resumes exported transcripts', async t => {
  const sandbox = fixture(t)
  const file = join(sandbox.root, 'cache.ts')
  writeFileSync(file, 'export const cacheTTL = 60\n')
  const git = (...args) => execFileSync('git', args, { cwd: sandbox.root, stdio: 'pipe' })
  git('init', '-q')
  git('add', 'cache.ts')
  git('-c', 'user.name=Codev Test', '-c', 'user.email=codev@example.test', 'commit', '-qm', 'Add cache')
  writeFileSync(file, 'export const cacheTTL = 120 // unpublished\n')

  const output = await launch(sandbox, ['--no-color'], [
    '/help read', '/files', '/search unpublished', '/read cache.ts 1 1',
    '/diff', '/evidence Where is cacheTTL defined?', '/rename Cache investigation',
    '/export transcript.txt', '/exit', ''
  ].join('\n'), { FORCE_COLOR: '1' })
  assert.match(output, /\/read <path>/u)
  assert.match(output, /cache\.ts:1 .*unpublished/u)
  assert.match(output, /\+export const cacheTTL = 120/u)
  assert.match(output, /Pinned evidence · evidence only/u)
  assert.match(output, /\[1\] cache\.ts:1/u)
  assert.doesNotMatch(output, /\x1b/u)
  assert.match(readFileSync(join(sandbox.root, 'transcript.txt'), 'utf8'), /Cache investigation[\s\S]+\/search unpublished/u)

  const resumed = await launch(sandbox, ['--resume', 'latest'], '/transcript\n/sessions\n/exit\n')
  assert.match(resumed, /Resumed [0-9a-f]{8} · Cache investigation/u)
  assert.match(resumed, /\/evidence Where is cacheTTL defined\?/u)
})

test('simultaneous session writers preserve both transcripts', t => {
  const { root, state } = fixture(t)
  const session = newSession(openWorkspace(root).root)
  saveSession(state, session)
  const input = new PassThrough()
  const output = new PassThrough()
  const readline = createInterface({ input, output })
  t.after(() => readline.close())
  const shell = new Shell({ directory: root, flags: {}, ui: terminal(output, true),
    readline, interactive: false, stateDirectory: state })
  shell.resume(session.id)
  session.title = 'First writer'
  saveSession(state, session)
  shell.rename('Second writer')
  assert.notEqual(shell.session.id, session.id)
  assert.deepEqual(listSessions(state, session.root).map(item => item.title).sort(), ['First writer', 'Second writer'])
})

test('codev applies and undoes an approved live edit, with bold and color rendered', async t => {
  const { root, state } = fixture(t)
  const input = new PassThrough()
  const output = new PassThrough()
  output.isTTY = true
  const ansiEnvironment = Object.hasOwn(process.env, 'NO_COLOR') || process.env.TERM === 'dumb' || process.env.FORCE_COLOR === '0'
  let printed = ''
  const readline = createInterface({ input, output, terminal: true })
  const shell = new Shell({ directory: root, flags: { 'no-save': true }, ui: terminal(output, false),
    readline, interactive: true, stateDirectory: state })
  t.after(() => readline.close())
  const file = join(root, 'app.txt')
  writeFileSync(file, 'original\r\n')
  output.on('data', chunk => {
    const text = chunk.toString()
    printed += text
    if (text.includes('Apply this edit?') || text.includes('Undo this edit?')) setImmediate(() => input.write('yes\n'))
  })
  shell.controller = new AbortController()
  await shell.edit('app.txt', 'original\n', 'edited\n')
  assert.equal(readFileSync(file, 'utf8'), 'edited\r\n')
  await shell.undo()
  assert.equal(readFileSync(file, 'utf8'), 'original\r\n')
  assert.match(printed, /Edited app\.txt/u)
  if (!ansiEnvironment) assert.match(printed, /\x1b\[1m|\x1b\[33m/u)

  const workspace = openWorkspace(root)
  const stale = proposeEdit(workspace, 'app.txt', 'original', 'replacement')
  writeFileSync(file, 'a later change\r\n')
  assert.throws(() => applyEdit(workspace, stale), /changed since the preview/u)
  assert.equal(readFileSync(file, 'utf8'), 'a later change\r\n')
})

test('codev sends tool calls to a loopback provider and keeps plan mode read-only', async t => {
  const sandbox = fixture(t)
  writeFileSync(join(sandbox.root, 'app.txt'), 'workspace marker')
  const requests = []
  const server = createServer(async (request, response) => {
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ data: [{ id: 'codev-test-model' }] }))
      return
    }
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    requests.push({ body, auth: request.headers.authorization })
    const user = body.messages.findLast(message => message.role === 'user')
    const last = body.messages.at(-1)
    const tool = (id, name, args) => ({
      content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
    })
    let reply
    if (user.content.includes('Draft an implementation plan')) reply = { content: 'Read-only plan.' }
    else if (last.role === 'user') reply = tool('read-1', 'read_file', { path: 'app.txt' })
    else if (last.tool_call_id === 'read-1') {
      reply = tool('edit-1', 'edit_file', { path: 'new.txt', old_text: null, new_text: 'draft\n' })
    } else reply = { content: '**Workspace inspected.** ' + last.content }
    response.end(JSON.stringify({ choices: [{ message: reply }] }))
  })
  server.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
  const output = await launch(sandbox, ['--endpoint', url, '--model', 'codev-test-model', '--api-key-env', 'CODEV_TEST_KEY'],
    '/models\nInspect the workspace.\n/plan Inspect again.\n/exit\n', { CODEV_TEST_KEY: 'codev-test-token' })
  assert.match(output, /codev-test-model/u)
  assert.match(output, /Workspace inspected\. The edit was declined\./u)
  assert.match(output, /Read-only plan\./u)
  assert.throws(() => readFileSync(join(sandbox.root, 'new.txt')), { code: 'ENOENT' })
  assert.equal(requests.length, 4)
  assert.ok(requests.every(request => request.auth === 'Bearer codev-test-token'))
  assert.match(requests[1].body.messages.at(-1).content, /workspace marker/u)
  assert.ok(!requests.at(-1).body.tools.some(tool => ['edit_file', 'run_command'].includes(tool.function.name)))
})
