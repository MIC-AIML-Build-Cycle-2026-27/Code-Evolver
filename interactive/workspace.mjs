import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, fstatSync, linkSync, lstatSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MAX_FILE_BYTES = 512 * 1024
const MAX_VISIBLE_CHARS = 30_000
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const excluded = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'coverage'])

function git(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  const result = spawnSync('git', ['--no-pager', '-c', 'color.ui=false', '-C', root, ...args], {
    env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true
  })
  if (result.error || result.status !== 0) {
    throw new Error((result.stderr?.trim() || result.error?.message || 'Git command failed.').slice(0, 300))
  }
  return result.stdout
}

export function openWorkspace(directory) {
  const folder = realpathSync(directory)
  if (!lstatSync(folder).isDirectory()) throw new Error('Choose a workspace directory.')
  try {
    const root = git(folder, 'rev-parse', '--show-toplevel').trimEnd()
    return { root: realpathSync(root), isGit: true }
  } catch {
    return { root: folder, isGit: false }
  }
}

export function gitStatus(workspace) {
  return workspace.isGit ? git(workspace.root, 'status', '--short', '--branch').trimEnd() : 'No Git working tree detected.'
}

export function gitDiff(workspace, selection = '') {
  if (!workspace.isGit) throw new Error('A Git working tree is required for /diff.')
  const options = ['--no-ext-diff', '--no-textconv']
  if (selection === '--staged') options.push('--cached')
  if (selection === '--all') {
    const staged = gitDiff(workspace, '--staged')
    const unstaged = gitDiff(workspace)
    return bounded('Staged changes\n' + staged + '\n\nUnstaged changes\n' + unstaged)
  }
  const paths = selection && !selection.startsWith('--') ? [segments(selection).join('/')] : []
  return bounded(git(workspace.root, '--literal-pathspecs', 'diff', ...options, '--', ...paths).trimEnd()) || 'No changes.'
}

function segments(path) {
  if (typeof path !== 'string' || path.length > 1200 || isAbsolute(path)) throw new Error('Use a workspace-relative path.')
  const parts = path.replaceAll('\\', '/').split('/')
  if (parts.some(part => !part || /[<>:"|?*\x00-\x1f]|[. ]$/u.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part) ||
      /^\.git$|^git~\d+$/iu.test(part))) throw new Error('Choose a valid workspace path outside Git metadata.')
  return parts
}

function filePath(root, path, missing = false) {
  const parts = segments(path)
  let target = root
  let stat
  for (const [index, part] of parts.entries()) {
    target = join(target, part)
    stat = lstatSync(target, { throwIfNoEntry: false })
    const last = index === parts.length - 1
    if (!stat && missing && last) break
    if (!stat) throw new Error('Path does not exist: ' + parts.join('/'))
    if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error('Choose a regular workspace file: ' + parts.join('/'))
    }
    const actual = relative(root, realpathSync(target))
    if (isAbsolute(actual) || actual === '..' || actual.startsWith('..' + sep) ||
        actual.split(sep).some(part => part.toLowerCase() === '.git')) {
      throw new Error('Path resolves outside the accessible workspace.')
    }
  }
  return { path: parts.join('/'), target, stat }
}

function loadFile(file) {
  const fd = openSync(file.target, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('File exceeds the 512 KiB text limit: ' + file.path)
    const buffer = Buffer.allocUnsafe(stat.size + 1)
    let total = 0
    while (total < buffer.length) {
      const count = readSync(fd, buffer, total, buffer.length - total, null)
      if (!count) break
      total += count
    }
    if (total !== stat.size) throw new Error('File size changed during read: ' + file.path)
    const bytes = buffer.subarray(0, total)
    if (bytes.includes(0)) throw new Error('File is binary: ' + file.path)
    try {
      return decoder.decode(bytes)
    } catch {
      throw new Error('File is not valid UTF-8: ' + file.path)
    }
  } finally {
    closeSync(fd)
  }
}

export function bounded(text, length = MAX_VISIBLE_CHARS) {
  return text.length > length ? text.slice(0, length) + '\n[Output truncated]' : text
}

