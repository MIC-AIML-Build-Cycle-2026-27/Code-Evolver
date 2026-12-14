import ts from 'typescript'
import { dirname, normalize } from 'node:path/posix'
import { createHash } from 'node:crypto'
import { CliError, lineExcerpt, sourceKind, sourceLines } from './snapshot.mjs'
import { classifyPath, isTypeScriptPath } from './languages.mjs'
import { createTreeSitterSession, extractSpans, parseWithTreeSitter } from './treesitter.mjs'
import { buildNonTsEdges, extractTreeSitterRefs, parseGoModModule } from './resolvers.mjs'

const ROOT = '/workspace'
const WORKSPACE_PREFIX = ROOT + '/'
const MAX_CHUNKS = 30_000
const MAX_EDGES = 200_000
const EXCERPT_BYTES = 12_000

export function evidence(commit, path, startLine, endLine, kind, text, symbol = null) {
  const id = createHash('sha256').update(JSON.stringify([commit, path, startLine, endLine, kind, text])).digest('hex')
  return { id, commit, path, startLine, endLine, kind, symbol, text }
}

function virtualHost(snapshot) {
  const files = new Map(Array.from(snapshot.files, ([path, text]) => [WORKSPACE_PREFIX + path, text]))
  const entries = new Map([[ROOT, { files: [], directories: [] }]])
  for (const path of files.keys()) {
    let child = path
    let kind = 'files'
    while (child !== ROOT) {
      const parent = dirname(child)
      if (!entries.has(parent)) entries.set(parent, { files: [], directories: [] })
      const members = entries.get(parent)[kind]
      const name = child.slice(parent.length + 1)
      if (!members.includes(name)) members.push(name)
      child = parent
      kind = 'directories'
    }
  }
  return {
    readFile: file => files.get(normalize(file)),
    fileExists: file => files.has(normalize(file)),
    directoryExists: dir => entries.has(normalize(dir)),
    getDirectories: dir => entries.get(normalize(dir))?.directories ?? [],
    getCurrentDirectory: () => ROOT,
    useCaseSensitiveFileNames: true,
    readDirectory: (path, extensions, excludes, includes, depth) => ts.matchFiles(
      path, extensions, excludes, includes, true, ROOT, depth,
      dir => entries.get(normalize(dir)) ?? { files: [], directories: [] }, normalize
    ),
    onUnRecoverableConfigFileDiagnostic: () => {}
  }
}

function createProject(snapshot, configPath) {
  const host = virtualHost(snapshot)
  const fileNames = Array.from(snapshot.files.keys())
    .filter(path => isTypeScriptPath(path)).map(path => WORKSPACE_PREFIX + path)
  const config = configPath ?? (snapshot.files.has('tsconfig.json') ? 'tsconfig.json' : null)
  let parsed
  if (config) {
    if (!snapshot.files.has(config)) throw new CliError('CONFIG_NOT_FOUND', 'The requested tsconfig is absent from the selected revision.')
    parsed = ts.getParsedCommandLineOfConfigFile(WORKSPACE_PREFIX + config, {}, host)
    if (!parsed || parsed.errors.some(error => error.category === ts.DiagnosticCategory.Error)) {
      throw new CliError('INVALID_TSCONFIG', 'Cannot resolve this tsconfig from the snapshot. Check extends, inputs, and dependency availability.')
    }
  }
  const defaults = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
  const options = {
    ...defaults, ...parsed?.options, noLib: true, types: [], noEmit: true, plugins: [],
    disableSourceOfProjectReferenceRedirect: true, incremental: false
  }
  const rootNames = parsed?.fileNames.filter(path => fileNames.includes(path)) ?? fileNames
  if (!rootNames.length && fileNames.length && configPath) {
    throw new CliError('EMPTY_TSCONFIG', 'This tsconfig has no local TypeScript inputs. Select a leaf project.')
  }
  const project = ts.createProgram(rootNames, options, {
    ...host,
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: file => file,
    getDefaultLibFileName: () => '/disabled-default-lib.d.ts',
    getNewLine: () => '\n',
    writeFile: () => { throw new Error('This compiler host is read-only.') },
    getSourceFile: (file, target) => {
      const text = host.readFile(file)
      return text === undefined ? undefined : ts.createSourceFile(file, text, target, true)
    }
  })
  return { project, options, config, hasProjectReferences: Boolean(parsed?.projectReferences?.length), fileNames }
}

