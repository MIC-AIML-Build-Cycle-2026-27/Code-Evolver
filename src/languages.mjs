import { extname } from 'node:path/posix'

/**
 * Unified language registry mapping file extensions and manifest names to
 * their kind, language identifier, bundled WASM grammar, and AST/resolver metadata.
 */
export const LANGUAGE_REGISTRY = Object.freeze({
  typescript: {
    kind: 'code',
    language: 'typescript',
    extensions: ['.ts', '.tsx', '.mts', '.cts'],
    grammar: null,
    resolver: 'typescript'
  },
  javascript: {
    kind: 'code',
    language: 'javascript',
    extensions: ['.js', '.mjs', '.cjs'],
    grammar: 'tree-sitter-javascript.wasm',
    resolver: 'javascript',
    definitionTypes: new Set([
      'function_declaration', 'generator_function_declaration', 'class_declaration',
      'method_definition', 'export_statement', 'lexical_declaration', 'variable_declaration'
    ]),
    containerTypes: new Set(['class_declaration', 'class']),
    memberTypes: new Set(['method_definition']),
    decoratorTypes: new Set(['decorator']),
    commentTypes: new Set(['comment'])
  },
  jsx: {
    kind: 'code',
    language: 'jsx',
    extensions: ['.jsx'],
    grammar: 'tree-sitter-javascript.wasm',
    resolver: 'javascript',
    definitionTypes: new Set([
      'function_declaration', 'generator_function_declaration', 'class_declaration',
      'method_definition', 'export_statement', 'lexical_declaration', 'variable_declaration'
    ]),
    containerTypes: new Set(['class_declaration', 'class']),
    memberTypes: new Set(['method_definition']),
    decoratorTypes: new Set(['decorator']),
    commentTypes: new Set(['comment'])
  },
  python: {
    kind: 'code',
    language: 'python',
    extensions: ['.py', '.pyi'],
    grammar: 'tree-sitter-python.wasm',
    resolver: 'python',
    definitionTypes: new Set([
      'function_definition', 'async_function_definition', 'class_definition', 'decorated_definition'
    ]),
    containerTypes: new Set(['class_definition']),
    memberTypes: new Set(['function_definition', 'async_function_definition', 'decorated_definition']),
    decoratorTypes: new Set(['decorator']),
    commentTypes: new Set(['comment'])
  },
  go: {
    kind: 'code',
    language: 'go',
    extensions: ['.go'],
    grammar: 'tree-sitter-go.wasm',
    resolver: 'go',
    definitionTypes: new Set([
      'function_declaration', 'method_declaration', 'type_declaration'
    ]),
    containerTypes: new Set(['type_declaration']),
    memberTypes: new Set(['method_declaration']),
    decoratorTypes: new Set([]),
    commentTypes: new Set(['comment'])
  },
  rust: {
    kind: 'code',
    language: 'rust',
    extensions: ['.rs'],
    grammar: 'tree-sitter-rust.wasm',
    resolver: 'rust',
    definitionTypes: new Set([
      'function_item', 'struct_item', 'enum_item', 'trait_item',
      'impl_item', 'mod_item', 'type_item', 'macro_definition'
    ]),
    containerTypes: new Set(['impl_item', 'trait_item', 'mod_item']),
    memberTypes: new Set(['function_item', 'function_signature_item']),
    decoratorTypes: new Set(['attribute_item', 'inner_attribute_item']),
    commentTypes: new Set(['line_comment', 'block_comment'])
  }
})

const EXTENSION_MAP = new Map()
for (const entry of Object.values(LANGUAGE_REGISTRY)) {
  for (const ext of entry.extensions) EXTENSION_MAP.set(ext, entry)
}

const DOC_EXTENSIONS = new Set(['.md', '.mdx'])
const CONFIG_NAMES = new Set(['package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml'])

export function classifyPath(path) {
  const ext = extname(path).toLowerCase()
  const code = EXTENSION_MAP.get(ext)
  if (code) return code
  if (DOC_EXTENSIONS.has(ext)) return { kind: 'doc', language: 'markdown', grammar: null, resolver: null }
  const name = path.split('/').at(-1)
  if (CONFIG_NAMES.has(name) || (name.startsWith('tsconfig') && ext === '.json')) {
    return { kind: 'config', language: 'config', grammar: null, resolver: null }
  }
  return null
}

export function isTypeScriptPath(path) {
  return classifyPath(path)?.language === 'typescript'
}