export function readFile(workspace, path, start = 1, end = start + 199) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start >= 500) {
    throw new Error('Use a positive line range with at most 500 lines.')
  }
  const file = filePath(workspace.root, path)
  const lines = loadFile(file).split(/\r?\n/u)
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  if (start > lines.length) throw new Error('The file has ' + lines.length + ' lines.')
  const excerpt = lines.slice(start - 1, end).map((line, index) => (start + index) + ' | ' + line)
  return bounded(file.path + ' (' + start + '–' + Math.min(end, lines.length) + ' of ' + lines.length + ')\n' + excerpt.join('\n'))
}

function walkFiles(root, folder = root) {
  const results = []
  const pending = [folder]
  while (pending.length && results.length < 10_001) {
    const current = pending.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || excluded.has(entry.name.toLowerCase())) continue
      const path = join(current, entry.name)
      if (entry.isDirectory()) pending.push(path)
      if (entry.isFile()) results.push(relative(root, path).split(sep).join('/'))
    }
  }
  return results
}

function workspaceFiles(workspace) {
  const { root, isGit } = workspace
  const paths = isGit ? git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\x00') : walkFiles(root)
  return [...new Set(paths.filter(path => path && !path.split('/').some(part =>
    excluded.has(part.toLowerCase()) || /^\.env(?:\.|$)/iu.test(part))))].sort()
}

export function listFiles(workspace, filter = '') {
  const needle = filter.toLowerCase()
  const paths = workspaceFiles(workspace).filter(path => path.toLowerCase().includes(needle) &&
    lstatSync(join(workspace.root, path), { throwIfNoEntry: false })?.isFile())
  const shown = paths.slice(0, 200)
  if (paths.length > shown.length) shown.push('Showing 200 of ' + paths.length + ' files.')
  return bounded(shown.join('\n')) || 'No matching files.'
}

export function searchFiles(workspace, query) {
  if (typeof query !== 'string' || !query.trim() || query.length > 1000) throw new Error('Provide a search term with up to 1,000 characters.')
  const hits = []
  let usedBytes = 0
  const needle = query.toLowerCase()
  const paths = workspaceFiles(workspace)
  for (const [index, path] of paths.entries()) {
    if (index >= 10_000 || usedBytes >= 32 * 1024 * 1024) return [...hits, 'Search limit reached.'].join('\n')
    let content
    try {
      const file = filePath(workspace.root, path)
      usedBytes += Math.min(file.stat.size, MAX_FILE_BYTES)
      content = loadFile(file)
    } catch {
      continue
    }
    for (const [line, text] of content.split(/\r?\n/u).entries()) {
      const at = text.toLowerCase().indexOf(needle)
      if (at < 0) continue
      const start = Math.max(0, at - 60)
      hits.push(path + ':' + (line + 1) + '  ' + text.slice(start, Math.max(at + needle.length + 60, start + 180)))
      if (hits.length === 100) return bounded([...hits, 'Showing the first 100 matches.'].join('\n'))
    }
  }
  return bounded(hits.join('\n')) || 'No matches.'
}

export function proposeEdit(workspace, path, oldText, newText) {
  if (typeof newText !== 'string' || (oldText !== null && (typeof oldText !== 'string' || !oldText.length))) {
    throw new Error('An edit needs new text and a nonempty exact match, or null to create a file.')
  }
  const file = filePath(workspace.root, path, true)
  const before = file.stat ? loadFile(file) : null
  if (oldText === null && before !== null) throw new Error('That file already exists.')
  if (oldText !== null && before === null) throw new Error('That file does not exist.')
  let after = newText
  if (before !== null) {
    const windowsLines = before.includes('\r\n') && !/(?<!\r)\n/u.test(before)
    if (windowsLines) {
      oldText = oldText.replace(/\r?\n/gu, '\r\n')
      newText = newText.replace(/\r?\n/gu, '\r\n')
    }
    const at = before.indexOf(oldText)
    if (at < 0 || before.indexOf(oldText, at + 1) >= 0) throw new Error('Use an exact match that occurs once in ' + file.path + '.')
    after = before.slice(0, at) + newText + before.slice(at + oldText.length)
  }
  if (after === before) throw new Error('The proposed text is unchanged.')
  if (after.includes('\x00') || Buffer.byteLength(after) > MAX_FILE_BYTES) {
    throw new Error('Edits must contain UTF-8 text within 512 KiB.')
  }
  return { path: file.path, before, after }
}