function lineFinder(lines) {
  const lineEnds = []
  let offset = 0
  for (const text of lines) {
    offset += text.length + 1
    lineEnds.push(offset)
  }
  return position => {
    let left = 0
    let right = lineEnds.length - 1
    while (left < right) {
      const middle = Math.floor((left + right) / 2)
      if (position < lineEnds[middle]) right = middle
      else left = middle + 1
    }
    return left + 1
  }
}

function ranges(file, locate) {
  const spans = []
  for (const node of file.statements) {
    const start = node.getStart(file, true)
    const startLine = locate(start)
    const endLine = locate(Math.max(start, node.end - 1))
    const name = ts.isVariableStatement(node) ? node.declarationList.declarations[0]?.name : node.name
    const symbol = name?.getText(file).slice(0, 150) ?? null
    const last = spans.at(-1)
    if (last && startLine <= last.endLine) {
      last.endLine = Math.max(last.endLine, endLine)
      last.symbol ??= symbol
    } else spans.push({ startLine, endLine, symbol })
  }
  return spans
}

function documentRanges(lines) {
  const ranges = []
  let startLine = 1
  let symbol = null
  let fence
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trimStart()
    const marker = trimmed.startsWith('```') ? '`' : trimmed.startsWith('~~~') ? '~' : null
    if (marker) {
      if (!fence) fence = marker
      else if (fence === marker && [...trimmed.trimEnd()].every(char => char === marker)) fence = null
      continue
    }
    if (fence || !trimmed.startsWith('#')) continue
    let headingEnd = 0
    while (trimmed[headingEnd] === '#') headingEnd++
    if (headingEnd > 6 || trimmed[headingEnd] !== ' ') continue
    if (index >= startLine) ranges.push({ startLine, endLine: index, symbol })
    startLine = index + 1
    symbol = trimmed.slice(headingEnd).trim().slice(0, 150)
  }
  ranges.push({ startLine, endLine: lines.length, symbol })
  return ranges
}

function addRanges(chunks, commit, path, lines, spans, kind, coverage) {
  for (const span of spans) {
    let start = span.startLine
    while (start <= span.endLine) {
      let end = start
      let bytes = 0
      while (end <= span.endLine && end - start < 48) {
        const size = Buffer.byteLength(lines[end - 1]) + 1
        if (bytes + size > EXCERPT_BYTES) break
        bytes += size
        end++
      }
      if (end === start) {
        coverage.oversizedLines++
        start++
        continue
      }
      const text = lineExcerpt(lines, start, end - 1)
      if (text.trim()) {
        if (chunks.size === MAX_CHUNKS) throw new CliError('CHUNK_LIMIT', 'Snapshot generated too many evidence chunks.')
        const chunk = evidence(commit, path, start, end - 1, kind, text, span.symbol)
        chunks.set(chunk.id, chunk)
      }
      start = end
    }
  }
}

function referencedSymbols(file, checker, visit) {
  const stack = [file]
  while (stack.length) {
    const node = stack.pop()
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const declaration = checker.getResolvedSignature(node)?.declaration
      if (declaration) visit(node, declaration)
    } else if (ts.isTypeReferenceNode(node) || ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(ts.isTypeReferenceNode(node) ? node.typeName : node)
      const resolved = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)
      const declaration = resolved?.valueDeclaration ?? resolved?.declarations?.[0]
      if (declaration) visit(node, declaration)
    }
    node.forEachChild(child => { stack.push(child) })
  }
}

