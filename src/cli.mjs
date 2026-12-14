#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { writeFileSync, realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CliError } from './snapshot.mjs'
import { boundedString, loadReport } from './impact.mjs'
import { ask, explainImpact, doctor } from './api.mjs'
import { loadConfig, applyConfigDefaults, providerFromConfig } from './config.mjs'
import { isLocalPath, parseGithubUrl, ensureWorkspace, ensureLocalWorkspace } from './workspace.mjs'
import {
  bold, dim, red, green, yellow, cyan, gray, reset,
  boldErr, redErr, resetErr,
  wrap, dimmed, highlight, success, warning, error, heading, statusTag,
  startSpinner, writelnErr, writeResult
} from './terminal.mjs'

// ---------- Package version (kept in sync with package.json) ----------
const VERSION = '0.1.0'

const HELP = `${bold}Code Evolver ${VERSION}${reset}

${heading('USAGE')}
  code-evolver ask --repo PATH [--ref REF] [--tsconfig PATH] ${dim}'QUESTION'${reset}
  code-evolver ask --github-url URL [--ref REF] ${dim}'QUESTION'${reset}
  code-evolver explain-impact --repo PATH --report FILE
  code-evolver doctor [--repo PATH]

${heading('COMMANDS')}
  ${bold}ask${reset}            Retrieve pinned evidence and optionally pass it to a model
  ${bold}explain-impact${reset}  Explain a compiler/test analyzer impact report
  ${bold}doctor${reset}         Diagnose tool versions and repository status

${heading('OPTIONS')}
  ${cyan}--repo PATH${reset}               Repository working tree or bare directory
  ${cyan}--github-url / -u URL${reset}     GitHub URL to clone (alternative to --repo)
  ${cyan}--ref REF${reset}                 Revision (default ${dim}HEAD${reset})
  ${cyan}--tsconfig PATH${reset}           Select a leaf TypeScript project
  ${cyan}--question TEXT${reset}            The question for ${bold}ask${reset} (positional)
  ${cyan}--report FILE${reset}             Impact report file path (for ${bold}explain-impact${reset})
  ${cyan}--github-repo OWNER/REPO${reset}  Add revision-pinned GitHub links
  ${cyan}--anchor PATH${reset}             Prefer keyword hits from a relative path
  ${cyan}--keyword-only${reset}            Disable compiler graph expansion
  ${cyan}--limit N${reset}                 Max candidates (default ${dim}12${reset}, range 1–40)
  ${cyan}--prompt-bytes N${reset}          Model messages JSON limit (default ${dim}24000${reset}, 1024–96000)

${heading('MODEL OPTIONS')}
  ${cyan}--model ID${reset}                Model identifier (requires --endpoint)
  ${cyan}--endpoint URL${reset}            Full chat completions URL
  ${cyan}--allow-remote${reset}            Permit remote HTTPS endpoint
  ${cyan}--api-key-env NAME${reset}        Read API key from this environment variable
  ${cyan}--json-schema${reset}             Request schema-constrained generation
  ${cyan}--timeout-ms N${reset}            Model timeout (default ${dim}30000${reset}, 100–120000)
  ${cyan}--max-output-tokens N${reset}     Output cap (default ${dim}768${reset}, 64–4096)

${heading('OUTPUT OPTIONS')}
  ${cyan}--json${reset}                    Machine-readable JSON output
  ${cyan}--output / -o FILE${reset}        Write output to a file
  ${cyan}--trace${reset}                   Include evidence excerpts and retrieval ranking
  ${cyan}--verbose / -v${reset}            Show progress and diagnostics on stderr

${heading('EXIT CODES')}
  0  Completed
  2  Invalid invocation, input, or snapshot
  3  Model error (evidence is still returned)
  1  Unexpected internal error

${heading('EXAMPLES')}
  ${dim}# Evidence-only retrieval${reset}
  code-evolver ask --repo . ${dim}'Where is loadConfig defined?'${reset}

  ${dim}# With model${reset}
  code-evolver ask --repo . --model kado --endpoint https://api.example/v1/chat/completions \\
    --api-key-env KADO_API_KEY --json-schema ${dim}'Explain the TTL config'${reset}

  ${dim}# Impact explanation${reset}
  code-evolver explain-impact --repo . --report impact.json --json

  ${dim}# Diagnosis${reset}
  code-evolver doctor --repo . --json
`

