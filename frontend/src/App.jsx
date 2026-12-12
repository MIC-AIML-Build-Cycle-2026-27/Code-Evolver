import { useState } from "react";
import SubmissionForm from "./components/submission/SubmissionForm";
import AnalysisProgress from "./components/progress/AnalysisProgress";
import ResultsPlaceholder from "./components/results/ResultsPlaceholder";
import { MOCK_EXECUTION_RESULT, MOCK_PROPOSALS } from "./data/mockRun";
import "./App.css";

export default function App() {
  const [runConfig, setRunConfig] = useState(null);
  const [isAnalysisComplete, setIsAnalysisComplete] = useState(false);

  const handleStartRun = (config) => {
    setRunConfig(config);
    setIsAnalysisComplete(false);
  };

  const handleReset = () => {
    setRunConfig(null);
    setIsAnalysisComplete(false);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="logo-dot" />
          <h1>Code Evolver</h1>
        </div>
        <span className="env-tag">MVP Prototype (Mock Mode)</span>
      </header>

      <main className="main-container">
        {!runConfig ? (
          <SubmissionForm onSubmitRun={handleStartRun} />
        ) : (
          <>
            <AnalysisProgress
              runConfig={runConfig}
              onComplete={() => setIsAnalysisComplete(true)}
              onReset={handleReset}
            />
            {isAnalysisComplete && (
              <ResultsPlaceholder
                proposals={MOCK_PROPOSALS}
                executionResult={MOCK_EXECUTION_RESULT}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}
