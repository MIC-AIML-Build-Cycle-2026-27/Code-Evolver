import { performance } from 'node:perf_hooks'
import { Parser, Language } from 'web-tree-sitter'

let initPromise = null
const grammarPromises = new Map()

export function initRuntime(initializer = () => Parser.init()) {
  if (!initPromise) {
    initPromise = Promise.resolve().then(initializer).catch(error => {
      initPromise = null
      throw error
    })
  }
  return initPromise
}

export function loadGrammar(grammarFile, loader) {
  if (!loader && grammarPromises.has(grammarFile)) return grammarPromises.get(grammarFile)
  const load = async () => {
    await initRuntime()
    if (loader) return loader(grammarFile)
    const url = new URL('./grammars/' + grammarFile, import.meta.url)
    return Language.load(url)
  }
  const promise = load().catch(error => {
    if (!loader) grammarPromises.delete(grammarFile)
    throw error
  })
  if (!loader) grammarPromises.set(grammarFile, promise)
  return promise
}

export function resetRuntimeCacheForTests() {
  initPromise = null
  grammarPromises.clear()
}

export function nodeLines(node) {
  const startLine = node.startPosition.row + 1
  const endLine = (node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row)
    ? node.endPosition.row
    : node.endPosition.row + 1
  return { startLine, endLine: Math.max(startLine, endLine) }
}

function truncateSymbol(name) {
  if (!name) return null
  const trimmed = name.trim()
  return trimmed ? trimmed.slice(0, 150) : null
}

function firstChildOfType(node, types) {
  const set = typeof types === 'string' ? null : types
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (set ? set.has(child.type) : child.type === types) return child
  }
  return null
}

function identifierText(node) {
  if (!node) return null
  if (node.type === 'identifier' || node.type === 'type_identifier' ||
      node.type === 'property_identifier' || node.type === 'field_identifier') {
    return node.text
  }
  const child = node.childForFieldName?.('name') ?? firstChildOfType(node, new Set(['identifier', 'type_identifier', 'property_identifier', 'field_identifier']))
  return child ? child.text : null
}

function goReceiverType(methodNode) {
  const receiver = methodNode.childForFieldName?.('receiver')
  if (!receiver) return null
  const stack = [receiver]
  while (stack.length) {
    const cur = stack.pop()
    if (cur.type === 'type_identifier') return cur.text
    for (let i = cur.namedChildCount - 1; i >= 0; i--) stack.push(cur.namedChild(i))
  }
  return null
}

function rustImplOwner(implNode) {
  const typeNode = implNode.childForFieldName?.('type')
  if (!typeNode) return null
  if (typeNode.type === 'type_identifier') return typeNode.text
  if (typeNode.type === 'generic_type') {
    return typeNode.childForFieldName?.('type')?.text ?? firstChildOfType(typeNode, 'type_identifier')?.text ?? null
  }
  if (typeNode.type === 'scoped_type_identifier') {
    return typeNode.childForFieldName?.('name')?.text ?? typeNode.text
  }
  return typeNode.text
}

function definitionName(node, language, owner) {
  if (language === 'go') {
    if (node.type === 'method_declaration') {
      const name = node.childForFieldName?.('name')?.text
      const recv = goReceiverType(node)
      return truncateSymbol(recv && name ? `${recv}.${name}` : name)
    }
    if (node.type === 'type_declaration') {
      const spec = firstChildOfType(node, new Set(['type_spec', 'type_alias']))
      return truncateSymbol(spec?.childForFieldName?.('name')?.text ?? identifierText(spec))
    }
    return truncateSymbol(node.childForFieldName?.('name')?.text)
  }
  if (language === 'rust') {
    if (node.type === 'impl_item') return truncateSymbol(rustImplOwner(node))
    const name = node.childForFieldName?.('name')?.text ?? identifierText(node)
    return truncateSymbol(owner && name ? `${owner}::${name}` : name)
  }
  if (language === 'python') {
    if (node.type === 'decorated_definition') {
      const inner = node.childForFieldName?.('definition') ?? firstChildOfType(node, new Set(['function_definition', 'async_function_definition', 'class_definition']))
      return definitionName(inner, language, owner)
    }
    const name = node.childForFieldName?.('name')?.text
    return truncateSymbol(owner && name ? `${owner}.${name}` : name)
  }
  // javascript / jsx
  if (node.type === 'export_statement') {
    const decl = node.childForFieldName?.('declaration') ?? firstChildOfType(node, new Set([
      'function_declaration', 'generator_function_declaration', 'class_declaration', 'lexical_declaration', 'variable_declaration'
    ]))
    return decl ? definitionName(decl, language, owner) : null
  }
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarator = firstChildOfType(node, 'variable_declarator')
    return truncateSymbol(declarator?.childForFieldName?.('name')?.text)
  }
  const name = node.childForFieldName?.('name')?.text
  return truncateSymbol(owner && name ? `${owner}.${name}` : name)
}

function unwrapContainer(node, language) {
  if (language === 'javascript' || language === 'jsx') {
    if (node.type === 'export_statement') {
      const decl = node.childForFieldName?.('declaration') ?? firstChildOfType(node, 'class_declaration')
      if (decl?.type === 'class_declaration') return decl
    }
    if (node.type === 'class_declaration' || node.type === 'class') return node
  }
  if (language === 'python') {
    if (node.type === 'decorated_definition') {
      const inner = node.childForFieldName?.('definition') ?? firstChildOfType(node, 'class_definition')
      if (inner?.type === 'class_definition') return inner
    }
    if (node.type === 'class_definition') return node
  }
  if (language === 'rust') {
    if (node.type === 'impl_item' || node.type === 'trait_item' || node.type === 'mod_item') return node
  }
  return null
}