export async function buildIndex(snapshot, configPath, treeSitterOptions = {}) {
  const { project, options, config, hasProjectReferences, fileNames } = createProject(snapshot, configPath)
  const chunks = new Map()
  const compilerFiles = new Map()
  const locations = new Map()
  const coverage = {
    ...snapshot.coverage, config, hasProjectReferences, compilerFiles: 0, parseErrors: 0,
    unresolvedImports: 0, oversizedLines: 0, edgeLimitReached: false, syntaxFallbackFiles: []
  }
  const nonTsCodeFiles = []
  const sortedPaths = Array.from(snapshot.files.keys()).sort()
  for (const path of sortedPaths) {
    const text = snapshot.files.get(path)
    const info = classifyPath(path)
    if (!info || info.kind === 'config') continue
    const lines = sourceLines(text)
    if (info.kind === 'doc') {
      addRanges(chunks, snapshot.commit, path, lines, documentRanges(lines), 'doc', coverage)
      continue
    }
    if (info.language !== 'typescript') {
      nonTsCodeFiles.push({ path, text, lines, info })
      continue
    }
    const programFile = project.getSourceFile(WORKSPACE_PREFIX + path)
    const file = programFile ?? ts.createSourceFile(path, text, options.target ?? ts.ScriptTarget.ESNext, true)
    if (file.parseDiagnostics.length > 0) coverage.parseErrors++
    const locate = lineFinder(lines)
    if (programFile) {
      compilerFiles.set(path, file)
      locations.set(path, locate)
    }
    const spans = file.statements.length ? ranges(file, locate) : [{ startLine: 1, endLine: lines.length }]
    addRanges(chunks, snapshot.commit, path, lines, spans, 'code', coverage)
  }

  const parsedRefs = new Map()
  if (nonTsCodeFiles.length) {
    const goModule = parseGoModModule(snapshot)
    let tsSession = null
    let sessionError = null
    try {
      tsSession = await createTreeSitterSession(treeSitterOptions)
    } catch (error) {
      sessionError = error.message || 'runtime_init_failed'
    }
    try {
      for (const { path, text, lines, info } of nonTsCodeFiles) {
        if (lines.some(line => Buffer.byteLength(line) > EXCERPT_BYTES)) {
          coverage.syntaxFallbackFiles.push({ path, reason: 'oversized_line' })
          addRanges(chunks, snapshot.commit, path, lines, [{ startLine: 1, endLine: lines.length, symbol: null }], 'code', coverage)
          continue
        }
        if (!tsSession) {
          coverage.syntaxFallbackFiles.push({ path, reason: sessionError })
          addRanges(chunks, snapshot.commit, path, lines, [{ startLine: 1, endLine: lines.length, symbol: null }], 'code', coverage)
          continue
        }
        let tree = null
        try {
          const parsed = await parseWithTreeSitter(tsSession, info.grammar, text, treeSitterOptions.parseTimeoutMs ?? 2000)
          tree = parsed.tree
          if (!tree) {
            coverage.syntaxFallbackFiles.push({ path, reason: parsed.reason || 'parse_failed' })
            addRanges(chunks, snapshot.commit, path, lines, [{ startLine: 1, endLine: lines.length, symbol: null }], 'code', coverage)
            continue
          }
          if (tree.rootNode.hasError) coverage.parseErrors++
          const spans = extractSpans(tree.rootNode, info.language, info, lines.length)
          addRanges(chunks, snapshot.commit, path, lines, spans.length ? spans : [{ startLine: 1, endLine: lines.length, symbol: null }], 'code', coverage)
          const refs = extractTreeSitterRefs(path, info.language, tree.rootNode, snapshot.files, goModule)
          parsedRefs.set(path, { language: info.language, refs })
        } catch (error) {
          coverage.syntaxFallbackFiles.push({ path, reason: error.message || 'grammar_or_parse_failed' })
          addRanges(chunks, snapshot.commit, path, lines, [{ startLine: 1, endLine: lines.length, symbol: null }], 'code', coverage)
        } finally {
          if (tree) try { tree.delete() } catch {}
        }
      }
    } finally {
      if (tsSession) try { tsSession.close() } catch {}
    }
  }
  coverage.compilerFiles = compilerFiles.size
  coverage.syntaxOnlyFiles = fileNames.length - compilerFiles.size
  const fileChunks = new Map()
  for (const chunk of chunks.values()) {
    if (!fileChunks.has(chunk.path)) fileChunks.set(chunk.path, [])
    fileChunks.get(chunk.path).push(chunk)
  }
  const at = (path, line) => fileChunks.get(path)?.find(chunk => chunk.startLine <= line && chunk.endLine >= line)
  const neighbors = new Map()
  const checker = project.getTypeChecker()
  let edges = 0
  for (const [path, file] of compilerFiles) {
    for (const statement of file.statements) {
      if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
          statement.moduleSpecifier && !checker.getSymbolAtLocation(statement.moduleSpecifier)) coverage.unresolvedImports++
    }
    if (coverage.edgeLimitReached) continue
    referencedSymbols(file, checker, (node, target) => {
      if (coverage.edgeLimitReached) return
      const targetFile = target.getSourceFile()
      if (!targetFile.fileName.startsWith(WORKSPACE_PREFIX)) return
      const targetPath = targetFile.fileName.slice(WORKSPACE_PREFIX.length)
      const src = at(path, locations.get(path)(node.getStart(file)))
      const dst = at(targetPath, locations.get(targetPath)?.(target.getStart(targetFile)))
      if (!src || !dst || src.id === dst.id) return
      if (!neighbors.has(src.id)) neighbors.set(src.id, new Set())
      if (!neighbors.has(dst.id)) neighbors.set(dst.id, new Set())
      if (neighbors.get(src.id).has(dst.id)) return
      if (++edges > MAX_EDGES) {
        coverage.edgeLimitReached = true
        return
      }
      neighbors.get(src.id).add(dst.id)
      neighbors.get(dst.id).add(src.id)
    })
  }
  if (parsedRefs.size) {
    buildNonTsEdges({
      parsedRefs, fileChunks, chunks, neighbors, coverage,
      maxEdges: treeSitterOptions.maxEdges ?? MAX_EDGES
    })
  }
  return { chunks, neighbors, coverage }
}