export function previewEdit({ path, before, after }) {
  const lines = text => text === null || text === '' ? [] : text.match(/[^\n]*\n|[^\n]+$/gu)
  const oldLines = lines(before)
  const newLines = lines(after)
  let top = 0
  while (top < Math.min(oldLines.length, newLines.length) && oldLines[top] === newLines[top]) top++
  let tail = 0
  while (tail < Math.min(oldLines.length, newLines.length) - top &&
         oldLines.at(-1 - tail) === newLines.at(-1 - tail)) tail++
  const oldEnd = oldLines.length - tail
  const newEnd = newLines.length - tail
  const start = Math.max(0, top - 3)
  const context = Math.min(tail, 3)
  const tagged = (prefix, rows) => rows.map(line => prefix + line.replace(/\r?\n$/u, '') +
    (line.endsWith('\n') ? '' : '\n\\ No newline at end of file'))
  const preview = [
    '--- ' + (before === null ? '/dev/null' : path),
    '+++ ' + (after === null ? '/dev/null' : path),
    '@@ -' + (oldEnd + context > start ? start + 1 : start) + ',' + (oldEnd + context - start) +
      ' +' + (newEnd + context > start ? start + 1 : start) + ',' + (newEnd + context - start) + ' @@',
    ...tagged(' ', oldLines.slice(start, top)),
    ...tagged('-', oldLines.slice(top, oldEnd)),
    ...tagged('+', newLines.slice(top, newEnd)),
    ...tagged(' ', oldLines.slice(oldEnd, oldEnd + context))
  ].join('\n')
  if (preview.length > MAX_VISIBLE_CHARS) throw new Error('This edit is too large to preview. Propose smaller edits.')
  return preview
}

export function applyEdit(workspace, { path, before, after }) {
  const file = filePath(workspace.root, path, true)
  const unchanged = () => {
    const current = filePath(workspace.root, path, true)
    if ((current.stat ? loadFile(current) : null) !== before) {
      throw new Error(path + ' changed since the preview. Re-read it before editing.')
    }
  }
  unchanged()
  if (after === null) {
    rmSync(file.target)
    return
  }
  const temporary = join(dirname(file.target), '.codev-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temporary, after, { encoding: 'utf8', flag: 'wx', mode: file.stat ? file.stat.mode & 0o777 : 0o666 })
    if (file.stat) chmodSync(temporary, file.stat.mode & 0o777)
    unchanged()
    if (file.stat) renameSync(temporary, file.target)
    else linkSync(temporary, file.target)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export async function runCommand(workspace, command, signal, omittedEnv) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
  stop.throwIfAborted()
  const windows = process.platform === 'win32'
  const env = { ...process.env }
  if (omittedEnv) {
    for (const key of Object.keys(env)) {
      if (windows ? key.toUpperCase() === omittedEnv.toUpperCase() : key === omittedEnv) delete env[key]
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: workspace.root, env, shell: true, detached: !windows, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    let truncated = false
    function append(chunk) {
      truncated ||= output.length + chunk.length > MAX_VISIBLE_CHARS
      output += chunk.slice(0, MAX_VISIBLE_CHARS - output.length)
    }
    function abort() {
      if (child.pid) {
        if (windows) spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill())
        else {
          try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
            if (error.code !== 'ESRCH') child.kill()
          }
        }
      }
      child.stdout.destroy()
      child.stderr.destroy()
      reject(stop.reason)
    }
    stop.addEventListener('abort', abort, { once: true })
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', append)
    child.once('error', error => {
      stop.removeEventListener('abort', abort)
      reject(error)
    })
    child.once('close', (code, killedBy) => {
      stop.removeEventListener('abort', abort)
      resolve(['Exit ' + (code ?? killedBy ?? 'unknown'), output.trimEnd(), truncated ? '[Output truncated]' : ''].filter(Boolean).join('\n'))
    })
  })
}
