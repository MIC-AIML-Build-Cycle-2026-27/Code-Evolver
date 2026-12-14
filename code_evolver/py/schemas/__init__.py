"""
Schema-First IPC Contracts (Pydantic v2).

Every artifact inherits ArtifactHeader. Compile to JSON Schema via:
    scripts/sync_schemas.py  →  schemas/*.schema.json  →  src/generated/validators.mjs
"""

from code_evolver.py.schemas.artifact_header import (
    ArtifactHeader,
    ArtifactManifest,
    Coverage,
)
from code_evolver.py.schemas.bridge import (
    AliasTable,
    BridgePacket,
    BridgeResponse,
    CitationGateResult,
    VerifiedResolutionSchema,
)
from code_evolver.py.schemas.capabilities import (
    CapabilitiesMatrix,
    LanguageCapabilities,
)
from code_evolver.py.schemas.snapshot import (
    GitPinnedSnapshot,
    SnapshotHash,
    SnapshotValidation,
    WorkingTreeEntry,
    WorkingTreeSnapshot,
)

__all__ = [
    "AliasTable",
    "ArtifactHeader",
    "ArtifactManifest",
    "BridgePacket",
    "BridgeResponse",
    "CapabilitiesMatrix",
    "CitationGateResult",
    "Coverage",
    "GitPinnedSnapshot",
    "LanguageCapabilities",
    "SnapshotHash",
    "SnapshotValidation",
    "VerifiedResolutionSchema",
    "WorkingTreeEntry",
    "WorkingTreeSnapshot",
]
