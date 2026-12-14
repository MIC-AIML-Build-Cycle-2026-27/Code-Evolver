#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { help, slashCommands } from './commands.mjs'
import { options } from './provider.mjs'
import { sessionDirectory } from './sessions.mjs'
import { Shell } from './shell.mjs'
import { printable, terminal } from './terminal.mjs'

const usage = [
  'Usage  codev [options] [initial prompt]',
  '',
  '  -C, --repo <directory>        Open a workspace directory',
  '  --resume <id|latest>         Resume a saved conversation',
  '  --no-save                   Keep this conversation in memory',
  '  --model <model-id>          Choose a model',
  '  --endpoint <url>            Set the full chat completions URL',
  '  --api-key-env <variable>    Read the model API key from an environment variable',
  '  --allow-remote              Allow a remote HTTPS model endpoint',
  '  --timeout-ms <number>       Set the model request timeout',
  '  --max-output-tokens <n>     Cap the model reply',
  '  --ref <revision>            Set the Git revision for pinned questions',
  '  --tsconfig <path>           Select the TypeScript project for pinned questions',
  '  --anchor <path>             Prefer evidence from this repository-relative path',
  '  --github-repo <owner/repo>  Include links to pinned GitHub source',
  '  --limit <number>            Cap pinned evidence candidates',
  '  --prompt-bytes <number>     Cap pinned model context',
  '  --keyword-only             Disable compiler graph expansion',
  '  --json-schema              Request structured output for pinned answers',
  '  --trace                    Include pinned evidence excerpts',
  '  --no-color                 Disable ANSI styling',
  '  -h, --help                  Show flags and slash commands',
  '  -v, --version               Show the version',
  '',
  'Environment  CODEV_REPO, CODEV_STATE_DIR, CODEV_MODEL, CODEV_ENDPOINT, CODEV_API_KEY_ENV, CODEV_ALLOW_REMOTE'
].join('\n')

function complete(line) {
  const help = /^\/help\s+(\/?\S*)$/u.exec(line)
  if (help) {
    const prefix = help[1].startsWith('/') ? '/help ' : '/help /'
    const current = prefix + help[1]
    return [slashCommands.map(command => '/help ' + command).filter(command => command.startsWith(current)), line]
  }
  return [/^\/\S*$/u.test(line) ? slashCommands.filter(command => command.startsWith(line)) : [], line]
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true })
  const ui = terminal(process.stdout, values['no-color'])
  if (values.version) {
    ui.line(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
    return
  }
  if (values.help) {
    ui.line(ui.style('bold', 'codev') + '\n' + usage + '\n')
    help({ ui })
    return
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const readline = createInterface({
    input: process.stdin, output: process.stdout, terminal: interactive, crlfDelay: Infinity, completer: complete,
    removeHistoryDuplicates: true
  })
  let cancel
  try {
    const shell = new Shell({
      directory: values.repo ?? process.env.CODEV_REPO ?? process.cwd(),
      flags: values, ui, readline, interactive, stateDirectory: sessionDirectory()
    })
    cancel = () => shell.cancel()
    readline.on('SIGINT', cancel)
    process.on('SIGINT', cancel)
    if (interactive) {
      ui.line(ui.style(['bold', 'cyan'], 'codev') + '  ' + printable(shell.workspace.root))
      const keys = '/help · Tab for commands · Ctrl+C to cancel'
      ui.line(ui.style('dim', keys))
      if (!shell.settings.endpoint || !shell.settings.model) {
        ui.line(ui.style('dim', 'Set /model and /connect to use the coding assistant. /evidence works without a model.'))
      }
    }
    if (values.resume) shell.resume(values.resume)
    await shell.loop(positionals.join(' ') || undefined)
  } finally {
    if (cancel) process.off('SIGINT', cancel)
    readline.close()
  }
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write('codev  ' + printable(error.message) + '\n')
  process.exitCode = 1
})
