"""
Per-language capabilities matrix.

Declares which analysis passes are available for each language.
The Node.js RAG system reads this to dynamically re-normalize ranking weights
when certain signals are absent.
"""

from pydantic import BaseModel, Field
from typing import Optional


class LanguageCapabilities(BaseModel):
    """Analysis capabilities available for a single language."""

    cpg: bool = Field(
        default=False,
        description="Code Property Graph (AST + typed edges) available",
    )
    cfg: bool = Field(
        default=False,
        description="Control Flow Graph (TrueBranch, FalseBranch, LoopBack, etc.)",
    )
    ssa: bool = Field(
        default=False,
        description="Static Single Assignment form with phi-nodes",
    )
    sbfl: bool = Field(
        default=False,
        description="Spectrum-Based Fault Localization (Ochiai/Tarantula) scores",
    )
    z3: bool = Field(
        default=False,
        description="Z3 SMT proofs/invariants on pure-function slices",
    )
    synthesis: bool = Field(
        default=False,
        description="E-graph candidate synthesis and SandboxRunner verification",
    )

    class Config:
        frozen = True


class CapabilitiesMatrix(BaseModel):
    """Mapping from language identifier to its analysis capabilities."""

    python: LanguageCapabilities = Field(default_factory=LanguageCapabilities)
    javascript: LanguageCapabilities = Field(default_factory=LanguageCapabilities)
    jsx: LanguageCapabilities = Field(default_factory=LanguageCapabilities)
    typescript: LanguageCapabilities = Field(default_factory=LanguageCapabilities)
    go: LanguageCapabilities = Field(default_factory=LanguageCapabilities)
    rust: LanguageCapabilities = Field(default_factory=LanguageCapabilities)
    markdown: LanguageCapabilities = Field(default_factory=LanguageCapabilities)
    config: LanguageCapabilities = Field(default_factory=LanguageCapabilities)

    class Config:
        frozen = True

    def get(self, language: str) -> LanguageCapabilities:
        """Safely retrieve capabilities for any language identifier."""
        return getattr(self, language, LanguageCapabilities())
