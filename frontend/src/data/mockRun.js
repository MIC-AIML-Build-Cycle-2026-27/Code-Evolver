export const MOCK_PROPOSALS = [
  {
    proposal_id: "prop-001",
    title: "Extract database query caching helper",
    rationale:
      "Reduces repeated lookups on hot user profile routes by introducing an in-memory TTL cache.",
    affected_files: ["src/services/userService.js", "src/utils/cache.js"],
    risks: "Stale user metadata for up to 60 seconds after profile updates.",
    validation_steps: ["Run unit test suite", "Verify cache invalidation on update"],
  },
  {
    proposal_id: "prop-002",
    title: "Add batch query support for user lookup",
    rationale:
      "Replaces N+1 loop queries with a single batched IN query to reduce DB round-trips.",
    affected_files: ["src/services/userService.js"],
    risks: "Slightly higher memory usage for batches exceeding 500 IDs.",
    validation_steps: ["Run integration tests", "Check query execution plan"],
  },
];

export const MOCK_EXECUTION_RESULT = {
  execution_id: "exec-901",
  proposal_id: "prop-001",
  status: "succeeded",
  exit_code: 0,
  duration_ms: 1420,
  test_summary: {
    total: 14,
    passed: 14,
    failed: 0,
    skipped: 0,
  },
  stdout_log:
    "PASS tests/userService.test.js\nTest Suites: 1 passed, 1 total\nTests: 14 passed, 14 total",
  stderr_log: "",
};
