import { dirname, normalize } from 'node:path/posix'
import { nodeLines } from './treesitter.mjs'

function stripQuotes(text) {
  if (!text || text.length < 2) return null
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '`' && last === '`')) {
    return text.slice(1, -1)
  }
  return null
}

function splitWhitespace(line) {
  const parts = []
  let current = ''
  for (const ch of line) {
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      if (current) { parts.push(current); current = '' }
    } else {
      current += ch
    }
  }
  if (current) parts.push(current)
  return parts
}

export function parseGoModModule(snapshot) {
  const text = snapshot.files.get('go.mod')
  if (!text) return null
  for (const line of text.split('\n')) {
    const parts = splitWhitespace(line.trim())
    if (parts[0] === 'module' && parts[1]) return parts[1]
  }
  return null
}

function resolveRelativeJs(fromPath, specifier, files) {
  if (!specifier || (!specifier.startsWith('./') && !specifier.startsWith('../'))) return null
  const base = normalize(dirname(fromPath) + '/' + specifier)
  const candidates = [
    base,
    base + '.js', base + '.jsx', base + '.mjs', base + '.cjs',
    base + '/index.js', base + '/index.jsx', base + '/index.mjs', base + '/index.cjs'
  ]
  for (const candidate of candidates) {
    if (files.has(candidate)) return candidate
  }
  return null
}

function resolvePythonModule(fromPath, level, moduleParts, files) {
  let baseDir = dirname(fromPath)
  if (level > 0) {
    for (let i = 1; i < level; i++) {
      baseDir = dirname(baseDir)
    }
  } else {
    baseDir = '.'
  }
  const joined = moduleParts.length
    ? (baseDir === '.' ? moduleParts.join('/') : normalize(baseDir + '/' + moduleParts.join('/')))
    : baseDir
  if (joined === '.' || !joined) return null
  const candidates = [
    joined + '.py',
    joined + '.pyi',
    joined + '/__init__.py',
    joined + '/__init__.pyi'
  ]
  for (const candidate of candidates) {
    if (files.has(candidate)) return candidate
  }
  return null
}

function resolveRustMod(fromPath, modName, files) {
  const dir = dirname(fromPath)
  const prefix = dir === '.' ? '' : dir + '/'
  const direct = prefix + modName + '.rs'
  if (files.has(direct)) return direct
  const nested = prefix + modName + '/mod.rs'
  if (files.has(nested)) return nested
  return null
}

function resolveRustPath(fromPath, segments, files) {
  if (!segments.length) return null
  let dir
  let index = 0
  if (segments[0] === 'crate') {
    dir = 'src'
    if (!files.has('src/lib.rs') && !files.has('src/main.rs')) dir = '.'
    index = 1
  } else if (segments[0] === 'self') {
    dir = dirname(fromPath)
    index = 1
  } else if (segments[0] === 'super') {
    dir = dirname(fromPath)
    while (index < segments.length && segments[index] === 'super') {
      dir = dirname(dir)
      index++
    }
  } else {
    return null
  }
  const rest = segments.slice(index)
  if (!rest.length) return null
  // Try full path as module, then prefix without trailing symbol name
  for (const cut of [rest.length, rest.length - 1]) {
    if (cut <= 0) continue
    const sub = rest.slice(0, cut).join('/')
    const base = dir === '.' ? sub : normalize(dir + '/' + sub)
    for (const candidate of [base + '.rs', base + '/mod.rs']) {
      if (files.has(candidate)) {
        return { targetPath: candidate, symbol: cut < rest.length ? rest[rest.length - 1] : null }
      }
    }
  }
  return null
}