const SHORT_DEFS = {
  output: 'o',
  verbose: 'v',
  'github-url': 'u',
  path: 'p'
}

function def(key, type) {
  const entry = { type }
  const short = SHORT_DEFS[key]
  if (short) entry.short = short
  return entry
}

const definitions = Object.fromEntries([
  'path', 'repo', 'github-url', 'ref', 'tsconfig', 'report', 'anchor', 'github-repo', 'limit', 'prompt-bytes', 'model',
  'endpoint', 'api-key-env', 'timeout-ms', 'max-output-tokens', 'output'
].map(key => [key, def(key, 'string')]))
for (const key of ['json', 'trace', 'keyword-only', 'allow-remote', 'json-schema', 'help', 'version', 'verbose', 'no-color']) {
  definitions[key] = def(key, 'boolean')
}

function valueError(message) {
  throw new CliError('USAGE', message)
}

function integer(value, name, fallback, minimum, maximum) {
  if (value === undefined) return fallback
  if (!value.length || ![...value].every(char => '0123456789'.includes(char))) valueError(`--${name} must be an integer.`)
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    valueError(`--${name} must be between ${minimum} and ${maximum}.`)
  }
  return number
}

function repositoryPath(path, flag) {
  if (path === undefined) return
  if (!boundedString(path, 1200) || path.includes('\\') || path.includes(':') ||
      path.split('/').some(part => !part || part === '.' || part === '..')) {
    valueError(`--${flag} must be a repository-relative path using / separators.`)
  }
  return path
}

