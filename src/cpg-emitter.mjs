/**
 * Phase 1: Syntactic CPG Emitter (Node.js side).
 *
 * Reads the existing chunk graph (from buildIndex in retrieval.mjs) and
 * existing TypeScript (ts.Program) + web-tree-sitter ASTs, then writes
 * syntactic_cpg.jsonl into the staging directory for Python to consume.
 *
 * This is the bridge between:
 *   src/retrieval.mjs, src/treesitter.mjs, src/resolvers.mjs (existing)
 *   ─→ syntactic_cpg.jsonl
 *   ─→ code_evolver/py/cpg_builder.py (Python, sole writer to graph.sqlite)
 */

import { createHash } from 'node:crypto'
import { writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Canonical CPG node ID: sha256(rel_path + ":" + line_start + ":" + (symbol || "")).
 * Same algorithm as code_evolver/py/cpg_schema.py:canonical_node_id().
 */
export function canonicalNodeId(relPath, lineStart, symbol) {
  const raw = `${relPath}:${lineStart}:${symbol || ''}`
  return createHash('sha256').update(raw).digest('hex')
}

/**
 * Emit syntactic CPG as newline-delimited JSON into the staging directory.
 *
 * @param {object} options
 * @param {string} options.stagingDir — Path to the .staging-<uuid>/ directory
 * @param {Map}    options.chunks    — Map<chunkId, chunk> from buildIndex
 * @param {Map}    options.neighbors — Map<chunkId, Set<chunkId>> from buildIndex
 * @param {object} options.coverage  — Coverage info from buildIndex
 * @param {string} options.snapshotHash — Current snapshot hash
 * @param {Map}    [options.sourceFiles] — Map<relPath, sourceText> for Python files
 * @returns {{ nodeCount: number, edgeCount: number, filePath: string }}
 */
export function emitSyntacticCpg({ stagingDir, chunks, neighbors, coverage, snapshotHash, sourceFiles } = {}) {
  if (!stagingDir) throw new Error('stagingDir is required')
  if (!existsSync(stagingDir)) mkdirSync(stagingDir, { recursive: true })

  const jsonlPath = join(stagingDir, 'syntactic_cpg.jsonl')
  const lines = []
  let nodeCount = 0
  let edgeCount = 0

  // Emit nodes from chunks
  for (const [chunkId, chunk] of chunks) {
    const nodeId = canonicalNodeId(chunk.path, chunk.startLine, chunk.symbol)
    const record = {
      type: 'node',
      cpg_node_id: nodeId,
      rel_path: chunk.path,
      language: classifyLanguage(chunk.path),
      node_type: chunk.symbol ? 'definition' : 'chunk',
      symbol: chunk.symbol || null,
      line_start: chunk.startLine,
      line_end: chunk.endLine,
      byte_start: null,  // Not available from existing chunk data
      byte_end: null,
    }
    lines.push(JSON.stringify(record))
    nodeCount++
  }

  // Emit edges from neighbors (undirected adjacency)
  const seen = new Set()
  for (const [sourceId, targets] of neighbors) {
    const sourceChunk = chunks.get(sourceId)
    if (!sourceChunk) continue
    const sourceNodeId = canonicalNodeId(sourceChunk.path, sourceChunk.startLine, sourceChunk.symbol)

    for (const targetId of targets) {
      const edgeKey = sourceId < targetId ? `${sourceId}:${targetId}` : `${targetId}:${sourceId}`
      if (seen.has(edgeKey)) continue
      seen.add(edgeKey)

      const targetChunk = chunks.get(targetId)
      if (!targetChunk) continue
      const targetNodeId = canonicalNodeId(targetChunk.path, targetChunk.startLine, targetChunk.symbol)

      const record = {
        type: 'edge',
        source_id: sourceNodeId,
        target_id: targetNodeId,
        edge_type: 'AST',  // Default for chunk adjacency
        edge_subtype: null,
        weight: 1.0,
      }
      lines.push(JSON.stringify(record))
      edgeCount++
    }
  }

  // Write source_files.json for Python's LibCST pass
  if (sourceFiles && sourceFiles.size) {
    const sourceFilesObj = {}
    for (const [path, text] of sourceFiles) {
      if (path.endsWith('.py') || path.endsWith('.pyi')) {
        sourceFilesObj[path] = text
      }
    }
    if (Object.keys(sourceFilesObj).length) {
      writeFileSync(join(stagingDir, 'source_files.json'), JSON.stringify(sourceFilesObj, null, 2), 'utf8')
    }
  }

  // Write the JSONL file
  writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf8')

  return { nodeCount, edgeCount, filePath: jsonlPath }
}

/**
 * Classify a file path to a language identifier.
 * Mirrors src/languages.mjs:classifyPath().
 */
function classifyLanguage(path) {
  const ext = path.split('.').pop().toLowerCase()
  const map = {
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript',
    jsx: 'jsx',
    py: 'python', pyi: 'python',
    go: 'go',
    rs: 'rust',
    md: 'markdown', mdx: 'markdown',
  }
  return map[ext] || 'unknown'
}