function collectLocalBindings(node) {
  const locals = new Set()
  const stack = [node]
  while (stack.length) {
    const cur = stack.pop()
    if (cur.type === 'parameter' || cur.type === 'formal_parameters' || cur.type === 'parameters') {
      for (let i = 0; i < cur.namedChildCount; i++) {
        const p = cur.namedChild(i)
        if (p.type === 'identifier') locals.add(p.text)
        else {
          const name = p.childForFieldName?.('name') ?? p.childForFieldName?.('pattern')
          if (name?.type === 'identifier') locals.add(name.text)
        }
      }
    } else if (cur.type === 'variable_declarator' || cur.type === 'assignment' || cur.type === 'short_var_declaration' || cur.type === 'let_declaration') {
      const left = cur.childForFieldName?.('name') ?? cur.childForFieldName?.('left') ?? cur.childForFieldName?.('pattern')
      if (left?.type === 'identifier') locals.add(left.text)
    } else if (cur.type === 'parameter_declaration') {
      for (let i = 0; i < cur.namedChildCount; i++) {
        const p = cur.namedChild(i)
        if (p.type === 'identifier') locals.add(p.text)
      }
    }
    for (let i = cur.namedChildCount - 1; i >= 0; i--) stack.push(cur.namedChild(i))
  }
  return locals
}

function extractJsRefs(path, rootNode, files) {
  const imports = [] // { line, localName, targetPath, exportedName, isNamespace }
  const qualCalls = [] // { line, qualifier, member, locals }
  const calls = [] // { line, name, locals }
  const stack = [{ node: rootNode, locals: new Set() }]
  while (stack.length) {
    const { node, locals } = stack.pop()
    let nextLocals = locals
    if (node.type === 'function_declaration' || node.type === 'function_expression' ||
        node.type === 'arrow_function' || node.type === 'method_definition') {
      nextLocals = new Set([...locals, ...collectLocalBindings(node)])
    }
    if (node.type === 'import_statement') {
      const source = stripQuotes(node.childForFieldName?.('source')?.text)
      const targetPath = resolveRelativeJs(path, source, files)
      if (targetPath) {
        const line = nodeLines(node).startLine
        const clause = node.namedChildren?.find(c => c.type === 'import_clause')
        if (!clause) {
          imports.push({ line, localName: null, targetPath, exportedName: null, isNamespace: true })
        } else {
          const s = [clause]
          while (s.length) {
            const cur = s.pop()
            if (cur.type === 'identifier' && cur.parent?.type === 'import_clause') {
              imports.push({ line, localName: cur.text, targetPath, exportedName: 'default', isNamespace: false })
            } else if (cur.type === 'namespace_import') {
              const id = cur.namedChildren?.find(c => c.type === 'identifier')
              if (id) imports.push({ line, localName: id.text, targetPath, exportedName: null, isNamespace: true })
            } else if (cur.type === 'import_specifier') {
              const name = cur.childForFieldName?.('name')?.text
              const alias = cur.childForFieldName?.('alias')?.text ?? name
              if (name) imports.push({ line, localName: alias, targetPath, exportedName: name, isNamespace: false })
            }
            for (let i = cur.namedChildCount - 1; i >= 0; i--) s.push(cur.namedChild(i))
          }
        }
      }
    } else if (node.type === 'call_expression') {
      const fn = node.childForFieldName?.('function')
      const line = nodeLines(node).startLine
      if (fn?.type === 'identifier') {
        if (fn.text === 'require') {
          const args = node.childForFieldName?.('arguments')
          const firstArg = args?.namedChildCount ? args.namedChild(0) : null
          const spec = stripQuotes(firstArg?.text)
          const targetPath = resolveRelativeJs(path, spec, files)
          if (targetPath) {
            let localName = null
            if (node.parent?.type === 'variable_declarator') {
              const id = node.parent.childForFieldName?.('name')
              if (id?.type === 'identifier') localName = id.text
            }
            imports.push({ line, localName, targetPath, exportedName: null, isNamespace: true })
          }
        } else {
          calls.push({ line, name: fn.text, locals: nextLocals })
        }
      } else if (fn?.type === 'member_expression') {
        const obj = fn.childForFieldName?.('object')
        const prop = fn.childForFieldName?.('property')
        if (obj?.type === 'identifier' && prop) {
          qualCalls.push({ line, qualifier: obj.text, member: prop.text, locals: nextLocals })
        }
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      stack.push({ node: node.namedChild(i), locals: nextLocals })
    }
  }
  return { imports, qualCalls, calls }
}

function extractPythonRefs(path, rootNode, files) {
  const imports = []
  const qualCalls = []
  const calls = []
  const stack = [{ node: rootNode, locals: new Set() }]
  while (stack.length) {
    const { node, locals } = stack.pop()
    let nextLocals = locals
    if (node.type === 'function_definition' || node.type === 'async_function_definition') {
      nextLocals = new Set([...locals, ...collectLocalBindings(node)])
    }
    if (node.type === 'import_statement') {
      const line = nodeLines(node).startLine
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i)
        if (child.type === 'dotted_name') {
          const parts = child.text.split('.')
          const targetPath = resolvePythonModule(path, 0, parts, files)
          if (targetPath) imports.push({ line, localName: parts.at(-1), targetPath, exportedName: null, isNamespace: true })
        } else if (child.type === 'aliased_import') {
          const nameNode = child.childForFieldName?.('name')
          const aliasNode = child.childForFieldName?.('alias')
          if (nameNode) {
            const parts = nameNode.text.split('.')
            const targetPath = resolvePythonModule(path, 0, parts, files)
            if (targetPath) imports.push({ line, localName: aliasNode?.text ?? parts.at(-1), targetPath, exportedName: null, isNamespace: true })
          }
        }
      }
    } else if (node.type === 'import_from_statement') {
      const line = nodeLines(node).startLine
      const modNode = node.childForFieldName?.('module_name')
      let level = 0
      let modParts = []
      if (modNode) {
        let text = modNode.text
        while (text.startsWith('.')) { level++; text = text.slice(1) }
        if (text) modParts = text.split('.')
      }
      const baseTarget = resolvePythonModule(path, level, modParts, files)
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i)
        if (child === modNode) continue
        if (child.type === 'dotted_name' || child.type === 'aliased_import') {
          const rawName = child.type === 'aliased_import' ? child.childForFieldName?.('name')?.text : child.text
          const alias = child.type === 'aliased_import' ? child.childForFieldName?.('alias')?.text : rawName
          if (!rawName) continue
          const subTarget = baseTarget ?? resolvePythonModule(path, level, [...modParts, ...rawName.split('.')], files)
          if (subTarget) {
            imports.push({ line, localName: alias, targetPath: subTarget, exportedName: baseTarget ? rawName : null, isNamespace: !baseTarget })
          }
        }
      }
    } else if (node.type === 'call') {
      const fn = node.childForFieldName?.('function')
      const line = nodeLines(node).startLine
      if (fn?.type === 'identifier') {
        calls.push({ line, name: fn.text, locals: nextLocals })
      } else if (fn?.type === 'attribute') {
        const obj = fn.childForFieldName?.('object')
        const attr = fn.childForFieldName?.('attribute')
        if (obj?.type === 'identifier' && attr) {
          qualCalls.push({ line, qualifier: obj.text, member: attr.text, locals: nextLocals })
        }
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      stack.push({ node: node.namedChild(i), locals: nextLocals })
    }
  }
  return { imports, qualCalls, calls }
}

