# Results and Comparison UI: Design Notes

Issue: #2 | Owner: Sri Sakthi P

## Screens (docs/results-ux/)
- wireframe-normal.png: run complete, tests passed
- wireframe-failed.png: run complete, tests failed
- wireframe-empty.png: no proposals returned
- wireframe-loading.png: run in progress

## Components
- RunHeader: repo, commit, objective, status
- ProposalList / ProposalCard: options, selected one highlighted
- ProposalDetail: title, rationale, proposed change, risks
- AffectedFiles: path and line range
- DiffViewer: original vs proposed, red/green lines
- TestResultPanel: PASS/FAIL badge, counts, stdout/stderr
- EmptyState, ErrorState, LoadingState

## Mock data (docs/results-ux/)
- results-normal.json: 3 proposals, tests passed
- results-failed.json: exit_code 1, 3 tests failing
- results-empty.json: no proposals, execution null
- results-long.json: 500-line diff, 300-line stdout

## Fields (pending team confirmation)
- Run: run_id, status, repo_url, commit, objective, selected_proposal_id
- Proposal: id, title, rationale, affected_files[path, start_line, end_line], proposed_change, risks[], validation_steps[]
- Execution: proposal_id, diff, exit_code, stdout, stderr, tests_passed, tests_failed, duration_seconds
