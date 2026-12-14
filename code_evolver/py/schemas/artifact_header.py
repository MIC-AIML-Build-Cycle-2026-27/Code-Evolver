"""
Mandatory header inherited by every artifact in .analysis_artifacts/<snapshot_hash>/.

Guarantees zero drift between Python analyzers and Node.js readers by requiring
a matching snapshot_hash at every read boundary.
"""

from pydantic import BaseModel, Field
from typing import Optional, List
from code_evolver.py.schemas.capabilities import CapabilitiesMatrix


class Coverage(BaseModel):
    """Coverage scope for the analysis artifact."""

    status: str = Field(
        ..., pattern=r"^(complete|partial)$",
        description="complete if all applicable files were analyzed; partial if gaps exist",
    )
    scope: str = Field(
        ..., max_length=1000,
        description="Human-readable scope description",
    )
    gaps: List[str] = Field(
        default_factory=list,
        max_length=50,
        description="Reasons for partial coverage, empty if status == complete",
    )

    class Config:
        frozen = True


class ArtifactHeader(BaseModel):
    """
    Mandatory base fields for every artifact written to .analysis_artifacts/.

    Node.js readers MUST verify snapshot_hash matches CURRENT.json before
    consuming any artifact.
    """

    schema_version: int = Field(
        default=1, ge=1, le=1,
        description="Schema version; incremented on breaking changes",
    )
    snapshot_hash: str = Field(
        ..., min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$",
        description="sha256 hex digest identifying the source snapshot",
    )
    base_snapshot_hash: Optional[str] = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$",
        description="For explain-impact: the base revision snapshot hash",
    )
    analyzer_version: str = Field(
        ..., min_length=1, max_length=50,
        description="Semantic version of the analyzer that produced this artifact",
    )
    coverage: Coverage = Field(
        ..., description="Analysis coverage scope and gaps",
    )
    capabilities: CapabilitiesMatrix = Field(
        default_factory=CapabilitiesMatrix,
        description="Per-language analysis capabilities available in this artifact",
    )

    class Config:
        frozen = True


class ArtifactManifest(BaseModel):
    """
    manifest.json in every .analysis_artifacts/<snapshot_hash>/ directory.

    Lists all artifacts available for this snapshot so readers can discover
    them without scanning the directory.
    """

    header: ArtifactHeader
    files: List[str] = Field(
        ..., min_length=1,
        description="Relative paths of artifacts within this directory (e.g., graph.sqlite, fault_report.json)",
    )

    class Config:
        frozen = True
