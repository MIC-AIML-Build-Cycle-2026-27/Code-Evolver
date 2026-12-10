
# Code Evolver – API Contract

Version: 0.1
Status: Draft

## 1. Purpose

This document defines the data structures exchanged between the
frontend, backend, code analysis, AI engine and simulation modules.

The objective is to maintain consistent data formats across
all components of Code Evolver.

## 2. Run Response

The frontend result view currently expects the following structure:

```json
{
  "run_id": "run-001",
  "status": "complete",
  "repo_url": "https://github.com/example/project",
  "commit": "abc123",
  "objective": "Improve code performance",
  "selected_proposal_id": "p1",
  "proposals": [],
  "execution": null
}
```

## 3. Proposal Structure

Each generated proposal follows this initial structure:

```json
{
  "id": "p1",
  "title": "Refactor repeated logic",
  "rationale": "Repeated code exists across modules.",
  "affected_files": [
    {
      "path": "src/utils.py",
      "start_line": 10,
      "end_line": 30
    }
  ],
  "proposed_change": "Extract common logic into a reusable function.",
  "risks": [],
  "validation_steps": []
}
```

## 4. Execution Result

Execution information currently follows:

```json
{
  "proposal_id": "p1",
  "diff": "Unified diff output",
  "exit_code": 0,
  "stdout": "Tests passed",
  "stderr": "",
  "tests_passed": 12,
  "tests_failed": 0,
  "duration_seconds": 3.2
}
```

Execution can also be null when no proposal has been executed.

## 5. CLI / AI Output

The following fields have been proposed for the CLI response:

- model
- response
- verbosity
- transcript
- retrieved_parts

The exact structure and field definitions are pending confirmation
from the code analysis and AI implementation.

## 6. Retrieved Evidence

Proposed evidence fields:

- file_path
- start_line
- end_line
- symbol
- snippet
- score
- commit_sha

These fields must be verified against the actual CLI output.

## 7. Run and Execution Status

Run status and execution status must be treated separately.

The final allowed status values will be confirmed with the backend
and simulation implementations.

## 8. Empty and Failure Handling

The API must support:

- Completed runs with proposals.
- Completed runs without proposals.
- Failed analysis runs.
- Failed proposal execution.
- Missing or unavailable execution results.
- Empty and large output.

## 9. Pending Interface Decisions

- Final run response schema.
- CLI output schema.
- Dependency graph representation.
- Execution result status and duration units.
- Error response structure.
- API endpoint definitions.

## 10. Versioning

This document represents the initial interface draft.

Changes to shared field names or response structures must be
communicated to all affected modules.

## 11. Compatibility Notes

The initial contract is based on the results UI mock data.

1. `proposals[].id` identifies each proposal.
2. `selected_proposal_id` identifies the selected proposal.
3. `execution.proposal_id` identifies the proposal that was executed.
4. Run status and execution outcome are separate.
5. The current execution duration field is `duration_seconds`.
6. The CLI response and retrieved evidence must be mapped
   into the main run response through the backend.

## 12. Pending Confirmations

- Confirm final status values with the backend.
- Confirm the actual CLI response structure.
- Confirm retrieved evidence field names.
- Confirm whether multiple proposals can be executed.
- Confirm how dependency graph information is represented.
- Confirm how execution errors are returned.
- Ensure all mock test counts match their corresponding logs.
