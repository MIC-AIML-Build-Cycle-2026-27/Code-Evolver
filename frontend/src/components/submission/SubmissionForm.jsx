import { useState } from "react";

const GITHUB_REPO_REGEX = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/;

export default function SubmissionForm({ onSubmitRun }) {
  const [repoUrl, setRepoUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [objective, setObjective] = useState("");
  const [errors, setErrors] = useState({});

  const validate = () => {
    const nextErrors = {};
    const trimmedUrl = repoUrl.trim();
    const trimmedObjective = objective.trim();

    if (!trimmedUrl) {
      nextErrors.repoUrl = "GitHub repository URL is required.";
    } else if (!GITHUB_REPO_REGEX.test(trimmedUrl)) {
      nextErrors.repoUrl =
        "Enter a valid public GitHub repository URL (e.g., https://github.com/owner/repo).";
    }

    if (!trimmedObjective) {
      nextErrors.objective = "Please describe what you want to improve in the codebase.";
    } else if (trimmedObjective.length < 10) {
      nextErrors.objective = "Objective is too short—please provide at least 10 characters.";
    }

    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!validate()) return;

    const cleanUrl = repoUrl.trim().replace(/\/$/, "");
    const parts = cleanUrl.split("/");
    const repoName = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;

    onSubmitRun({
      repoUrl: cleanUrl,
      repoName,
      branch: branch.trim() || "main",
      objective: objective.trim(),
    });
  };

  return (
    <div className="card">
      <h2>Start Code Evolution Run</h2>
      <p className="subtitle">
        Submit a public GitHub repository and a plain-language improvement goal.
      </p>

      <form onSubmit={handleSubmit} noValidate>
        <div className="form-group">
          <label htmlFor="repoUrl">GitHub Repository URL *</label>
          <input
            id="repoUrl"
            type="url"
            placeholder="https://github.com/facebook/react"
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
          />
          {errors.repoUrl && <span className="error-text">{errors.repoUrl}</span>}
        </div>

        <div className="form-group">
          <label htmlFor="branch">Target Branch</label>
          <input
            id="branch"
            type="text"
            placeholder="main"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
          />
        </div>

        <div className="form-group">
          <label htmlFor="objective">Improvement Objective *</label>
          <textarea
            id="objective"
            rows={4}
            placeholder="e.g., Refactor authentication middleware to reduce duplicated token validation logic"
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
          />
          {errors.objective && <span className="error-text">{errors.objective}</span>}
        </div>

        <div className="form-actions">
          <button type="submit" className="btn-primary">
            Analyze Repository
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setRepoUrl("https://github.com/MIC-AIML-Build-Cycle-2026-27/Code-Evolver");
              setBranch("main");
              setObjective("Optimize user service database queries and add unit test coverage");
              setErrors({});
            }}
          >
            Fill Sample Input
          </button>
        </div>
      </form>
    </div>
  );
}