function containerMembers(containerNode, language, info, ownerName) {
  const body = containerNode.childForFieldName?.('body')
  if (!body) return []
  const members = []
  let pendingStart = null
  for (let i = 0; i < body.namedChildCount; i++) {
    const child = body.namedChild(i)
    const { startLine, endLine } = nodeLines(child)
    if (info.commentTypes.has(child.type) || info.decoratorTypes.has(child.type)) {
      if (pendingStart === null) pendingStart = startLine
      continue
    }
    if (info.memberTypes.has(child.type)) {
      const symbol = definitionName(child, language, ownerName)
      const effectiveStart = pendingStart !== null && pendingStart <= startLine ? pendingStart : startLine
      members.push({ startLine: effectiveStart, endLine, symbol })
    }
    pendingStart = null
  }
  return members
}

function isDefinitionNode(node, language, info) {
  if (!info.definitionTypes.has(node.type)) return false
  if ((language === 'javascript' || language === 'jsx') &&
      (node.type === 'lexical_declaration' || node.type === 'variable_declaration')) {
    // Include top-level variable/const declarations (including arrow functions and constants)
    return true
  }
  return true
}

export function extractSpans(rootNode, language, info, lineCount) {
  const definitions = []
  let pendingStart = null
  let lastTriviaEnd = -1

  for (let i = 0; i < rootNode.namedChildCount; i++) {
    const child = rootNode.namedChild(i)
    const { startLine, endLine } = nodeLines(child)
    if (info.commentTypes.has(child.type) || info.decoratorTypes.has(child.type)) {
      if (pendingStart === null || startLine > lastTriviaEnd + 1) pendingStart = startLine
      lastTriviaEnd = endLine
      continue
    }
    if (isDefinitionNode(child, language, info)) {
      const effectiveStart = (pendingStart !== null && lastTriviaEnd >= startLine - 1) ? pendingStart : startLine
      const container = unwrapContainer(child, language)
      const symbol = definitionName(child, language, null)
      if (container && symbol) {
        const members = containerMembers(container, language, info, symbol)
        if (members.length) {
          const headerEnd = Math.max(effectiveStart, members[0].startLine - 1)
          definitions.push({ startLine: effectiveStart, endLine: headerEnd, symbol })
          for (const member of members) definitions.push(member)
          // Trailing lines inside container (e.g. closing brace or non-method items) will be covered by gap filler
          pendingStart = null
          lastTriviaEnd = -1
          continue
        }
      }
      definitions.push({ startLine: effectiveStart, endLine, symbol })
    }
    pendingStart = null
    lastTriviaEnd = -1
  }

  // Normalize non-overlapping ordered spans and fill all uncovered lines (imports, scripts, trailing braces)
  definitions.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
  const spans = []
  let cursor = 1
  for (const def of definitions) {
    if (def.startLine > cursor) {
      spans.push({ startLine: cursor, endLine: def.startLine - 1, symbol: null })
    }
    const clampedStart = Math.max(cursor, def.startLine)
    if (clampedStart <= def.endLine) {
      spans.push({ startLine: clampedStart, endLine: def.endLine, symbol: def.symbol })
      cursor = def.endLine + 1
    }
  }
  if (cursor <= lineCount) {
    spans.push({ startLine: cursor, endLine: lineCount, symbol: null })
  }

  // Merge adjacent single-line spans that share the same symbol (e.g. adjacent null-symbol lines or imports)
  const merged = []
  for (const span of spans) {
    const prev = merged.at(-1)
    if (prev && prev.endLine + 1 === span.startLine && prev.symbol === span.symbol &&
        span.endLine - prev.startLine < 48 &&
        (prev.startLine === prev.endLine || span.startLine === span.endLine || prev.symbol === null)) {
      prev.endLine = span.endLine
    } else {
      merged.push({ ...span })
    }
  }
  return merged
}

export async function createTreeSitterSession(options = {}) {
  await initRuntime(options.runtimeInitializer)
  const parser = new Parser()
  const languages = new Map()
  return {
    async getLanguage(grammarFile) {
      if (!languages.has(grammarFile)) {
        languages.set(grammarFile, await loadGrammar(grammarFile, options.grammarLoader))
      }
      return languages.get(grammarFile)
    },
    parser,
    close() {
      parser.delete()
    }
  }
}

export async function parseWithTreeSitter(session, grammarFile, text, timeoutMs = 2000) {
  const language = await session.getLanguage(grammarFile)
  session.parser.setLanguage(language)
  const deadline = performance.now() + timeoutMs
  let tree = null
  try {
    tree = session.parser.parse(text, null, {
      progressCallback: () => performance.now() > deadline
    })
    if (!tree) {
      session.parser.reset()
      return { tree: null, reason: 'parse_timeout_or_null' }
    }
    return { tree, reason: null }
  } catch (error) {
    try { session.parser.reset() } catch {}
    if (tree) try { tree.delete() } catch {}
    return { tree: null, reason: error.message || 'parse_exception' }
  }
}
