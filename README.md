# Code Evolver

**An AI system that analyses a GitHub repository and suggests different ways the codebase could be evolved based on a developer's objective, while testing and comparing the possible approaches.**

Part of the [MIC AIML Build Cycle 2026-27](https://github.com/MIC-AIML-Build-Cycle-2026-27), the AIML Department's project cycle at Microsoft Innovation Club.

| | |
|---|---|
| **Project** | 6 |
| **Status** | Foundation |
| **Current milestone** | Review 1 (31 Oct – 3 Nov 2026) |
| **Project Leads** | `<add GitHub username>`, `<add GitHub username>` |
| **Project board** | [Team board](https://github.com/orgs/MIC-AIML-Build-Cycle-2026-27/projects/6) (org members) |
| **Handbook** | [build-cycle-handbook](https://github.com/MIC-AIML-Build-Cycle-2026-27/build-cycle-handbook) |

## Implementation overview

Code Evolver retrieves evidence from pinned Git revisions and explains TypeScript API changes. A report can show an old declaration, its replacement, the caller that failed type-checking, and an integration test whose outcome remains unknown. The CLI keeps analyzer findings and source locations available if a model times out or produces invalid citations.

## Setup

Install Git, Node.js 22.13 or newer with npm, and Python 3.11 or newer. From the repository root, run the following in PowerShell. The setup script installs the locked Node.js dependencies and creates a local `.venv` for Python.

```powershell
.\setup.ps1
```

Run `.\setup.ps1 -Test` to install dependencies and run the test suite with the virtual environment on `PATH`. On Linux or macOS, use these commands in a POSIX shell.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
npm ci --ignore-scripts
npm test
```

### Try the CLI

```powershell
node src/cli.mjs doctor --repo .
node src/cli.mjs ask --repo . --ref HEAD 'Where is code retrieval implemented?'
node interactive/codev.mjs -C .
```

The `ask` example reads a committed revision and works without a model API key when no model is configured. The Python graph builder is included as an experimental component with its own integration tests.

## Run the demo

```powershell
npm run demo
npm run --silent eval
```

The demo creates a disposable Git fixture. It runs the TypeScript diagnostics API on both versions of the fixture, then passes the resulting report to the CLI. Its web caller goes from clean type-checking to TS2554 after a new required parameter. The fixture's integration result is explicitly unverified. Evidence-only mode works without an API key or a model server.

## Interactive coding CLI

From the Code Evolver checkout, install the package into npm's global executable directory.

```powershell
npm install -g . --ignore-scripts
cd D:\path\to\your\repo
codev
```

Use `codev -C PATH` to open another workspace, or `node interactive/codev.mjs` from this checkout to run without a global install. If your shell cannot find `codev`, check `npm prefix -g` and add that directory to your user PATH on Windows. On Linux or macOS, add the prefix's `bin` directory.

Type a request in the prompt, use Tab to complete slash commands, or enter `/help` and `/help <command>`. Use `/files`, `/search`, `/read`, and `/diff` to inspect the working tree. `/plan` and `/review` give the assistant read-only tools. In work mode, review the diff before approving a file edit and confirm commands proposed by the assistant. `/undo` reverts the latest codev edit from the live conversation after checking for later changes. Ctrl+C cancels active work.

Bare prompts use an OpenAI-compatible model when configured. Set the model and endpoint at launch or with `/model` and `/connect`. The interactive provider must handle chat tool calls for workspace actions.

```powershell
codev --model LOCAL_MODEL_ID --endpoint http://127.0.0.1:8080/v1/chat/completions
```

Use `--allow-remote` for an HTTPS provider and `--api-key-env NAME` to read credentials from an environment variable. Model prompts can include source files and command output you ask the assistant to inspect. Codev reads the existing Code Evolver configuration and supports the `CODEV_MODEL`, `CODEV_ENDPOINT`, `CODEV_API_KEY_ENV`, and `CODEV_ALLOW_REMOTE` environment overrides. `/evidence` uses the pinned Git evidence API without a model. `/ask` and `/impact` use the existing API with optional model explanations.

Conversations save locally by default. Use `/sessions` and `/resume` or start with `codev --resume latest`. `/transcript` displays the conversation and `/export [file]` writes a plain-text copy. `--no-save` keeps a conversation in memory. Set `CODEV_STATE_DIR` to choose the local session directory. Use `--no-color` or `NO_COLOR` for plain terminal output.

## Use your repository

```powershell
node src/cli.mjs doctor --repo D:\path\repo
node src/cli.mjs ask --repo D:\path\repo --ref HEAD --trace 'Where is cache invalidation implemented?'
node src/cli.mjs explain-impact --repo D:\path\repo --report .\impact.json --json
```

Use `--tsconfig packages/app/tsconfig.json` to select a leaf TypeScript project for compiler edges. Use `--keyword-only` to disable compiler edge expansion, `--trace` for exact evidence and the retrieval ranking, and `--github-repo owner/name` for links pinned to commit and line. The supplied GitHub location must correspond to the checkout. Pass `--version` to print the tool version, `--verbose` or `-v` for progress tracing on stderr, and `--output FILE` or `-o FILE` to write the result to a file.

The optional model client accepts a full OpenAI-compatible chat completions URL. Set the correct model ID for a running loopback server. The evidence is sent in the HTTP request to that server.

```powershell
node src/cli.mjs ask --repo D:\path\repo --ref HEAD --trace --endpoint http://127.0.0.1:8080/v1/chat/completions --model LOCAL_MODEL_ID --json-schema 'Where is cache invalidation implemented?'
```

Remote endpoints require `--allow-remote` and HTTPS. Where needed, `--api-key-env NAME` reads the credential from that environment variable. Use `--json-schema` on endpoints that support OpenAI-compatible schema-constrained completion. The client validates JSON and citation scope in both modes. The model receives short evidence labels, which the CLI resolves to stable citation IDs in the result. A vendor-specific route, authentication flow, or required request field may need its own adapter. The tested live endpoint was llama.cpp on loopback. Transient HTTP errors (429, 503) and network failures automatically retry up to three times with exponential backoff and jitter.

## Configuration

Defaults are resolved from these sources, in increasing precedence:

1. User-level config — `~/.config/code-evolver/config.json` on Linux/macOS, `%APPDATA%\CodeEvolver\config.json` on Windows
2. Project-level config — `opencode.json` or `.code-evolverrc` in the current directory or `--repo`
3. Environment variables — `CODE_EVOLVER_REPO`, `CODE_EVOLVER_REF`, `CODE_EVOLVER_MODEL`, `CODE_EVOLVER_ENDPOINT`, `CODE_EVOLVER_LIMIT`, etc.
4. CLI flags — highest precedence

An `opencode.json` provider block is auto-detected. If a model provider is configured there and no `--model`/`--endpoint` flags are given, the CLI uses it automatically.

## Colored output

The human-readable output uses ANSI colors when connected to a terminal. Color is disabled when:
- stdout is not a TTY
- `NO_COLOR` is set (see [no-color.org](https://no-color.org))
- `--no-color` is passed explicitly

Set `FORCE_COLOR=1` to force color even in a pipe.

### Use as a library

`src/api.mjs` is the stable, side-effect-free entry point for a website or backend. It never reads `process.argv` and never writes to stdout. The package root also resolves to it (`import ... from 'code-evolver'`).

```js
import { ask, explainImpact, doctor, CliError } from 'code-evolver'

const result = await ask({
  repo: 'D:/path/repo',
  ref: 'HEAD',
  question: 'Where is cache invalidation implemented?',
  limit: 12,
  budget: 24_000,
  githubRepo: 'owner/name'
})

const impact = await explainImpact({
  repo: 'D:/path/repo',
  report: parsedAnalyzerReport, // or reportPath: 'impact.json'
  model: {
    model: 'LOCAL_MODEL_ID',
    endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    jsonSchema: true,
    timeoutMs: 30_000,
    signal // optional AbortSignal for request cancellation
  }
})

const info = doctor({ repo: 'D:/path/repo' })
```

`ask` and `explainImpact` return the same document the CLI prints with `--json`, including `answer`, `citations`, `coverage`, `findings`, `timing`, and `packet`. An injected `client` function replaces the HTTP client, which is useful for tests or a provider adapter. Invalid inputs throw `CliError` with a stable `code`; a model or answer failure is returned as `answer.status === 'model_error'` so evidence is never lost.

For a public backend, treat `repo`, `endpoint`, and API credentials as server-controlled configuration rather than user input. The engine reads local Git objects and performs synchronous Git and TypeScript work, so run each request in a worker thread or child process when serving concurrent traffic.

Pass an `AbortSignal` via the `model.signal` or top-level `signal` option to cancel a model request in progress. The CLI handles `SIGINT`/`SIGTERM` this way and sets exit code 130.

### Impact report v1

`explain-impact` consumes a JSON report from a compiler/test analyzer. It checks structure, revision and span references, and consistency between statuses and declared check outcomes. The analyzer is responsible for running checks and establishing attribution. If it only checked the full head, it can claim a regression at that revision. Attribution to a particular API edit needs its own evidence.

```text
schemaVersion = 1
baseCommit, headCommit = distinct lowercase full Git object IDs
coverage = {status: "complete" or "partial", scope: text, gaps: [text]}
findings[] = {id, title, status, spans[], check?}
span = {commit, path, startLine, endLine, kind}
check = {id, command, environment, base?, head}
outcome = {commit, result, detail?}
```

- Findings use `confirmed_regression`, `potentially_affected`, `checked_and_passing`, or `unverified`. A confirmed regression requires a passing base check, a failing head check, and a diagnostic description. A passing finding needs a passing head check.
- Span coordinates are one-based and inclusive over physical LF-delimited lines. A span can point to either revision. Use a Git-relative path with forward slashes, and `declaration`, `implementation`, `caller`, `test`, or `doc` as its kind. Excerpts preserve bytes after UTF-8 decoding within the span, excluding its final line ending.
- Supply a gap when coverage is partial. Set the scope even for complete analysis. A complete report for two workspace packages says nothing about unknown consumers.
- Check commands are reported as text. The CLI does not execute them. It validates the report's claims against its contract without authenticating the analyzer or rerunning reported checks. See [fixture.mjs](examples/fixture.mjs) for a report producer that does run checks on original source.

### Operational envelope

- V1 reads committed UTF-8 TypeScript, JavaScript/JSX (`.js`, `.jsx`, `.mjs`, `.cjs`), Python (`.py`, `.pyi`), Go (`.go`), Rust (`.rs`), Markdown (`.md`, `.mdx`), and manifest files (`package.json`, `tsconfig*.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`) from local Git object storage. It ignores normal build/vendor/cache/env paths (`node_modules`, `vendor`, `dist`, `build`, `coverage`, `.next`, `.git`, `.cache`, `.venv`, `venv`, `__pycache__`, `target`, `.env*`, `.smoke*`), does not follow symlinks or submodule trees, and reads config from the snapshot instead of the working tree. It runs no repository scripts. A partially cloned repository needs the relevant objects available locally.
- TypeScript files use a snapshot-scoped, approximate `ts.Program` and `TypeChecker` for symbol/alias resolution. JavaScript/JSX, Python, Go, and Rust files use locally bundled `web-tree-sitter` WASM grammars (`src/grammars/`) for AST chunking and conservative syntactic reference edges (relative/local imports, qualified calls, and unique-in-language unqualified calls; dynamic, ambiguous, and external references are left unlinked). Results expose `coverage.languages`, `coverage.parseErrors` (files with parse errors), `coverage.syntaxFallbackFiles`, compiler scope, unresolved static imports, and skipped inputs. Neither the compiler graph nor the Tree-sitter graph can certify an exhaustive set of callers.
- Snapshots are capped at 3,000 supported files, 512 KiB per file and 24 MiB total. Oversized files are omitted and counted. Excess total size fails early. Each run builds the index in memory. Pin package/tool versions before benchmarking another machine.
- `--prompt-bytes` limits serialized message bytes, including JSON escaping. It is not a token-budget claim. Provider-reported tokens appear when the endpoint supplies them. Impact context packs a complete finding together with all its linked evidence or lists it as omitted from the model context. The output retains the entire validated report.
- Model responses carry citations that resolve to supplied evidence. This is structural verification. Claims still need semantic review. No generated text changes the structured check outcomes or runs a tool. Avoid sharing traces from private repos outside approved systems.
- Exit codes are `0` for a completed run including no evidence, `2` for invalid input or unsupported snapshots, `3` for model failure with evidence still returned, `130` for interruption (SIGINT/SIGTERM), and `1` for unexpected errors. Machine-readable errors go to stderr. With `--json`, completed results are one JSON document on stdout.

### Evaluation

`npm run --silent eval` compares keyword retrieval with keyword plus compiler expansion under the same candidate and context limits. It reports required locations found, complete evidence recovery, wrong-revision evidence, and per-case results. The dataset is a small authored fixture on two revisions. It exercises retrieval and revision isolation, with no claim about general model answer quality or production latency.

The first release provides the AI/RAG CLI, a stable library API, and the analyzer report contract. Compiler-backed impact detection, patch application, and wiki or editor surfaces can integrate through that contract.

## Project documentation and contributing

- [Architecture notes](docs/architecture.md) and [weekly updates](docs/updates/)
- [Contribution workflow](CONTRIBUTING.md) and [security guidance](SECURITY.md)
- [Repository license](LICENSE)
