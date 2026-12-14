import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { printable } from './terminal.mjs'

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

export function sessionDirectory() {
  if (process.env.CODEV_STATE_DIR) return process.env.CODEV_STATE_DIR
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'Codev', 'sessions')
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'codev', 'sessions')
}

export function newSession(root) {
  const now = new Date().toISOString()
  return { version: 1, id: randomUUID(), root, title: '', created: now, updated: now, entries: [], files: [] }
}

export function saveSession(directory, session) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, session.id + '.json')
  const lock = join(directory, session.id + '.lock')
  const revision = randomUUID()
  const temporary = join(directory, revision + '.tmp')
  let handle
  try {
    handle = openSync(lock, 'wx', 0o600)
  } catch (error) {
    if (error.code === 'EEXIST') throw sessionConflict()
    throw error
  }
  try {
    let current
    try {
      current = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (current?.revision !== session.revision || (current && !session.revision)) throw sessionConflict()
    writeFileSync(temporary, JSON.stringify({ ...session, revision }), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temporary, file)
    session.revision = revision
  } finally {
    closeSync(handle)
    rmSync(lock, { force: true })
    rmSync(temporary, { force: true })
  }
}

function sessionConflict() {
  const error = new Error('This conversation has another writer.')
  error.code = 'SESSION_CONFLICT'
  return error
}

export function listSessions(directory, root) {
  let names
  try {
    names = readdirSync(directory)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const sessions = []
  for (const name of names) {
    const id = name.slice(0, -5)
    if (!name.endsWith('.json') || !SESSION_ID.test(id)) continue
    try {
      const session = JSON.parse(readFileSync(join(directory, name), 'utf8'))
      if (session.id === id && session.version === 1 && session.root === root &&
          typeof session.updated === 'string' && typeof session.title === 'string' &&
          Array.isArray(session.files) && session.files.every(file => typeof file === 'string') &&
          Array.isArray(session.entries) && session.entries.every(entry => entry && typeof entry.text === 'string' &&
            typeof entry.at === 'string' && typeof entry.role === 'string')) sessions.push(session)
    } catch (error) {
      if (!['ENOENT', 'EISDIR'].includes(error.code) && !(error instanceof SyntaxError)) throw error
    }
  }
  return sessions.sort((a, b) => b.updated.localeCompare(a.updated))
}

export function resumeSession(directory, root, query = 'latest') {
  const sessions = listSessions(directory, root)
  const matches = query === 'latest' ? sessions.slice(0, 1) : sessions.filter(session => session.id.startsWith(query))
  if (!matches.length) throw new Error('No matching session in this workspace. See /sessions.')
  if (matches.length > 1) throw new Error('That session ID is ambiguous. Use more characters.')
  return matches[0]
}

export function transcript(session) {
  const header = ['codev session ' + session.id, 'Workspace ' + printable(session.root)]
  if (session.title) header.push(printable(session.title))
  return [...header, ...session.entries.map(entry =>
    '[' + printable(entry.at) + '] ' + printable(entry.role) + '\n' + printable(entry.text))].join('\n\n')
}
