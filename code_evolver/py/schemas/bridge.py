"""
LLM Bridge Schema — Phase 4 Deterministic Bridge.

These models define the contractual boundary between the deterministic pipeline
and any external LLM caller (e.g., src/generation.mjs). The pipeline NEVER calls
an LLM; it only builds packets and verifies responses.
"""

from pydantic import BaseModel, Field
from typing import Optional, List, Dict, Any


class AliasTable(BaseModel):
    """
    Maps short deterministic aliases to canonical IDs.

    Aliases are assigned by buildBridgePacket() and consumed by
    verifyBridgeResponse(). Never expose raw hashes or paths in the prompt.
    """

    chunk_aliases: Dict[str, str] = Field(
        ...,
        description="Map from alias (c1, c2, ...) to canonical chunk hash",
    )
    ssa_var_aliases: Dict[str, str] = Field(
        default_factory=dict,
        description="Map from alias (v1, v2, ...) to SSA variable ID",
    )
    z3_proof_aliases: Dict[str, str] = Field(
        default_factory=dict,
        description="Map from alias (p1, p2, ...) to Z3 proof SHA-256",
    )
    candidate_aliases: Dict[str, str] = Field(
        default_factory=dict,
        description="Map from alias (patch1, ...) to candidate patch ID",
    )

    class Config:
        frozen = True


class BridgePacket(BaseModel):
    """
    The complete packet sent from the pipeline to the LLM bridge.

    Contains evidence chunks, SSA dataflow chains, Z3 proof certificates,
    and verified candidate patches — all aliased to short identifiers.
    """

    snapshot_hash: str = Field(
        ..., min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$",
    )
    alias_table: AliasTable
    system_prompt: str = Field(
        ...,
        description="Safety contract: untrusted data warning + output schema instructions",
    )
    evidence_chunks: List[Dict[str, Any]] = Field(
        ...,
        description="Aliased evidence chunks with source path, lines, and annotations",
    )
    ssa_dataflow_chains: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="Aliased SSA variable definitions and use chains",
    )
    z3_proof_certificates: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="Aliased Z3 proof certificates with status and assumptions",
    )
    verified_candidate_patches: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="Aliased candidate patches that passed SandboxRunner + Z3",
    )
    omitted_chunk_count: int = Field(
        default=0, ge=0,
        description="Number of lowest-ranked chunks omitted to fit budget",
    )
    output_json_schema: Dict[str, Any] = Field(
        ...,
        description="JSON Schema that the LLM response must conform to (VerifiedResolutionSchema)",
    )

    class Config:
        frozen = True


class BridgeResponse(BaseModel):
    """
    The LLM's response, parsed and validated by verifyBridgeResponse().

    The pipeline never makes the HTTP call — it validates the response
    after the caller (e.g., generation.mjs) receives it.
    """

    status: str = Field(
        ..., pattern=r"^(certified|repair_needed|rejected)$",
        description="certified: all citations verified; repair_needed: minor alias fix; rejected: uncorrectable",
    )
    resolved_payload: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Validated LLM output matching VerifiedResolutionSchema, present only if status == certified",
    )
    errors: List[str] = Field(
        default_factory=list,
        description="Specific citation gate failures",
    )
    repair_prompt_hint: Optional[str] = Field(
        default=None, max_length=2000,
        description="Hint for a targeted repair retry (at most 1 round, 512 tokens)",
    )

    class Config:
        frozen = True


class VerifiedResolutionSchema(BaseModel):
    """
    The output schema the LLM must conform to.

    Enforced by the bridge's output_json_schema and verified by verifyBridgeResponse().
    """

    status: str = Field(
        ..., pattern=r"^(resolved|insufficient_evidence|no_fault_found)$",
        description="resolved: root cause identified; insufficient_evidence: no clear fault; no_fault_found: not a bug",
    )
    causal_dataflow_steps: List[Dict[str, Any]] = Field(
        ...,
        description="Ordered steps tracing the root cause through aliased SSA variables and chunks",
    )
    z3_citations: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="Referenced Z3 proofs with alias and status",
    )
    selected_candidate_id: Optional[str] = Field(
        default=None, pattern=r"^patch\d+$",
        description="Alias of the selected verified patch, or null",
    )
    rejected_candidates_comparison: Optional[str] = Field(
        default=None, max_length=2000,
        description="Explanation of why other candidates were rejected",
    )
    explanation: str = Field(
        ..., min_length=1, max_length=4000,
        description="Human-readable root cause explanation",
    )

    class Config:
        frozen = True


class CitationGateResult(BaseModel):
    """
    Result of the deterministic citation gate (verifyBridgeResponse).
    """

    valid: bool = Field(
        ..., description="True if all citations passed verification",
    )
    status: str = Field(
        ..., pattern=r"^(certified|repair_needed|rejected)$",
    )
    resolved_payload: Optional[Dict[str, Any]] = Field(default=None)
    errors: List[str] = Field(default_factory=list)
    repair_prompt_hint: Optional[str] = Field(default=None, max_length=2000)

    class Config:
        frozen = True
