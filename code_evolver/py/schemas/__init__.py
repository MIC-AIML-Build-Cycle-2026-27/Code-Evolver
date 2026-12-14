"""
Schema-First IPC Contracts (Pydantic v2).

Every artifact inherits ArtifactHeader. Compile to JSON Schema via:
    scripts/sync_schemas.py  →  schemas/*.schema.json  →  src/generated/validators.mjs
"""

from code_evolver.py.schemas.artifact_header import ArtifactHeader, Coverage, ArtifactManifest
from code_evolver.py.schemas.capabilities import LanguageCapabilities, CapabilitiesMatrix
from code_evolver.py.schemas.snapshot import (
    SnapshotHash,
    GitPinnedSnapshot,
    WorkingTreeEntry,
    WorkingTreeSnapshot,
    SnapshotValidation,
)
from code_evolver.py.schemas.bridge import (
    BridgePacket,
    BridgeResponse,
    VerifiedResolutionSchema,
    AliasTable,
    CitationGateResult,
)

__all__ = [
    "ArtifactHeader",
    "Coverage",
    "ArtifactManifest",
    "LanguageCapabilities",
    "CapabilitiesMatrix",
    "SnapshotHash",
    "GitPinnedSnapshot",
    "WorkingTreeEntry",
    "WorkingTreeSnapshot",
    "SnapshotValidation",
    "BridgePacket",
    "BridgeResponse",
    "VerifiedResolutionSchema",
    "AliasTable",
    "CitationGateResult",
]
