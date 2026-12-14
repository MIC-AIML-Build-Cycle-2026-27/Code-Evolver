"""
Phase 1: Graph SQLite Schema & CPG Node/Edge Types.

Defines the canonical schema for graph.sqlite (WAL mode, single writer).
Indexed by (cpg_node_id, rel_path, line_start, line_end, edge_type).

Edge types:
  AST              — parent → child (syntactic tree)
  CONTROL_FLOW     — CFG edges: TrueBranch, FalseBranch, LoopBack, Fallthrough, ExceptionEdge
  CONTROL_DEPENDENCE — reversed CFG dominance frontiers
  DATA_FLOW_DEF    — variable definition site
  DATA_FLOW_USE    — variable use site
  DATA_FLOW_PHI    — SSA phi-node
  CALLS            — call site → callee declaration
  DECLARATION      — name → defining node
  IMPORT           — file → imported file
  CONTAINS         — file → top-level node
"""

from typing import Optional

# ── Edge type constants ──────────────────────────────────────────────────────

EDGE_AST = "AST"
EDGE_CONTROL_FLOW = "CONTROL_FLOW"
EDGE_CONTROL_DEPENDENCE = "CONTROL_DEPENDENCE"
EDGE_DATA_FLOW_DEF = "DATA_FLOW_DEF"
EDGE_DATA_FLOW_USE = "DATA_FLOW_USE"
EDGE_DATA_FLOW_PHI = "DATA_FLOW_PHI"
EDGE_CALLS = "CALLS"
EDGE_DECLARATION = "DECLARATION"
EDGE_IMPORT = "IMPORT"
EDGE_CONTAINS = "CONTAINS"

ALL_EDGE_TYPES = [
    EDGE_AST,
    EDGE_CONTROL_FLOW,
    EDGE_CONTROL_DEPENDENCE,
    EDGE_DATA_FLOW_DEF,
    EDGE_DATA_FLOW_USE,
    EDGE_DATA_FLOW_PHI,
    EDGE_CALLS,
    EDGE_DECLARATION,
    EDGE_IMPORT,
    EDGE_CONTAINS,
]

# ── CFG edge subtypes ───────────────────────────────────────────────────────

CFG_TRUE_BRANCH = "TrueBranch"
CFG_FALSE_BRANCH = "FalseBranch"
CFG_LOOP_BACK = "LoopBack"
CFG_FALLTHROUGH = "Fallthrough"
CFG_EXCEPTION_EDGE = "ExceptionEdge"

CFG_SUBTYPES = [
    CFG_TRUE_BRANCH,
    CFG_FALSE_BRANCH,
    CFG_LOOP_BACK,
    CFG_FALLTHROUGH,
    CFG_EXCEPTION_EDGE,
]

# ── SQL DDL ──────────────────────────────────────────────────────────────────

GRAPH_SQL_DDL = """
-- Core node table: every AST/CFG/SSA node in the code property graph
CREATE TABLE IF NOT EXISTS cpg_nodes (
    cpg_node_id TEXT PRIMARY KEY,           -- canonical ID (sha256 of path+line+symbol)
    rel_path TEXT NOT NULL,                  -- repository-relative path
    language TEXT NOT NULL,                  -- language identifier
    node_type TEXT NOT NULL,                 -- AST node type (e.g., "function_declaration")
    symbol TEXT,                             -- extracted symbol name (nullable for anonymous nodes)
    line_start INTEGER NOT NULL,             -- 1-based inclusive
    line_end INTEGER NOT NULL,               -- 1-based inclusive
    byte_start INTEGER,                      -- LF-normalized byte offset (nullable for synthetic nodes)
    byte_end INTEGER,                        -- LF-normalized byte offset
    ssa_var TEXT,                            -- SSA variable name (var_v0, var_v1, ...), nullable
    is_pure INTEGER DEFAULT 0,               -- 1 if the function/slice has no side effects
    raises INTEGER DEFAULT 0,                -- 1 if this node can raise an exception
    io_effect INTEGER DEFAULT 0,             -- 1 if this node performs I/O
    metadata TEXT                            -- JSON blob for extensible attributes
);

-- Edge table: typed, directed edges between CPG nodes
CREATE TABLE IF NOT EXISTS cpg_edges (
    source_id TEXT NOT NULL,                 -- source cpg_node_id
    target_id TEXT NOT NULL,                 -- target cpg_node_id
    edge_type TEXT NOT NULL,                 -- one of ALL_EDGE_TYPES
    edge_subtype TEXT,                       -- CFG subtype (TrueBranch, LoopBack, etc.)
    weight REAL DEFAULT 1.0,                 -- edge weight for graph algorithms
    metadata TEXT                            -- JSON blob for extensible attributes
);

-- Indexes for fast slice queries
CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
    ON cpg_edges(source_id, target_id, edge_type, COALESCE(edge_subtype, ''));
CREATE INDEX IF NOT EXISTS idx_nodes_path ON cpg_nodes(rel_path, line_start);
CREATE INDEX IF NOT EXISTS idx_nodes_ssa ON cpg_nodes(ssa_var) WHERE ssa_var IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_edges_source ON cpg_edges(source_id, edge_type);
CREATE INDEX IF NOT EXISTS idx_edges_target ON cpg_edges(target_id, edge_type);

-- Snapshot metadata
CREATE TABLE IF NOT EXISTS cpg_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def canonical_node_id(rel_path: str, line_start: int, symbol: Optional[str]) -> str:
    """Generate a deterministic canonical CPG node ID.

    Uses sha256 of (rel_path + line_start + (symbol or '')) so the same
    source location always produces the same cpg_node_id across runs.
    """
    import hashlib

    raw = f"{rel_path}:{line_start}:{symbol or ''}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def ssa_var_id(var_name: str, version: int) -> str:
    """Generate an SSA variable ID: var_v{version}."""
    return f"{var_name}_v{version}"
