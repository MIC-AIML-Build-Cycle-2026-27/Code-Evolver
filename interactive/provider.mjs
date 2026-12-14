import { applyConfigDefaults, loadConfig, providerFromConfig } from '../src/config.mjs'

export const options = {
  repo: { type: 'string', short: 'C' },
  ref: { type: 'string' },
  model: { type: 'string' },
  endpoint: { type: 'string' },
  'api-key-env': { type: 'string' },
  'allow-remote': { type: 'boolean' },
  'timeout-ms': { type: 'string' },
  'max-output-tokens': { type: 'string' },
  tsconfig: { type: 'string' },
  anchor: { type: 'string' },
  limit: { type: 'string' },
  'prompt-bytes': { type: 'string' },
  'github-repo': { type: 'string' },
  'keyword-only': { type: 'boolean' },
  'json-schema': { type: 'boolean' },
  trace: { type: 'boolean' },
  'no-color': { type: 'boolean' },
  'no-save': { type: 'boolean' },
  resume: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' }
}

export function settings(root, flags) {
  const config = loadConfig({ repo: root })
  const provider = providerFromConfig(config)
  const values = applyConfigDefaults({
    model: process.env.CODEV_MODEL,
    endpoint: process.env.CODEV_ENDPOINT,
    'api-key-env': process.env.CODEV_API_KEY_ENV,
    'allow-remote': process.env.CODEV_ALLOW_REMOTE === undefined ? undefined : process.env.CODEV_ALLOW_REMOTE === 'true',
    ...flags
  }, config)
  return {
    model: values.model ?? provider?.model,
    endpoint: values.endpoint ?? provider?.endpoint,
    apiKeyEnv: values['api-key-env'] ?? provider?.apiKeyEnv,
    allowRemote: values['allow-remote'] === true,
    timeoutMs: integer(values['timeout-ms'], 'timeout-ms', 60_000, 100, 120_000),
    maxOutputTokens: integer(values['max-output-tokens'], 'max-output-tokens', 2048, 64, 4096),
    ref: values.ref ?? 'HEAD',
    tsconfig: values.tsconfig,
    anchor: values.anchor,
    githubRepo: values['github-repo'],
    limit: integer(values.limit, 'limit', 12, 1, 40),
    budget: integer(values['prompt-bytes'], 'prompt-bytes', 24_000, 1024, 96_000),
    keywordOnly: values['keyword-only'] === true,
    jsonSchema: values['json-schema'] ?? provider?.jsonSchema,
    trace: values.trace === true
  }
}

function integer(input, name, fallback, min, max) {
  if (input === undefined) return fallback
  const value = Number(input)
  if (!/^\d+$/u.test(String(input)) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error('--' + name + ' must be an integer from ' + min + ' to ' + max + '.')
  }
  return value
}

export function endpoint(input, allowRemote) {
  let url
  try { url = new URL(input) } catch { throw new Error('Set a full chat completions URL using --endpoint or /connect.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Use an HTTP(S) endpoint URL without embedded credentials, query parameters, or a fragment.')
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!local && (!allowRemote || url.protocol !== 'https:')) {
    throw new Error('Remote model endpoints require HTTPS and --allow-remote.')
  }
  return url
}

function apiKey(settings) {
  if (!settings.apiKeyEnv) return undefined
  const key = process.env[settings.apiKeyEnv]
  if (!key) throw new Error('Set the environment variable ' + settings.apiKeyEnv + ' for model authentication.')
  return key
}

export function redacted(text, settings) {
  const key = settings.apiKeyEnv && process.env[settings.apiKeyEnv]
  return key ? String(text).replaceAll(key, '[redacted]') : String(text)
}

export function pinnedModel(settings) {
  if (!settings.endpoint || !settings.model) return null
  return {
    model: settings.model, endpoint: endpoint(settings.endpoint, settings.allowRemote).href,
    key: apiKey(settings),
    allowRemote: settings.allowRemote, timeoutMs: settings.timeoutMs,
    maxOutputTokens: settings.maxOutputTokens, jsonSchema: settings.jsonSchema
  }
}

async function request(settings, url, signal, body) {
  const key = apiKey(settings)
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(settings.timeoutMs)]),
    headers: { ...(key && { Authorization: 'Bearer ' + key }), ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Model endpoint returned HTTP ' + response.status + '.')
  }
  if (!response.body) throw new Error('The model endpoint returned an empty response.')
  const decoder = new TextDecoder()
  let result = ''
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > 2 * 1024 * 1024) throw new Error('The model response exceeded 2 MiB.')
    result += decoder.decode(chunk, { stream: true })
  }
  try { return JSON.parse(result + decoder.decode()) } catch { throw new Error('The model endpoint response is not valid JSON.') }
}

export async function discoverModels(settings, signal) {
  const url = endpoint(settings.endpoint, settings.allowRemote)
  if (!/\/chat\/completions\/?$/u.test(url.pathname)) throw new Error('Model discovery requires a /chat/completions endpoint.')
  url.pathname = url.pathname.replace(/\/chat\/completions\/?$/u, '/models')
  const response = await request(settings, url, signal)
  if (!Array.isArray(response?.data)) throw new Error('The endpoint did not return a model list.')
  return response.data.map(item => item?.id).filter(id => typeof id === 'string').slice(0, 100)
}

export async function completion(settings, messages, tools, signal) {
  const url = endpoint(settings.endpoint, settings.allowRemote)
  const response = await request(settings, url, signal, {
    model: settings.model, messages, tools, max_tokens: settings.maxOutputTokens
  })
  const message = response?.choices?.[0]?.message
  if (!message) throw new Error('The model endpoint did not return a chat message.')
  const content = typeof message.content === 'string' ? message.content : null
  const toolCalls = message.tool_calls ?? []
  if (!Array.isArray(toolCalls) || toolCalls.length > 12 || toolCalls.some(call => call?.type !== 'function' ||
      typeof call.id !== 'string' || typeof call.function?.name !== 'string' ||
      typeof call.function.arguments !== 'string') || new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) {
    throw new Error('The model returned invalid tool calls.')
  }
  if (!content?.trim() && !toolCalls.length) throw new Error('The model returned an empty reply.')
  return { role: 'assistant', content, ...(toolCalls.length && { tool_calls: toolCalls }) }
}
