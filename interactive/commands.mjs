import { listSessions, transcript } from './sessions.mjs'
import { endpoint, discoverModels } from './provider.mjs'
import { bounded, gitDiff, gitStatus, listFiles, readFile, searchFiles } from './workspace.mjs'

function required(value, message) {
  if (!value) throw new Error(message)
  return value
}

function unquote(raw) {
  return /^(["']).*\1$/u.test(raw) ? raw.slice(1, -1) : raw
}

const groups = [
  ['Getting started', {
    help: ['', 'List commands or show help for one command.', (shell, arg) => help(shell, arg)],
    status: ['', 'Show workspace, branch, model, mode, and session details.', shell => shell.showStatus()],
    doctor: ['', 'Check the repository and toolchain.', shell => shell.diagnose()],
    clear: ['', 'Clear the terminal display.', shell => shell.clear()],
    exit: ['', 'Close codev. Alias /quit or /q.', shell => { shell.done = true }]
  }],
  ['Explore the codebase', {
    files: ['[filter]', 'List workspace files, optionally filtered by path.', (shell, arg) => shell.result(listFiles(shell.workspace, arg))],
    search: ['<text>', 'Search the working tree for literal text.', (shell, arg) => shell.result(searchFiles(shell.workspace, arg))],
    read: ['<path> [start [end]]', 'Read lines from a UTF-8 workspace file. Quote paths with spaces.', (shell, arg) => {
      const args = arg.match(/"[^"]*"|'[^']*'|\S+/gu) ?? []
      if (!args.length || args.length > 3) throw new Error('Usage: /read <path> [start [end]]')
      shell.result(readFile(shell.workspace, unquote(args[0]), args[1] === undefined ? undefined : Number(args[1]),
        args[2] === undefined ? undefined : Number(args[2])))
    }],
    add: ['<path>', 'Attach a file to future model prompts.', (shell, arg) => shell.attach(unquote(arg))],
    drop: ['<path|--all>', 'Remove a file or all files from model context.', (shell, arg) => shell.detach(unquote(arg))],
    context: ['', 'List attached files and the current workspace.', shell =>
      shell.print('Workspace ' + shell.workspace.root + '\n' + (shell.session.files.join('\n') || 'No attached files.'))],
    ask: ['<question>', 'Ask the existing evidence API about the selected Git revision.', (shell, arg) =>
      shell.pinned('ask', required(arg, 'Enter a question after /ask.'))],
    evidence: ['<question>', 'Retrieve revision-pinned evidence without a model.', (shell, arg) =>
      shell.pinned('ask', required(arg, 'Enter a question after /evidence.'), true)],
    impact: ['<report.json>', 'Explain a compiler/test impact report with the existing API.', (shell, arg) =>
      shell.pinned('impact', unquote(required(arg, 'Provide an impact report path.')))],
    ref: ['[revision]', 'Show or set the revision used by /ask and /evidence.', (shell, arg) => {
      if (arg) shell.settings.ref = arg
      shell.print('Evidence revision ' + shell.settings.ref)
    }],
    trace: ['[on|off]', 'Show or set evidence excerpts for pinned results.', (shell, arg) => {
      if (arg && !['on', 'off'].includes(arg)) throw new Error('Usage: /trace [on|off]')
      if (arg) shell.settings.trace = arg === 'on'
      shell.print('Evidence excerpts ' + (shell.settings.trace ? 'on' : 'off'))
    }],
    repo: ['[directory]', 'Show or switch the workspace.', (shell, arg) => arg ? shell.switchWorkspace(unquote(arg)) : shell.print(shell.workspace.root)]
  }],
  ['Work with the model', {
    prompt: ['[text]', 'Send a prompt. Without text, enter multiple lines and finish with /end.', (shell, arg) =>
      arg ? shell.turn(arg) : shell.multiline()],
    plan: ['[request]', 'Enter read-only plan mode and optionally ask for a plan.', (shell, arg) => {
      shell.mode = 'plan'
      return arg ? shell.turn(arg, 'Draft an implementation plan for this request.') : shell.print('Read-only plan mode. Use /work to return to editing.')
    }],
    work: ['', 'Return to work mode with approval prompts for edits and commands.', shell => {
      shell.mode = 'work'
      shell.print('Work mode.')
    }],
    mode: ['[work|plan]', 'Show or switch the agent mode.', (shell, arg) => {
      if (arg && !['work', 'plan'].includes(arg)) throw new Error('Usage: /mode [work|plan]')
      if (arg) shell.mode = arg
      shell.print('Mode ' + shell.mode)
    }],
    review: ['[focus]', 'Review staged and unstaged Git changes in read-only mode.', (shell, arg) => {
      if (!shell.workspace.isGit) throw new Error('A Git working tree is required for /review.')
      return shell.turn(arg || 'Review the current Git changes.', 'Review for concrete regressions and cite file and line locations.\n' +
        bounded(gitStatus(shell.workspace) + '\n\n' + gitDiff(shell.workspace, '--all'), 24_000), 'plan')
    }],
    diff: ['[--staged|--all|path]', 'Show unstaged, staged, or both sets of tracked changes.', (shell, arg) => {
      if (arg.startsWith('--') && !['--staged', '--all'].includes(arg)) throw new Error('Usage: /diff [--staged|--all|path]')
      shell.result(gitDiff(shell.workspace, unquote(arg)), 'diff')
    }],
    run: ['<command>', 'Run a shell command in the workspace.', (shell, arg) => shell.run(required(arg, 'Enter a shell command.'), false)],
    undo: ['', 'Preview and revert the latest codev edit from this live session.', shell => shell.undo()],
    model: ['[model-id]', 'Show or choose a model for this workspace.', (shell, arg) => {
      if (arg) shell.settings.model = arg
      shell.print('Model ' + (shell.settings.model || 'unset. Set one with /model <model-id>.'))
    }],
    models: ['', 'List model IDs from the configured provider.', async shell => {
      const models = await discoverModels(shell.settings, shell.signal)
      shell.print(models.join('\n') || 'The endpoint did not list any models.')
    }],
    connect: ['[chat-completions-url]', 'Show or set the OpenAI-compatible endpoint.', (shell, arg) => {
      if (arg) shell.settings.endpoint = endpoint(arg, shell.settings.allowRemote).href
      const url = shell.settings.endpoint && endpoint(shell.settings.endpoint, shell.settings.allowRemote)
      shell.print('Endpoint ' + (url?.href || 'unset. Set one with /connect <url>.'))
    }]
  }],
  ['Sessions and transcripts', {
    new: ['[title]', 'Start a fresh conversation in the current workspace.', (shell, arg) => shell.startSession(arg)],
    sessions: ['', 'List saved conversations for this workspace.', shell => {
      const sessions = listSessions(shell.stateDirectory, shell.workspace.root)
      shell.print(sessions.map(session => session.id.slice(0, 8) + '  ' + session.updated + '  ' +
        (session.title || 'Untitled') + (session.id === shell.session.id ? '  (current)' : '')).join('\n') || 'No saved sessions.')
    }],
    resume: ['[id|latest]', 'Open a saved conversation by ID or unique prefix.', (shell, arg) => shell.resume(arg || 'latest')],
    rename: ['<title>', 'Rename the current conversation.', (shell, arg) => shell.rename(required(arg, 'Provide a session title.'))],
    history: ['', 'Show prompts from the current conversation.', shell => {
      const entries = shell.session.entries.filter(entry => entry.role === 'user')
      shell.print(entries.map((entry, index) => (index + 1) + '. ' + entry.text).join('\n') || 'No prompts yet.')
    }],
    transcript: ['[file]', 'Display the full transcript or save it as text.', (shell, arg) =>
      arg ? shell.export(unquote(arg)) : shell.print(transcript(shell.session))],
    export: ['[file]', 'Save the current transcript as text. Defaults to a file in the workspace.', (shell, arg) =>
      shell.export(unquote(arg))]
  }]
]

const commands = Object.assign({}, ...groups.map(([, definitions]) => definitions))
const aliases = { '?': 'help', quit: 'exit', q: 'exit', ls: 'files', attach: 'add', detach: 'drop', shell: 'run' }

export const slashCommands = [...Object.keys(commands), ...Object.keys(aliases)].map(name => '/' + name)

export function dispatch(shell, input) {
  if (input === '/') return help(shell)
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(input)
  const name = match?.[1] ?? ''
  const resolved = Object.hasOwn(aliases, name) ? aliases[name] : name
  if (!Object.hasOwn(commands, resolved)) throw new Error('Unknown command /' + name + '. See /help.')
  return commands[resolved][2](shell, match[2]?.trim() ?? '')
}

export function help(shell, arg = '') {
  if (arg) {
    const name = arg.replace(/^\//u, '')
    const resolved = Object.hasOwn(aliases, name) ? aliases[name] : name
    if (!Object.hasOwn(commands, resolved)) throw new Error('Unknown command /' + name + '. See /help.')
    const [usage, summary] = commands[resolved]
    shell.ui.line(shell.ui.style(['bold', 'cyan'], ('/' + resolved + ' ' + usage).trimEnd()) + '\n' + summary)
    return
  }
  shell.ui.line(shell.ui.style(['bold', 'cyan'], 'codev help'))
  shell.ui.line('Type a prompt to work with the model. Tab completes slash commands. Ctrl+C cancels active work.')
  for (const [title, definitions] of groups) {
    shell.ui.line('\n' + shell.ui.style('bold', title))
    for (const [name, [usage, summary]] of Object.entries(definitions)) {
      const label = ('/' + name + ' ' + usage).trimEnd().padEnd(34)
      shell.ui.line('  ' + shell.ui.style('cyan', label) + ' ' + summary)
    }
  }
  shell.ui.line('\nAliases ' + Object.entries(aliases).map(([alias, target]) => '/' + alias + ' → /' + target).join('  '))
}
