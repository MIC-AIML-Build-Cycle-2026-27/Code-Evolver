import { useEffect, useState } from "react";

const STAGES = [
  { id: 1, title: "Repository Intake", detail: "Validating URL and cloning repository workspace..." },
  {
    id: 2,
    title: "Code Analysis & Dependency Graph",
    detail: "Parsing AST symbols with Tree-sitter and building graph...",
  },
  {
    id: 3,
    title: "Context Retrieval & Proposal Generation",
    detail: "Ranking code snippets and generating structured evolution options...",
  },
];

export default function AnalysisProgress({ runConfig, onComplete, onReset }) {
  const [currentStage, setCurrentStage] = useState(1);
  const [status, setStatus] = useState("running");
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    if (status !== "running") return;

    const timer = setInterval(() => {
      setCurrentStage((prev) => {
        if (prev < STAGES.length) {
          return prev + 1;
        }
        clearInterval(timer);
        setStatus("completed");
        onComplete();
        return prev;
      });
    }, 1200);

    return () => clearInterval(timer);
  }, [status, onComplete]);

  const simulateFailure = () => {
    setStatus("failed");
    setErrorMessage(
      "Repository intake failed: unable to clone branch '" +
        runConfig.branch +
        "' or repository is private."
    );
  };

  const retryRun = () => {
    setCurrentStage(1);
    setErrorMessage("");
    setStatus("running");
  };

  return (
    <div className="card">
      <div className="header-row">
        <div>
          <span className={`badge badge-${status}`}>{status.toUpperCase()}</span>
          <h2>Analyzing {runConfig.repoName}</h2>
          <p className="subtitle">
            <strong>Branch:</strong> {runConfig.branch} | <strong>Objective:</strong>{" "}
            {runConfig.objective}
          </p>
        </div>
        <button className="btn-secondary" onClick={onReset}>
          New Run
        </button>
      </div>

      {status === "failed" && (
        <div className="error-banner">
          <p>
            <strong>Analysis Error:</strong> {errorMessage}
          </p>
          <button className="btn-primary" onClick={retryRun}>
            Retry Analysis
          </button>
        </div>
      )}

      <div className="stepper">
        {STAGES.map((stage) => {
          const isDone = status === "completed" || currentStage > stage.id;
          const isActive = status === "running" && currentStage === stage.id;

          return (
            <div
              key={stage.id}
              className={`step-item ${isDone ? "done" : ""} ${isActive ? "active" : ""}`}
            >
              <div className="step-indicator">{isDone ? "✓" : stage.id}</div>
              <div>
                <strong>{stage.title}</strong>
                <p>{stage.detail}</p>
              </div>
            </div>
          );
        })}
      </div>

      {status === "running" && (
        <div className="demo-controls">
          <small>POC Demo Controls: </small>
          <button type="button" className="btn-danger-outline" onClick={simulateFailure}>
            Simulate Error State
          </button>
        </div>
      )}
    </div>
  );
}