const segmenter = new Intl.Segmenter('en', { granularity: 'word' })
const stop = new Set(['a', 'an', 'and', 'are', 'did', 'does', 'for', 'from', 'how', 'in', 'is', 'of', 'on', 'or', 'the', 'to', 'what', 'where', 'which', 'with'])

function tokens(text) {
  const terms = []
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (!isWordLike) continue
    terms.push(segment.toLowerCase())
    let piece = ''
    const chars = Array.from(segment)
    for (const [index, char] of chars.entries()) {
      const lower = char.toLowerCase()
      const previous = chars[index - 1]
      const next = chars[index + 1]
      const lowerLetter = value => value && value === value.toLowerCase() && value !== value.toUpperCase()
      if (char === '_' || (char !== lower && (lowerLetter(previous) || lowerLetter(next)))) {
        if (piece) terms.push(piece)
        piece = ''
      }
      if (char !== '_') piece += lower
    }
    if (piece && piece !== segment.toLowerCase()) terms.push(piece)
  }
  return terms.filter(value => value.length > 1 && !stop.has(value))
}

export function retrieve(index, question, { limit = 12, graph = true, anchor } = {}) {
  const query = new Set(tokens(question))
  const docs = []
  const frequencies = new Map()
  let total = 0
  for (const chunk of index.chunks.values()) {
    const all = tokens(chunk.text)
    const matches = new Map()
    for (const term of all) if (query.has(term)) matches.set(term, (matches.get(term) ?? 0) + 1)
    for (const term of matches.keys()) frequencies.set(term, (frequencies.get(term) ?? 0) + 1)
    docs.push({ chunk, matches, size: all.length })
    total += all.length
  }
  const average = Math.max(1, total / Math.max(docs.length, 1))
  const candidates = new Map()
  for (const { chunk, matches, size } of docs) {
    let score = 0
    for (const [term, count] of matches) {
      const df = frequencies.get(term)
      score += Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) *
        (count * 2.2) / (count + 1.2 * (0.25 + 0.75 * size / average))
    }
    const exact = chunk.symbol && query.has(chunk.symbol.toLowerCase())
    if (exact) score += 4
    if (anchor && chunk.path === anchor && score > 0) score += 2
    if (score > 0) candidates.set(chunk.id, { id: chunk.id, score, reasons: exact ? ['keyword', 'exact_symbol'] : ['keyword'] })
  }
  const order = (left, right) => {
    if (left.score !== right.score) return right.score - left.score
    const a = index.chunks.get(left.id)
    const b = index.chunks.get(right.id)
    if (a.path !== b.path) return a.path < b.path ? -1 : 1
    return a.startLine - b.startLine || a.endLine - b.endLine
  }
  const seeds = [...candidates.values()].sort(order).slice(0, 4)
  if (graph) {
    for (const seed of seeds) {
      for (const id of [...(index.neighbors.get(seed.id) ?? [])].sort().slice(0, 24)) {
        const current = candidates.get(id)
        const graphScore = seed.score * 0.7
        if (current) {
          if (!current.reasons.includes('compiler_reference')) {
            current.score += graphScore
            current.reasons.push('compiler_reference')
          }
        } else candidates.set(id, { id, score: graphScore, reasons: ['compiler_reference'] })
      }
    }
  }
  // Let expansion add context without crowding out the top lexical anchors.
  const protectedIds = new Set(graph ? seeds.slice(0, Math.ceil(limit / 2)).map(item => item.id) : [])
  const ranked = [
    ...[...protectedIds].map(id => candidates.get(id)),
    ...[...candidates.values()].filter(item => !protectedIds.has(item.id)).sort(order)
  ]
  return { ranked: ranked.slice(0, limit), matches: ranked.length }
}