function extractGoRefs(path, rootNode, files, goModule) {
  const imports = [] // { line, localName, targetDir }
  const qualCalls = []
  const calls = []
  const stack = [{ node: rootNode, locals: new Set() }]
  while (stack.length) {
    const { node, locals } = stack.pop()
    let nextLocals = locals
    if (node.type === 'function_declaration' || node.type === 'method_declaration' || node.type === 'func_literal') {
      nextLocals = new Set([...locals, ...collectLocalBindings(node)])
    }
    if (node.type === 'import_spec') {
      const importPath = stripQuotes(node.childForFieldName?.('path')?.text)
      if (importPath && goModule && (importPath === goModule || importPath.startsWith(goModule + '/'))) {
        const rel = importPath === goModule ? '.' : importPath.slice(goModule.length + 1)
        const hasGoInDir = Array.from(files.keys()).some(f => f.endsWith('.go') && dirname(f) === rel)
        if (hasGoInDir) {
          const alias = node.childForFieldName?.('name')?.text
          const localName = (alias && alias !== '.' && alias !== '_') ? alias : importPath.split('/').at(-1)
          imports.push({ line: nodeLines(node).startLine, localName, targetDir: rel })
        }
      }
    } else if (node.type === 'call_expression') {
      const fn = node.childForFieldName?.('function')
      const line = nodeLines(node).startLine
      if (fn?.type === 'identifier') {
        calls.push({ line, name: fn.text, locals: nextLocals })
      } else if (fn?.type === 'selector_expression') {
        const op = fn.childForFieldName?.('operand')
        const field = fn.childForFieldName?.('field')
        if (op?.type === 'identifier' && field) {
          qualCalls.push({ line, qualifier: op.text, member: field.text, locals: nextLocals })
        }
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      stack.push({ node: node.namedChild(i), locals: nextLocals })
    }
  }
  return { imports, qualCalls, calls }
}

function extractRustRefs(path, rootNode, files) {
  const imports = []
  const qualCalls = []
  const calls = []
  const stack = [{ node: rootNode, locals: new Set() }]
  while (stack.length) {
    const { node, locals } = stack.pop()
    let nextLocals = locals
    if (node.type === 'function_item' || node.type === 'closure_expression') {
      nextLocals = new Set([...locals, ...collectLocalBindings(node)])
    }
    if (node.type === 'mod_item' && !node.childForFieldName?.('body')) {
      const modName = node.childForFieldName?.('name')?.text
      const targetPath = modName ? resolveRustMod(path, modName, files) : null
      if (targetPath) {
        imports.push({ line: nodeLines(node).startLine, localName: modName, targetPath, exportedName: null, isNamespace: true })
      }
    } else if (node.type === 'use_declaration') {
      const line = nodeLines(node).startLine
      const arg = node.childForFieldName?.('argument')
      if (arg) {
        const text = arg.text.replaceAll(' ', '')
        const segments = text.split('::').filter(Boolean)
        const resolved = resolveRustPath(path, segments, files)
        if (resolved) {
          imports.push({
            line, localName: segments.at(-1), targetPath: resolved.targetPath,
            exportedName: resolved.symbol, isNamespace: !resolved.symbol
          })
        }
      }
    } else if (node.type === 'call_expression') {
      const fn = node.childForFieldName?.('function')
      const line = nodeLines(node).startLine
      if (fn?.type === 'identifier') {
        calls.push({ line, name: fn.text, locals: nextLocals })
      } else if (fn?.type === 'scoped_identifier') {
        const qual = fn.childForFieldName?.('path')?.text
        const name = fn.childForFieldName?.('name')?.text
        if (qual && name) qualCalls.push({ line, qualifier: qual, member: name, locals: nextLocals })
      } else if (fn?.type === 'field_expression') {
        const val = fn.childForFieldName?.('value')
        const field = fn.childForFieldName?.('field')
        if (val?.type === 'identifier' && field) qualCalls.push({ line, qualifier: val.text, member: field.text, locals: nextLocals })
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      stack.push({ node: node.namedChild(i), locals: nextLocals })
    }
  }
  return { imports, qualCalls, calls }
}

export function extractTreeSitterRefs(path, language, rootNode, files, goModule) {
  if (language === 'javascript' || language === 'jsx') return extractJsRefs(path, rootNode, files)
  if (language === 'python') return extractPythonRefs(path, rootNode, files)
  if (language === 'go') return extractGoRefs(path, rootNode, files, goModule)
  if (language === 'rust') return extractRustRefs(path, rootNode, files)
  return null
}

function langGroup(language) {
  return language === 'jsx' ? 'javascript' : language
}

export function buildNonTsEdges({ parsedRefs, fileChunks, chunks, neighbors, coverage, maxEdges }) {
  // Build per-language symbol index: group -> symbolName -> chunk[]
  const byLangSymbol = new Map()
  const byFile = new Map()
  for (const [path, list] of fileChunks) {
    byFile.set(path, list)
  }
  // Collect definitions per language group
  for (const [path, { language }] of parsedRefs) {
    const group = langGroup(language)
    if (!byLangSymbol.has(group)) byLangSymbol.set(group, new Map())
    const symMap = byLangSymbol.get(group)
    for (const chunk of fileChunks.get(path) ?? []) {
      if (!chunk.symbol) continue
      if (!symMap.has(chunk.symbol)) symMap.set(chunk.symbol, [])
      symMap.get(chunk.symbol).push(chunk)
    }
  }

  let edges = 0
  for (const set of neighbors.values()) edges += set.size
  edges = Math.floor(edges / 2)

  function addEdge(src, dst) {
    if (!src || !dst || src.id === dst.id) return
    if (coverage.edgeLimitReached) return
    if (!neighbors.has(src.id)) neighbors.set(src.id, new Set())
    if (!neighbors.has(dst.id)) neighbors.set(dst.id, new Set())
    if (neighbors.get(src.id).has(dst.id)) return
    if (++edges > maxEdges) {
      coverage.edgeLimitReached = true
      return
    }
    neighbors.get(src.id).add(dst.id)
    neighbors.get(dst.id).add(src.id)
  }

  const chunkAt = (path, line) => fileChunks.get(path)?.find(c => c.startLine <= line && c.endLine >= line)
  const findInFile = (targetPath, symbolName, fallbackFirst = true) => {
    const list = fileChunks.get(targetPath) ?? []
    if (symbolName) {
      const exact = list.find(c => c.symbol === symbolName)
      if (exact) return exact
      const qualified = list.find(c => c.symbol?.endsWith('.' + symbolName) || c.symbol?.endsWith('::' + symbolName))
      if (qualified) return qualified
    }
    return fallbackFirst ? (list[0] ?? null) : null
  }

  const sortedFiles = Array.from(parsedRefs.keys()).sort()
  for (const path of sortedFiles) {
    if (coverage.edgeLimitReached) break
    const { language, refs } = parsedRefs.get(path)
    if (!refs) continue
    const group = langGroup(language)
    const symMap = byLangSymbol.get(group)
    const importedBindings = new Map() // localName -> { targetPath, targetDir, exportedName, isNamespace }

    for (const imp of refs.imports) {
      const src = chunkAt(path, imp.line)
      if (imp.localName) importedBindings.set(imp.localName, imp)
      if (imp.targetPath) {
        const dst = findInFile(imp.targetPath, imp.exportedName)
        addEdge(src, dst)
      } else if (imp.targetDir) {
        const dirFiles = sortedFiles.filter(f => f.endsWith('.go') && dirname(f) === imp.targetDir)
        if (dirFiles.length) addEdge(src, fileChunks.get(dirFiles[0])?.[0])
      }
    }

    for (const q of refs.qualCalls) {
      const src = chunkAt(path, q.line)
      if (q.locals.has(q.qualifier)) continue
      const binding = importedBindings.get(q.qualifier)
      if (binding?.targetPath) {
        const dst = findInFile(binding.targetPath, q.member, false)
        addEdge(src, dst)
        continue
      }
      if (binding?.targetDir) {
        const dirFiles = sortedFiles.filter(f => f.endsWith('.go') && dirname(f) === binding.targetDir)
        for (const f of dirFiles) {
          const dst = (fileChunks.get(f) ?? []).find(c => c.symbol === q.member)
          if (dst) { addEdge(src, dst); break }
        }
        continue
      }
      // Rust Type::method where qualifier is a known Type in Rust
      if (group === 'rust') {
        const qualSym = `${q.qualifier}::${q.member}`
        const matches = symMap?.get(qualSym)
        if (matches?.length === 1) addEdge(src, matches[0])
      }
    }

    for (const call of refs.calls) {
      const src = chunkAt(path, call.line)
      if (call.locals.has(call.name)) continue
      const binding = importedBindings.get(call.name)
      if (binding?.targetPath) {
        const dst = findInFile(binding.targetPath, binding.exportedName ?? call.name)
        addEdge(src, dst)
        continue
      }
      // Go same-package function reference (same directory)
      if (group === 'go') {
        const dir = dirname(path)
        const samePkg = sortedFiles.filter(f => f !== path && f.endsWith('.go') && dirname(f) === dir)
        const pkgMatches = []
        for (const f of samePkg) {
          for (const c of fileChunks.get(f) ?? []) {
            if (c.symbol === call.name) pkgMatches.push(c)
          }
        }
        if (pkgMatches.length === 1) {
          addEdge(src, pkgMatches[0])
          continue
        }
      }
      // Unqualified call: link ONLY if exactly one definition of that name exists in this language
      const uniqueMatches = symMap?.get(call.name)
      if (uniqueMatches?.length === 1) {
        addEdge(src, uniqueMatches[0])
      }
    }
  }
}
