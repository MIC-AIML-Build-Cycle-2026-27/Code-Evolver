import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import ts from 'typescript'

const BASE_FILES = {
  'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, module: 'NodeNext', noEmit: true, target: 'ES2022' },
    include: ['packages/**/*.ts']
  }),
  'packages/config/config.ts': [
    'export function loadConfig(path: string) {',
    '  return { path, ttl: 600 }',
    '}'
  ].join('\r\n') + '\r\n',
  'packages/config/index.ts': 'export { loadConfig as readSettings } from "./config.js"\n',
  'packages/web/main.ts': [
    'import { readSettings } from "../config/index.js"',
    'export const settings = readSettings("site.json")'
  ].join('\n') + '\n',
  'packages/metrics/load.ts': [
    'export function loadConfig(metric: string) {',
    '  return { metric, sampleRate: 0.25 }',
    '}'
  ].join('\n') + '\n',
  'packages/web/cache.ts': [
    'import { settings } from "./main.js"',
    'export const cacheSeconds = settings.ttl'
  ].join('\n') + '\n',
  'packages/web/warm.ts': [
    'import { cacheSeconds } from "./cache.js"',
    'export const warmInterval = cacheSeconds / 3'
  ].join('\n') + '\n',
  'packages/web/web.test.ts': [
    'import { settings } from "./main.js"',
    'export const integrationTarget = settings.path'
  ].join('\n') + '\n',
  'packages/shared/csv.ts': 'export function splitRow(line: string) { return line.split(",") }\n',
  'packages/metrics/report.ts': 'export const metricsTitle = "Observabilité 🚦"\n',
  'docs/cache.md': '# Cache settings\nUse ttl to control expiration.\n',
  'docs/legacy.md': '# Retired fallback\nThe legacy mode used staleMarkerPigeon.\n'
}
const HEAD_CONFIG = [
  'export type ConfigOptions = { readonly ttl: number }',
  'export function loadConfig(path: string, options: ConfigOptions) {',
  '  return { path, ttl: options.ttl }',
  '}'
].join('\r\n') + '\r\n'

export function makeFixture() {
  const temp = realpathSync(tmpdir())
  const repo = mkdtempSync(join(temp, 'code-evolver-fixture-'))
  function write(path, text) {
    const target = join(repo, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text, 'utf8')
  }
  function git(...args) {
    const time = args.includes('Require explicit options') ? '2026-01-01T00:01:00Z' : '2026-01-01T00:00:00Z'
    const command = spawnSync('git', [
      '-C', repo, '-c', 'user.name=Code Evolver Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks',
      ...args
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time } })
    if (command.error || command.status !== 0) throw new Error(`Fixture git ${args[0]} failed: ${command.stderr}`)
    return command.stdout.trim()
  }
  function diagnostics() {
    const configPath = join(repo, 'tsconfig.json')
    const read = ts.readConfigFile(configPath, ts.sys.readFile)
    if (read.error) throw new Error('Fixture config could not be read.')
    const config = ts.parseJsonConfigFileContent(read.config, ts.sys, repo)
    if (config.errors.length) throw new Error('Fixture config failed.')
    const program = ts.createProgram(config.fileNames, config.options)
    return ts.getPreEmitDiagnostics(program).map(diagnostic => ({
      code: diagnostic.code,
      detail: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
    }))
  }
  const cleanup = () => {
    const target = realpathSync(repo)
    if (target !== repo || dirname(target) !== temp || !basename(target).startsWith('code-evolver-fixture-')) {
      throw new Error('Invalid fixture cleanup path.')
    }
    rmSync(target, { recursive: true, force: true })
  }
  try {
    git('init', '--quiet')
    for (const [path, source] of Object.entries(BASE_FILES)) write(path, source)
    git('add', '-A')
    git('commit', '--quiet', '-m', 'Fixture base')
    const base = git('rev-parse', 'HEAD')
    const baseResult = diagnostics()
    write('packages/config/config.ts', HEAD_CONFIG)
    rmSync(join(repo, 'docs/legacy.md'))
    git('add', '-A')
    git('commit', '--quiet', '-m', 'Require explicit options')
    const head = git('rev-parse', 'HEAD')
    const headResult = diagnostics()
    if (baseResult.length !== 0 || headResult.length !== 1 || headResult[0].code !== 2554) {
      throw new Error(`Unexpected fixture checks: ${JSON.stringify({ baseResult, headResult })}`)
    }
    const multiple = (commit, path, startLine, endLine, kind) => ({ commit, path, startLine, endLine, kind })
    const report = {
      schemaVersion: 1, baseCommit: base, headCommit: head,
      coverage: { status: 'partial', scope: 'Synthetic TypeScript fixture', gaps: ['Integration service was not available.'] },
      findings: [
        {
          id: 'required-config-options', title: 'Web caller omits required config options', status: 'confirmed_regression',
          spans: [
            multiple(base, 'packages/config/config.ts', 1, 3, 'declaration'),
            multiple(head, 'packages/config/config.ts', 2, 4, 'declaration'),
            multiple(head, 'packages/web/main.ts', 1, 2, 'caller')
          ],
          check: {
            id: 'fixture-typecheck', command: 'TypeScript getPreEmitDiagnostics with fixture tsconfig',
            environment: `Node ${process.version}, TypeScript ${ts.version}`,
            base: { commit: base, result: 'passed' },
            head: { commit: head, result: 'failed', detail: `TS${headResult[0].code}: ${headResult[0].detail}` }
          }
        },
        {
          id: 'service-unavailable', title: 'Web integration behavior remains unverified', status: 'unverified',
          spans: [multiple(head, 'packages/web/web.test.ts', 1, 2, 'test')]
        }
      ]
    }
    const reportFile = join(repo, 'impact.json')
    writeFileSync(reportFile, JSON.stringify(report, null, 2))
    return { repo, base, head, report, reportFile, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}
