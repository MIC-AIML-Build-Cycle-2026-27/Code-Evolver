import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path/posix'
import { join as winJoin } from 'node:path'

const CONFIG_NAMES = ['opencode.json', '.code-evolverrc']

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch { return null }
}

function resolve(path) {
  // path/posix join works on Windows too; but we need platform separators for user dirs
  return winJoin(...path.split('/'))
}

function candidatePaths(repo) {
  const paths = []
  // Project-level (repo or cwd)
  if (repo) {
    for (const name of CONFIG_NAMES) paths.push(winJoin(repo, name))
  }
  for (const name of CONFIG_NAMES) paths.push(winJoin(process.cwd(), name))
  // User-level
  const home = homedir()
  if (home) {
    paths.push(winJoin(home, '.config', 'code-evolver', 'config.json'))
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || process.env.LOCALAPPDATA || ''
      if (appData) paths.push(winJoin(appData, 'CodeEvolver', 'config.json'))
    }
  }
  return paths
}

function mergeConfig(base, overlay) {
  if (!overlay) return base
  const result = { ...base }
  for (const key of Object.keys(overlay)) {
    if (key === 'providers' && overlay.providers && base.providers) {
      result.providers = { ...base.providers, ...overlay.providers }
    } else if (overlay[key] !== undefined && overlay[key] !== null) {
      result[key] = overlay[key]
    }
  }
  return result
}

/**
 * Load configuration from all sources with precedence:
 *   1. Explicit CLI flags (applied after load)
 *   2. Environment variables
 *   3. Project-level config file (repo / cwd)
 *   4. User-level config file (~/.config/code-evolver/config.json or %APPDATA%/CodeEvolver/config.json)
 *   5. Defaults
 */
export function loadConfig(cliValues) {
  let config = {}
  const repo = cliValues?.repo ?? process.env.CODE_EVOLVER_REPO

  // 1. Scan config files (lowest precedence)
  for (const path of candidatePaths(repo)) {
    const parsed = readJson(path)
    if (parsed) {
      config = mergeConfig(config, parsed)
      break
    }
  }

  // 2. Environment variables (medium precedence)
  const envVars = {
    repo: process.env.CODE_EVOLVER_REPO,
    ref: process.env.CODE_EVOLVER_REF,
    model: process.env.CODE_EVOLVER_MODEL,
    endpoint: process.env.CODE_EVOLVER_ENDPOINT,
    'json-schema': process.env.CODE_EVOLVER_JSON_SCHEMA === 'true' ? true : undefined,
    'allow-remote': process.env.CODE_EVOLVER_ALLOW_REMOTE === 'true' ? true : undefined,
    'keyword-only': process.env.CODE_EVOLVER_KEYWORD_ONLY === 'true' ? true : undefined,
    limit: process.env.CODE_EVOLVER_LIMIT ? Number(process.env.CODE_EVOLVER_LIMIT) : undefined,
    'prompt-bytes': process.env.CODE_EVOLVER_PROMPT_BYTES ? Number(process.env.CODE_EVOLVER_PROMPT_BYTES) : undefined,
    'timeout-ms': process.env.CODE_EVOLVER_TIMEOUT_MS ? Number(process.env.CODE_EVOLVER_TIMEOUT_MS) : undefined,
    'max-output-tokens': process.env.CODE_EVOLVER_MAX_OUTPUT_TOKENS ? Number(process.env.CODE_EVOLVER_MAX_OUTPUT_TOKENS) : undefined,
    'api-key-env': process.env.CODE_EVOLVER_API_KEY_ENV,
    'github-repo': process.env.CODE_EVOLVER_GITHUB_REPO,
    anchor: process.env.CODE_EVOLVER_ANCHOR,
    tsconfig: process.env.CODE_EVOLVER_TSCONFIG,
  }
  config = mergeConfig(config, Object.fromEntries(Object.entries(envVars).filter(([, v]) => v !== undefined)))

  // 3. CLI flags (highest precedence) — applied externally; return merged config for defaults
  return config
}

/**
 * Extract default values from config for CLI options not explicitly set.
 */
export function applyConfigDefaults(values, config) {
  const result = { ...values }
  const defaults = {
    repo: config.repo,
    ref: config.ref,
    tsconfig: config.tsconfig,
    anchor: config.anchor,
    'github-repo': config['github-repo'],
    limit: config.limit,
    'prompt-bytes': config['prompt-bytes'],
    model: config.model,
    endpoint: config.endpoint,
    'api-key-env': config['api-key-env'],
    'allow-remote': config['allow-remote'],
    'json-schema': config['json-schema'],
    'keyword-only': config['keyword-only'],
    'timeout-ms': config['timeout-ms'],
    'max-output-tokens': config['max-output-tokens'],
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (result[key] === undefined && value !== undefined) {
      result[key] = value
    }
  }
  return result
}

/**
 * Read an `opencode.json` provider block to populate model settings.
 * Returns { model, endpoint, apiKeyEnv, jsonSchema, allowRemote } if a kado provider is configured.
 */
export function providerFromConfig(config) {
  if (!config.providers || typeof config.providers !== 'object') return null
  for (const [name, provider] of Object.entries(config.providers)) {
    if (!provider || typeof provider !== 'object') continue
    const models = provider.models
    if (!models || typeof models !== 'object') continue
    // Pick the first available model
    for (const modelEntry of Object.values(models)) {
      if (!modelEntry || typeof modelEntry !== 'object') continue
      const modelID = modelEntry.modelID
      if (!modelID) continue
      const envVar = Array.isArray(provider.env) ? provider.env.find(e => e.startsWith('KADO_')) || provider.env[0] : undefined
      let endpoint
      const base = provider.settings?.baseURL
      if (base) {
        // Remove trailing slashes
        let clean = base
        while (clean.endsWith('/')) clean = clean.slice(0, -1)
        endpoint = `${clean}/chat/completions`
      }
      return {
        model: modelID,
        endpoint,
        apiKeyEnv: envVar,
        jsonSchema: true,
        allowRemote: true
      }
    }
  }
  return null
}