// ---------- Render (colored human output) ----------
function printable(text) {
  return Array.from(text, char => {
    const code = char.codePointAt(0)
    return code < 32 || (code >= 127 && code <= 159) || (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ? dim(' ') : char
  }).join('')
}

function render(result) {
  const lines = []
  lines.push(`${bold}Code Evolver${reset} · ${result.operation} · ${statusTag(result.answer.status)}`)
  if (result.revisions.base) {
    lines.push(`${dim}Base${reset} ${dimmed(result.revisions.base.slice(0, 12))}${reset} ${dim}→ head${reset} ${dimmed(result.revisions.head.slice(0, 12))}${reset}`)
  } else {
    lines.push(`${dim}Revision${reset} ${dimmed(result.revisions.head.slice(0, 12))}${reset}`)
  }

  if (result.counts) {
    const countStr = Object.entries(result.counts)
      .map(([status, count]) => `${statusTag(status)}=${count}`).join('  ')
    lines.push(countStr)
    for (const finding of result.findings) {
      lines.push(`  ${statusTag(finding.status)} ${printable(finding.title)}`)
      if (finding.check) {
        const { base, head, command } = finding.check
        lines.push(`    ${dim}Check${reset} ${printable(command)} · ${dim}base${reset} ${base?.result ?? 'unavailable'} · ${dim}head${reset} ${head.result}`)
        if (head.detail) lines.push(`    ${dim}Detail${reset} ${printable(head.detail)}`)
      }
    }
    lines.push(`  ${dim}Coverage${reset} ${result.coverage.status} · ${printable(result.coverage.scope)}`)
    for (const gap of result.coverage.gaps) lines.push(`  ${yellow}Coverage gap:${reset} ${printable(gap)}`)
  }

  const numbers = new Map(result.citations.map((item, index) => [item.id, index + 1]))
  if (result.answer.claims.length) lines.push(heading('Model explanation'))
  for (const claim of result.answer.claims) {
    const prefix = claim.findingId ? `[${cyan(claim.findingId)}${reset}] ` : ''
    const refs = claim.evidenceIds.map(id => `[${numbers.get(id)}]`).join(' ')
    lines.push(`  ${prefix}${printable(claim.text)} ${dim}${refs}${reset}`)
  }
  for (const gap of result.answer.gaps) lines.push(`  ${yellow}Evidence gap:${reset} ${printable(gap)}`)
  if (result.answer.error) lines.push(`  ${red}${result.answer.error.message}${reset}`)

  if (result.packet.omittedFindingCount || result.packet.omittedEvidenceCount) {
    lines.push(`${dim}Model context omitted ${result.packet.omittedFindingCount} findings and ${result.packet.omittedEvidenceCount} evidence items.${reset}`)
  }

  for (const item of result.citations) {
    const n = numbers.get(item.id)
    const commit = item.commit.slice(0, 12)
    const url = item.url ? `\n      ${dim}${item.url}${reset}` : ''
    lines.push(`  ${dim}[${n}]${reset} ${yellow}${commit}${reset}:${cyan(item.path) + reset}:${item.startLine}-${item.endLine}${url}`)
  }

  if (result.trace) {
    for (const item of result.trace.evidence) {
      lines.push(`  ${heading('Excerpt')} [${numbers.get(item.id)}]`)
      lines.push(...item.text.split('\n').map(line => `    ${dim}│${reset} ${printable(line)}`))
    }
  }
  return lines.join('\n')
}

function renderDoctor(info) {
  return [
    `${bold}Code Evolver${reset} · ${heading('doctor')}`,
    `${bold}Node${reset} ${info.node}`,
    `${bold}Git${reset} ${info.git}`,
    info.repositoryChecked ? `${green}Repository resolves to a Git working tree.${reset}` : `${dim}No repository supplied.${reset}`
  ].join('\n')
}

function modelConfig(values) {
  if (!values.model) return null
  return {
    model: values.model, endpoint: values.endpoint, allowRemote: values['allow-remote'],
    key: values['api-key-env'] ? process.env[values['api-key-env']] : undefined,
    jsonSchema: values['json-schema'],
    timeoutMs: integer(values['timeout-ms'], 'timeout-ms', 30_000, 100, 120_000),
    maxOutputTokens: integer(values['max-output-tokens'], 'max-output-tokens', 768, 64, 4096)
  }
}

function writeOutput(data, outputPath) {
  if (outputPath && outputPath !== '-') {
    writeFileSync(outputPath, data + '\n', 'utf8')
  } else {
    writeResult(data)
  }
}

// ---------- Main ----------
export async function main(argv, { signal = undefined } = {}) {
  // --version (fast path)
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v' || argv[0] === 'version')) {
    writeResult(VERSION)
    return
  }

  if (!argv.length || argv[0] === '--help' || argv[0] === 'help') {
    writeResult(HELP)
    return
  }

  const [operation, ...args] = argv
  const permitted = {
    ask: ['path', 'repo', 'github-url', 'ref', 'tsconfig', 'anchor', 'limit', 'keyword-only'],
    'explain-impact': ['path', 'repo', 'github-url', 'report'],
    doctor: ['path', 'repo']
  }
  if (!Object.hasOwn(permitted, operation)) valueError('Choose ask, explain-impact, or doctor.')

  const shared = operation === 'doctor' ? ['path', 'repo', 'github-url', 'json', 'help', 'version', 'verbose', 'output', 'no-color'] :
    ['path', 'repo', 'github-url', 'json', 'help', 'version', 'verbose', 'output', 'no-color', 'trace', 'github-repo', 'prompt-bytes',
     'model', 'endpoint', 'allow-remote', 'api-key-env', 'json-schema', 'timeout-ms', 'max-output-tokens']

  let parsed
  try {
    parsed = parseArgs({ args, options: definitions, allowPositionals: true, tokens: true })
  } catch {
    valueError('Unknown or malformed argument. Run code-evolver --help for usage.')
  }

  const { values: rawValues, positionals, tokens } = parsed
  const usedOptions = tokens.filter(token => token.kind === 'option').map(token => token.name)

  // Duplicate and unsupported option detection
  if (new Set(usedOptions).size !== usedOptions.length ||
      usedOptions.some(option => !permitted[operation].includes(option) && !shared.includes(option))) {
    valueError('The command received a duplicate or unsupported option.')
  }

  if (rawValues.help) { writeResult(HELP); return }
  if (rawValues.version) { writeResult(VERSION); return }

  // Apply config file defaults
  const config = loadConfig(rawValues)
  const values = applyConfigDefaults(rawValues, config)

  if (operation === 'doctor') {
    if (values.repo !== undefined && !boundedString(values.repo, 2000)) valueError('--repo must be a nonempty path.')
    const info = doctor({ repo: values.repo })
    const output = values.json ? JSON.stringify(info, null, 2) : renderDoctor(info)
    writeOutput(output, values.output)
    return
  }

  // Validate source — --path, --repo, or --github-url (mutually exclusive)
  const hasPath = boundedString(values.path, 2000)
  const hasRepo = boundedString(values.repo, 2000)
  const hasGithubUrl = boundedString(values['github-url'], 2000)
  const sources = [hasPath, hasRepo, hasGithubUrl].filter(Boolean)
  if (sources.length === 0) valueError('Use --path DIR, --repo DIR, or --github-url URL to specify the codebase.')
  if (sources.length > 1) valueError('Use only one source: --path, --repo, or --github-url.')
  if (operation === 'explain-impact' && !boundedString(values.report, 2000)) valueError('--report is required.')
  if (values.ref !== undefined && !boundedString(values.ref, 300)) valueError('--ref must be a nonempty revision.')
  if (operation === 'ask' ? positionals.length !== 1 || !boundedString(positionals[0], 4000) : positionals.length) {
    valueError('Provide one quoted question for ask. Other commands take options only.')
  }

  const question = positionals[0]
  repositoryPath(values.tsconfig, 'tsconfig')
  repositoryPath(values.anchor, 'anchor')

  // --github-repo validation
  const github = values['github-repo']
  if (github !== undefined) {
    const safeGithub = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-'
    const parts = github.split('/')
    if (parts.length !== 2 || parts.some(part => !boundedString(part, 100) || part === '.' || part === '..' ||
        [...part].some(char => !safeGithub.includes(char)))) valueError('--github-repo must be an owner and repository name.')
  }

  // Model validation
  const generations = ['allow-remote', 'api-key-env', 'json-schema', 'timeout-ms', 'max-output-tokens']

  // If a provider config exists but no explicit --model/--endpoint, try to use it
  const provider = providerFromConfig(config)
  if (values.model === undefined && provider) {
    values.model = provider.model
    values.endpoint = provider.endpoint
    values['api-key-env'] = values['api-key-env'] ?? provider.apiKeyEnv
    values['json-schema'] = values['json-schema'] ?? provider.jsonSchema
    values['allow-remote'] = values['allow-remote'] ?? provider.allowRemote
  }

  if ((values.model === undefined) !== (values.endpoint === undefined) ||
      (!values.model && generations.some(option => values[option] !== undefined))) {
    valueError('Model settings require both --model and --endpoint.')
  }
  if (values.model !== undefined && !boundedString(values.model, 250)) valueError('--model requires an ID.')
  if (values['api-key-env'] !== undefined && !process.env[values['api-key-env']]) {
    valueError(`Environment variable ${values['api-key-env']} is empty or unset.`)
  }

  const model = modelConfig(values)
  const budget = integer(values['prompt-bytes'], 'prompt-bytes', 24_000, 1024, 96_000)

  // Verbose logging
  const verbose = values.verbose
  if (verbose) {
    writelnErr(`${dim}Code Evolver ${VERSION}${reset}`)
    writelnErr(`${dim}Operation:${reset} ${operation}${values.json ? ` ${dim}--json${reset}` : ''}`)
    writelnErr(`${dim}Config sources:${reset} CLI flags${config ? ' + file' : ''}${Object.values(config).length ? ' + env' : ''}`)
    if (values.model) {
      writelnErr(`${dim}Model:${reset} ${values.model} @ ${values.endpoint}`)
    }
  }

  // ── Source resolution: local path or GitHub URL ────────────────────
  const abortController = new AbortController()
  let workspaceInfo = null
  const sourcePath = hasPath ? values.path : (hasRepo ? values.repo : null)

  if (hasGithubUrl) {
    const parsed = parseGithubUrl(values['github-url'])
    if (!parsed) valueError('Could not parse --github-url. Use https://github.com/owner/repo or owner/repo shorthand.')
    if (verbose) {
      writelnErr(`${dim}Cloning${reset} ${parsed.url}`)
      writelnErr(`${dim}Target:${reset} ${parsed.owner}/${parsed.repo}${parsed.ref ? ` @ ${parsed.ref}` : ''}`)
    }
    const sClone = verbose ? null : startSpinner(`Cloning ${parsed.owner}/${parsed.repo}`)
    try {
      workspaceInfo = await ensureWorkspace(parsed, {
        ref: values.ref,
        signal: abortController.signal,
        timeoutMs: integer(values['timeout-ms'], 'timeout-ms', 120_000, 1_000, 600_000)
      })
      if (sClone) sClone.stop('Clone complete')
    } catch (error) {
      if (sClone) sClone.stop('Clone failed')
      throw error
    }
    if (verbose) {
      writelnErr(`${dim}Workspace:${reset} ${workspaceInfo.dir}`)
      writelnErr(`${dim}Commit:${reset} ${workspaceInfo.commit}`)
    }
    // Override repo with local workspace path and ref with resolved commit
    values.repo = workspaceInfo.dir
    if (!values.ref) values.ref = workspaceInfo.commit
  } else if (sourcePath) {
    // Local path — validate and set up workspace manifest
    const resolved = ensureLocalWorkspace(sourcePath)
    values.repo = resolved.dir
    if (!values.ref) values.ref = resolved.ref
    if (verbose) {
      writelnErr(`${dim}Codebase:${reset} ${resolved.dir}${resolved.isGit ? '' : ' (no git repo)'}`)
      if (resolved.commit) writelnErr(`${dim}Commit:${reset} ${resolved.commit}`)
    }
  }

  // Progress spinners (TTY only)
  const snap = verbose ? null : startSpinner('Reading repository snapshot')
  let result

  function onSignal(sig) {
    process.stderr.write(`\n${boldErr}Received ${sig}. Stopping...${resetErr}\n`)
    abortController.abort()
    process.exitCode = 130
  }
  process.once('SIGINT', () => onSignal('SIGINT'))
  process.once('SIGTERM', () => onSignal('SIGTERM'))

  try {
    if (operation === 'ask') {
      if (snap) snap.stop('Snapshot built')
      const sIndex = verbose ? null : startSpinner('Building search index')
      result = await ask({
        repo: values.repo, ref: values.ref, question,
        tsconfig: values.tsconfig, anchor: values.anchor,
        limit: integer(values.limit, 'limit', 12, 1, 40), budget,
        keywordOnly: values['keyword-only'], githubRepo: github,
        trace: values.trace, model, signal: abortController.signal
      })
      if (sIndex) sIndex.stop('Index done')
    } else {
      if (snap) snap.stop('Snapshot loaded')
      const sReport = verbose ? null : startSpinner('Loading impact report')
      const report = await loadReport(values.report)
      if (sReport) sReport.stop('Report loaded')
      const sImpact = verbose ? null : startSpinner('Preparing impact analysis')
      result = await explainImpact({
        repo: values.repo, report,
        budget, githubRepo: github, trace: values.trace,
        model, signal: abortController.signal
      })
      if (sImpact) sImpact.stop('Analysis ready')
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }

  const output = values.json ? JSON.stringify(result, null, 2) : render(result)
  writeOutput(output, values.output)

  if (verbose && result.timing) {
    writelnErr(`${dim}Timing:${reset}`)
    for (const [key, ms] of Object.entries(result.timing)) {
      if (typeof ms === 'number') writelnErr(`  ${dim}${key}:${reset} ${ms.toFixed(0)} ms`)
    }
  }

  if (result.answer.status === 'model_error') process.exitCode = 3
}

export function isMain(metaUrl, argvPath = process.argv[1]) {
  if (!argvPath) return false
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(metaUrl))
  } catch {
    return pathToFileURL(argvPath).href === metaUrl
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    const known = error instanceof CliError
    const message = known
      ? { code: error.code, message: error.message }
      : { code: error.code || 'INTERNAL', message: error.message || 'Unexpected CLI error.' }
    let hint = ''
    if (known && error.code === 'USAGE') {
      hint = `\n${dim}Run ${cyan}code-evolver --help${reset} ${dim}for usage information.${reset}`
    } else if (error.code === 'GIT_FAILED' || error.code === 'GIT_SPAWN_ERROR' || error.code === 'GIT_TERMINATED') {
      hint = `\n${dim}Check the repository URL or path and network connectivity.${reset}`
    } else if (error.code === 'INVALID_REPORT') {
      hint = `\n${dim}Check the impact report schema in the documentation.${reset}`
    }
    // Errors on stderr, colored if TTY
    process.stderr.write(`${boldErr}Error [${message.code}]:${resetErr} ${message.message}${hint}\n`)
    process.exitCode = known ? 2 : 1
  })
}
