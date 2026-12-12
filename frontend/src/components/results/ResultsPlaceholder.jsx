export default function ResultsPlaceholder({ proposals, executionResult }) {
  return (
    <div className="card results-box">
      <div className="header-row">
        <div>
          <span className="badge badge-completed">READY FOR COMPARISON</span>
          <h3>Generated Proposals ({proposals.length})</h3>
          <p className="subtitle">
            Placeholder view — Sri Sakthi’s full diff & comparison components mount here.
          </p>
        </div>
      </div>

      <div className="proposal-list">
        {proposals.map((prop) => (
          <div key={prop.proposal_id} className="proposal-card">
            <h4>{prop.title}</h4>
            <p>{prop.rationale}</p>
            <p>
              <strong>Affected Files:</strong> {prop.affected_files.join(", ")}
            </p>
            <p>
              <strong>Risks:</strong> {prop.risks}
            </p>
          </div>
        ))}
      </div>

      <div className="execution-preview">
        <strong>Latest Sandbox Check:</strong> Status <code>{executionResult.status}</code> (
        {executionResult.test_summary.passed}/{executionResult.test_summary.total} tests passed in{" "}
        {executionResult.duration_ms}ms)
      </div>
    </div>
  );
}
