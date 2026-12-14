import { writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { dispatch } from './commands.mjs'
import { agentTurn } from './agent.mjs'
import { newSession, resumeSession, saveSession, transcript } from './sessions.mjs'
import { pinnedModel, redacted, settings } from './provider.mjs'
import { applyEdit, bounded, gitStatus, openWorkspace, previewEdit, proposeEdit, readFile, runCommand } from './workspace.mjs'
import { printable } from './terminal.mjs'

function renderEvidence(result) {
  const lines = ['**Pinned evidence** · ' + result.answer.status.replaceAll('_', ' ')]
  if (result.revisions.base) lines.push('Base ' + result.revisions.base + ' → head ' + result.revisions.head)
  else lines.push('Revision ' + result.revisions.head)
  const references = new Map(result.citations.map((item, index) => [item.id, index + 1]))
  for (const finding of result.findings ?? []) {
    lines.push('- **' + finding.status + '** ' + finding.title)
    if (finding.check) {
      const { command, base, head } = finding.check
      lines.push('  ' + command + ' · base ' + (base?.result ?? 'unavailable') + ' · head ' + head.result)
      if (head.detail) lines.push('  ' + head.detail)
    }
  }
  if (result.coverage?.scope) lines.push('Coverage ' + result.coverage.status + ' · ' + result.coverage.scope)
  for (const gap of result.coverage?.gaps ?? []) lines.push('Coverage gap · ' + gap)
  for (const claim of result.answer.claims) {
    lines.push(claim.text + ' ' + claim.evidenceIds.map(id => '[' + references.get(id) + ']').join(' '))
  }
  for (const gap of result.answer.gaps) lines.push('Evidence gap · ' + gap)
  if (result.answer.error) lines.push('**Model error** · ' + result.answer.error.message)
  if (result.citations.length) lines.push('', '**Sources**')
  for (const item of result.citations) {
    lines.push('[' + references.get(item.id) + '] ' + item.path + ':' + item.startLine + '–' + item.endLine +
      (item.url ? '\n    ' + item.url : ''))
  }
  for (const item of result.trace?.evidence ?? []) {
    lines.push('', '**Excerpt [' + references.get(item.id) + ']**', ...item.text.split('\n').map(line => '    ' + line))
  }
  return bounded(lines.join('\n'))
}

export class Shell {
  constructor({ directory, flags, ui, readline, interactive, stateDirectory }) {
    this.flags = flags
    this.ui = ui
    this.rl = readline
    this.lines = readline[Symbol.asyncIterator]()
    this.interactive = interactive
    this.stateDirectory = stateDirectory
    this.mode = 'work'
    this.done = false
    this.edits = new Map()
    this.workspace = openWorkspace(directory)
    this.settings = settings(this.workspace.root, flags)
    this.session = newSession(this.workspace.root)
  }

  print(text) {
    this.ui.line(printable(redacted(text, this.settings)))
  }

  persist() {
    if (this.flags['no-save']) return
    this.session.updated = new Date().toISOString()
    try {
      this.saveCurrentSession()
    } catch (error) {
      this.ui.line(this.ui.style(['bold', 'yellow'], 'Session save failed') + '  ' + printable(error.message))
    }
  }

  saveCurrentSession() {
    try {
      saveSession(this.stateDirectory, this.session)
    } catch (error) {
      if (error.code !== 'SESSION_CONFLICT') throw error
      const original = this.session
      const copy = newSession(this.workspace.root)
      this.session = { ...original, id: copy.id, revision: undefined }
      if (this.edits.has(original.id)) {
        this.edits.set(copy.id, this.edits.get(original.id))
        this.edits.delete(original.id)
      }
      saveSession(this.stateDirectory, this.session)
      this.print('Another process updated this session. Continued in ' + copy.id.slice(0, 8) + '.')
    }
  }

  record(role, text) {
    this.session.entries.push({ role, text: printable(redacted(text, this.settings)), at: new Date().toISOString() })
    this.persist()
  }

  result(text, style = 'plain') {
    const clean = redacted(text, this.settings)
    this.ui.line(style === 'diff' ? this.ui.diff(clean) : style === 'markdown' ? this.ui.markdown(clean) : printable(clean))
    this.record('output', clean)
  }

  rename(title) {
    this.session.title = bounded(printable(redacted(title, this.settings)), 100)
    this.persist()
    this.print('Session renamed to ' + this.session.title)
  }

  startSession(title = '') {
    this.session = newSession(this.workspace.root)
    this.session.title = printable(redacted(title, this.settings)).slice(0, 100)
    this.persist()
    this.print('Session ' + this.session.id.slice(0, 8))
  }

  resume(query) {
    this.session = resumeSession(this.stateDirectory, this.workspace.root, query)
    this.print('Resumed ' + this.session.id.slice(0, 8) + (this.session.title ? ' · ' + this.session.title : ''))
    const recent = this.session.entries.filter(entry => ['user', 'assistant'].includes(entry.role)).slice(-2)
    for (const entry of recent) {
      this.ui.line(this.ui.style('bold', entry.role === 'user' ? 'You' : 'codev') + '\n' + this.ui.markdown(bounded(entry.text, 1800)))
    }
  }

  switchWorkspace(directory) {
    const workspace = openWorkspace(resolve(this.workspace.root, directory))
    const nextSettings = settings(workspace.root, this.flags)
    this.workspace = workspace
    this.settings = nextSettings
    this.startSession()
    this.print(this.workspace.root)
  }

  showStatus() {
    const current = this.settings
    this.print([
      'Workspace ' + this.workspace.root,
      'Mode ' + this.mode,
      'Model ' + (current.model || 'unset'),
      'Endpoint ' + (current.endpoint ? this.endpointLabel() : 'unset'),
      'Evidence revision ' + current.ref,
      'Session ' + this.session.id + (this.flags['no-save'] ? ' (memory only)' : ''),
      'Attached files ' + this.session.files.length,
      '', gitStatus(this.workspace)
    ].join('\n'))
  }

  endpointLabel() {
    try {
      const url = new URL(this.settings.endpoint)
      return url.origin + url.pathname
    } catch { return 'invalid URL' }
  }

  async diagnose() {
    const { doctor } = await import('../src/api.mjs')
    const info = doctor(this.workspace.isGit ? { repo: this.workspace.root } : {})
    this.result('**Node** ' + info.node + '\n**Git** ' + info.git + '\n' +
      (info.repositoryChecked ? 'Git working tree verified.' : 'No Git working tree detected.'), 'markdown')
  }

  async pinned(operation, input, evidenceOnly = false, conversation = false) {
    if (!this.workspace.isGit) throw new Error('Revision-pinned evidence requires a Git working tree.')
    const { ask, explainImpact } = await import('../src/api.mjs')
    const { ref, tsconfig, anchor, githubRepo, limit, budget, keywordOnly, trace } = this.settings
    const options = {
      repo: this.workspace.root, githubRepo, budget, trace, signal: this.signal,
      model: evidenceOnly ? null : pinnedModel(this.settings)
    }
    const result = operation === 'ask'
      ? await ask({ ...options, question: input, ref, tsconfig, anchor, limit, keywordOnly })
      : await explainImpact({ ...options, reportPath: resolve(this.workspace.root, input) })
    this.signal.throwIfAborted()
    const output = renderEvidence(result)
    if (conversation) this.answer(output)
    else this.result(output, 'markdown')
  }

  export(path) {
    const target = resolve(this.workspace.root, path || ('codev-' + this.session.id.slice(0, 8) + '.txt'))
    writeFileSync(target, transcript(this.session) + '\n', { flag: 'wx', encoding: 'utf8', mode: 0o600 })
    this.print('Transcript exported to ' + target)
  }

  attach(path) {
    readFile(this.workspace, path, 1, 1)
    path = path.replaceAll('\\', '/')
    if (!this.session.files.includes(path)) {
      if (this.session.files.length >= 10) throw new Error('Up to 10 files can be attached. See /context or /drop.')
      this.session.files.push(path)
      this.persist()
    }
    this.print('Attached ' + path)
  }

  detach(path) {
    const name = path.replaceAll('\\', '/')
    if (name !== '--all' && !this.session.files.includes(name)) throw new Error('Choose an attached path from /context.')
    this.session.files = name === '--all' ? [] : this.session.files.filter(file => file !== name)
    this.persist()
    this.print(name === '--all' ? 'Cleared attachments.' : 'Removed ' + name)
  }

  clear() {
    if (this.interactive) {
      this.rl.output.write('\x1b[2J\x1b[H')
    } else {
      this.print('Terminal clearing is available in interactive mode.')
    }
  }

  async readLine(prompt) {
    if (this.interactive && !this.done) {
      this.rl.setPrompt(prompt)
      this.rl.prompt()
    }
    this.reading = true
    try {
      const line = await this.lines.next()
      if (line.done) this.done = true
      return line.done ? undefined : line.value
    } finally {
      this.reading = false
    }
  }

  async approve(prompt) {
    this.signal.throwIfAborted()
    if (!this.interactive) return false
    const response = await this.readLine(this.ui.style(['bold', 'yellow'], prompt + ' [y/N] '))
    this.signal.throwIfAborted()
    return /^(?:y|yes)$/iu.test(response?.trim() ?? '')
  }

  async multiline() {
    if (!this.interactive) throw new Error('Use /prompt <text> with piped input.')
    this.print('Enter your prompt. Finish with /end.')
    const lines = []
    let length = 0
    while (!this.done) {
      const line = await this.readLine(this.ui.style('dim', '… '))
      this.signal.throwIfAborted()
      if (line === undefined) return
      if (line.trim() === '/end') break
      length += line.length + 1
      if (length > 16_000) throw new Error('Prompts can contain up to 16,000 characters.')
      lines.push(line)
    }
    const prompt = lines.join('\n').trim()
    if (prompt) await this.turn(prompt)
  }

  async edit(path, oldText, newText) {
    const edit = proposeEdit(this.workspace, path, oldText, newText)
    this.ui.line(this.ui.diff(redacted(previewEdit(edit), this.settings)))
    if (!await this.approve('Apply this edit?')) {
      this.record('action', 'Declined edit to ' + path)
      return 'The edit was declined.'
    }
    applyEdit(this.workspace, edit)
    const edits = this.edits.get(this.session.id) ?? []
    edits.push(edit)
    if (edits.length > 20) edits.shift()
    this.edits.set(this.session.id, edits)
    this.result('Edited ' + edit.path)
    return 'Applied edit to ' + edit.path
  }

  async undo() {
    const edits = this.edits.get(this.session.id)
    const edit = edits?.at(-1)
    if (!edit) throw new Error('No live edit to undo in this session.')
    const inverse = { path: edit.path, before: edit.after, after: edit.before }
    this.ui.line(this.ui.diff(redacted(previewEdit(inverse), this.settings)))
    if (!await this.approve('Undo this edit?')) return
    applyEdit(this.workspace, inverse)
    edits.pop()
    this.result('Reverted codev edit to ' + edit.path)
  }

  async run(command, proposed) {
    if (typeof command !== 'string' || !command.trim() || command.length > 4000 || command.includes('\x00')) {
      throw new Error('Provide a shell command with up to 4,000 characters.')
    }
    if (proposed) {
      this.print('Proposed command in ' + this.workspace.root + '\n' + command)
      if (!await this.approve('Run this command?')) {
        this.record('action', 'Declined command ' + command)
        return 'The command was declined.'
      }
      this.record('action', 'Approved command ' + command)
    }
    const result = await runCommand(this.workspace, command, this.signal, proposed ? this.settings.apiKeyEnv : undefined)
    this.result(result)
    return result
  }

  answer(text) {
    this.ui.line(this.ui.style(['bold', 'cyan'], 'codev') + '\n' + this.ui.markdown(text))
    this.record('assistant', text)
  }

  async turn(prompt, context, mode = this.mode) {
    if (prompt.length > 16_000) throw new Error('Prompts can contain up to 16,000 characters.')
    const entries = this.session.entries.slice(-50)
    if (!this.session.title) this.session.title = printable(redacted(prompt.split('\n')[0], this.settings)).slice(0, 100)
    this.record('user', prompt)
    if (!this.settings.model || !this.settings.endpoint) {
      if (context || mode === 'plan' || !this.workspace.isGit) {
        throw new Error('Set a model with /model and an endpoint with /connect to use the coding assistant.')
      }
      return this.pinned('ask', prompt, true, true)
    }
    this.ui.line(this.ui.style('dim', 'Working · Ctrl+C to cancel'))
    const answer = await agentTurn({
      workspace: this.workspace, settings: this.settings, entries,
      files: this.session.files, prompt, context, mode, signal: this.signal,
      onTool: (name, detail) => {
        const message = name.replaceAll('_', ' ') + (detail ? ' · ' + detail : '')
        this.ui.line(this.ui.style('dim', printable(redacted(message, this.settings))))
        this.record('tool', message)
      },
      edit: (...args) => this.edit(...args),
      run: command => this.run(command, true)
    })
    this.answer(answer)
  }

  get signal() {
    return this.controller.signal
  }

  cancel() {
    if (!this.controller) {
      this.done = true
      this.rl.close()
      return
    }
    this.controller.abort(new Error('Cancelled.'))
    if (this.interactive && this.reading) this.rl.write('\n')
  }

  async loop(firstPrompt) {
    let pending = firstPrompt
    while (!this.done) {
      const prompt = this.ui.style(['bold', 'cyan'], (basename(this.workspace.root) || 'codev') +
        (this.mode === 'plan' ? ' [plan] › ' : ' › '))
      const input = (pending ?? await this.readLine(prompt))?.trim()
      pending = undefined
      if (!input) continue
      this.controller = new AbortController()
      try {
        if (input.startsWith('/')) {
          const check = /^\/(?:help|\?|history|transcript|export|sessions|resume|new|rename|exit|quit|q)(?:\s|$)/u
          if (!check.test(input)) this.record('command', input)
          await dispatch(this, input)
        } else {
          await this.turn(input)
        }
      } catch (error) {
        const message = this.signal.aborted ? this.signal.reason.message : error.message
        this.ui.line(this.ui.style(['bold', 'red'], 'Error') + '  ' + printable(redacted(message, this.settings)))
        this.record('error', message)
      } finally {
        this.controller = undefined
      }
    }
  }
}
