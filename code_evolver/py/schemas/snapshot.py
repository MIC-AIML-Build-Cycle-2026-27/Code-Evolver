"""
Dual-Mode Snapshot Hash Models.

Supports Git-pinned (ask, explain-impact) and working-tree (codev) snapshots.
Every snapshot_hash is a sha256 hex digest enabling content-addressable storage.
"""

from pydantic import BaseModel, Field
from typing import Optional, List


class SnapshotHash(BaseModel):
    """
    Represents a computed snapshot hash with its mode and inputs.

    The hash is:
      Git-pinned:  sha256(git_tree_oid + "\\0" + analyzer_version + "\\0" + sorted_config_hashes)
      Working-tree: Sorted Merkle hash of (rel_path, lf_sha256, mode) over filtered files
    """

    hex: str = Field(
        ..., min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$",
        description="sha256 hex digest",
    )
    mode: str = Field(
        ..., pattern=r"^(git_pinned|working_tree)$",
        description="How the hash was computed",
    )
    inputs: List[str] = Field(
        ..., min_length=1,
        description="Human-readable list of inputs included in the hash (for debugging)",
    )

    class Config:
        frozen = True


class GitPinnedSnapshot(BaseModel):
    """
    Snapshot hash for Git-pinned revisions (ask/explain-impact).
    """

    git_tree_oid: str = Field(
        ..., min_length=40, max_length=40, pattern=r"^[a-f0-9]{40}$",
        description="git rev-parse HEAD^{tree}",
    )
    analyzer_version: str = Field(
        ..., min_length=1, max_length=50,
        description="Version string from pyproject.toml or package.json",
    )
    config_hashes: List[str] = Field(
        default_factory=list,
        description="Sorted sha256 hashes of config files (pyproject.toml, tsconfig*.json, package.json, lockfiles)",
    )

    class Config:
        frozen = True


class WorkingTreeEntry(BaseModel):
    """
    A single file entry in the working-tree Merkle hash computation.
    """

    rel_path: str = Field(
        ..., min_length=1, max_length=1200,
        description="Repository-relative path with forward slashes",
    )
    lf_sha256: str = Field(
        ..., min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$",
        description="sha256 of UTF-8 LF-normalized file contents",
    )
    mode: str = Field(
        ..., pattern=r"^(100644|100755)$",
        description="File mode matching git ls-tree output",
    )

    class Config:
        frozen = True


class WorkingTreeSnapshot(BaseModel):
    """
    Snapshot hash for working-tree snapshots (codev interactive).
    Uses the same exclusion rules as src/snapshot.mjs.
    """

    entries: List[WorkingTreeEntry] = Field(
        ..., max_length=3000,
        description="Sorted list of (rel_path, lf_sha256, mode) for every included file",
    )
    analyzer_version: str = Field(
        ..., min_length=1, max_length=50,
        description="Version string",
    )

    class Config:
        frozen = True


class SnapshotValidation(BaseModel):
    """
    Result of snapshot validation — used by the cross-runtime contract test.
    """

    valid: bool = Field(
        ..., description="True if Python and Node.js computed the same snapshot_hash",
    )
    python_hash: Optional[str] = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$",
        description="Hash computed by Python",
    )
    node_hash: Optional[str] = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$",
        description="Hash computed by Node.js",
    )
    mismatch_reason: Optional[str] = Field(
        default=None, max_length=2000,
        description="Human-readable explanation of any hash mismatch",
    )

    class Config:
        frozen = True
