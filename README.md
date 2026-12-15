# Standardized Release and GitOps Deployment Architecture

A pragmatic, production-grade GitHub Actions release and deployment architecture designed for high-velocity software engineering. It reconciles frequent squash-merged pull requests with clean Semantic Versioning, fail-closed LLM title synthesis with manual bypass, and decoupled GitOps deployment dispatch.

---

## Architecture Overview

```text
Feature PRs (10-20 PRs)
   │
   ▼ Squash Merge
master / dev branch
   │
   ├─► [Track 1: Automatic] snapshot-release.yml
   │      ├─ Computes SHA snapshot tag: v0.1.0-snapshot.<short_sha>
   │      ├─ Builds immutable container / binary (:sha-<short_sha>)
   │      ├─ Publishes GitHub Pre-Release
   │      └─ [Side-Effect Hook] Dispatches to deployment repo (Dev/Preview)
   │
   ▼ Accumulation Gate (Ready for Release)
manual-release.yml (workflow_dispatch)
   │
   ├─► 1. Title Resolution (Manual Bypass vs LLM Fail-Closed)
   │      ├─ If inputs.release_title is filled: Bypasses LLM completely
   │      └─ If empty: Calls LLM -> if API fails, aborts release (Exit 1)
   │
   ├─► 2. Semantic Version Calculation
   │      ├─ Channel: stable (v1.0.0), alpha (v1.0.0-alpha.0), or beta
   │      └─ Mode: auto (Conventional Commits) or explicit (patch/minor/major)
   │
   ├─► 3. Single-Run Release Publishing (Zero PAT Tokens)
   │      ├─ Pushes immutable Git Tag via default GITHUB_TOKEN
   │      └─ Publishes Official GitHub Release with the grouped
   │         CHANGELOG.md section (### Features / ### Bug Fixes)
   │
   └─► 4. [Side-Effect Hook] GitOps Deployment Dispatch
          └─ Webhook dispatch to dedicated deployment repository
```

---

## Core vs Side-Effect Concept

A common anti-pattern is intertwining release management with direct server deployments, causing releases to fail when a development or preview server is temporarily offline.

In this architecture, responsibilities are strictly separated:

1. **Core Responsibility (Immutable Release)**:
   - Run quality gates (tests, linter).
   - Resolve semantic version.
   - Publish immutable Git tag, GitHub Release, and container image/binary.
   - **Must always succeed independently.**

2. **Side-Effect Hook (Deployment Dispatch)**:
   - Triggering remote VPS updates, preview environments, or dev servers is treated as an **optional side-effect hook**.
   - If the deployment repository is not configured, or if the toggle `dispatch_deployment` is set to `false`, the core release finishes cleanly without failure.

---

## Workflow Details

### 1. `manual-release.yml`
Executed on-demand when accumulated features are ready for a production or milestone release.

**Key Features:**
- **Manual Title Bypass**: Set `release_title` in the dispatch dialog to bypass the LLM entirely (zero token consumption, zero network latency).
- **Fail-Closed LLM Synthesis**: If `release_title` is omitted, the workflow invokes `.github/scripts/generate-release-title.mjs`. If the endpoint is down, the API key is missing, a title is empty, or rate limits occur, the workflow **fails closed** (exit 1), preventing broken or half-published releases.
- **Provider-Agnostic Titles**: The script posts to `${RELEASE_TITLE_BASE_URL}/chat/completions`, so any OpenAI-compatible gateway works (OpenRouter is the default when the variable is unset). It sends `stream: false` because some gateways stream by default and an SSE body breaks JSON parsing.
- **Snapshot-Aware Commit Range**: The title is synthesised from commits since the latest **official** `vX.Y.Z` tag. `git describe` is deliberately not used: the snapshot track tags every push, so the nearest tag would always sit on `HEAD` and the range would be empty.
- **Grouped Release Notes**: The bump already writes a `### Features` / `### Bug Fixes` section into `CHANGELOG.md`, even under `--skip.commit`. `extract-release-notes.mjs` publishes that section through `body_path`, so releases read better than GitHub's flat `## What's Changed` PR list. The step runs before the tag is pushed, so an unparsable section fails while nothing is published yet, and it also runs on a dry run to validate the section without publishing.
- **Dynamic Channels**: Select `stable`, `alpha`, or `beta`. No hardcoded `--prerelease` flags inside scripts.
- **Branch Guard**: A tag may only be cut from the repository's default branch, read from `github.event.repository.default_branch` so a repo that copies this workflow does not inherit a branch name from this one. Any other ref fails with an explicit error rather than a skipped job, which would show up as a green run with no explanation.
- **Version Re-Seed and Tag Guard**: Git tags are the version source of truth. Because the bump runs with `--skip.commit`, the version it writes is never committed back, so each run re-seeds `package.json` (or `VERSION`, whichever the repo uses) from the latest official `vX.Y.Z` tag first. A tag that already exists is refused instead of republished. `release_channel` and `bump_type` are validated against an allowlist, since a dispatch sent through the API is not restricted to the `options` list.
- **Strict Shell**: Every `run` block opens with `set -euo pipefail`, so an unset variable or a failing pipe stops the step instead of passing silently.
- **Safe Dispatch**: The optional deployment dispatch swallows transport errors (`|| DISPATCH_RESPONSE="000"`) and compares the response as a string, so a rollout-side problem can never fail a release whose tag and GitHub Release are already published. `DEPLOY_DISPATCH_TOKEN` is scoped to that one step.
- **Pinned Release Tool**: `commit-and-tag-version@13` is pinned so an upstream major cannot change the version maths mid-release.
- **Zero PAT Overhead**: Runs bumping, tagging, and GitHub Release creation in a single job using the native `GITHUB_TOKEN` with `contents: write`.

### 2. `snapshot-release.yml`
Executed automatically on `push` (squash-merge) to `master`, `main`, or `dev`.

**Key Features:**
- Generates snapshot tag: `v<base_version>-snapshot.<short_sha>`.
- Publishes as a GitHub Pre-Release.
- Generates reproducible container tags (`:sha-<short_sha>`).
- Provides instantaneous rollback points for production and preview testing.

### 3. Deployment Receiver (`templates/deployment-repo/`)
Place this workflow in your dedicated deployment repository (e.g. `cost-per-use-deployment`, `cerascan-deployment`).
- Catches `release-promoted` (production) or `snapshot-deployed` (staging/preview) repository dispatch events.
- Pulls updated container images and restarts services via SSH.

---

## Adoption Guide for Application Repositories

### Step 1: Copy Workflows and Scripts
Copy the following files into your application repository:
- `.github/workflows/manual-release.yml`
- `.github/workflows/snapshot-release.yml`
- `.github/scripts/generate-release-title.mjs`
- `.github/scripts/extract-release-notes.mjs`

The scripts use the `.mjs` extension on purpose: `.js` would be loaded as CommonJS in a repository whose `package.json` sets `"type": "commonjs"`, and the `import` statements would fail.

### Step 2: Configure Secrets and Variables

| Name | Type | Scope | Description |
| :--- | :--- | :--- | :--- |
| `RELEASE_TITLE_API_KEY` | Secret | Optional | Required only if using LLM release title synthesis without manual bypass. Key for whichever gateway `RELEASE_TITLE_BASE_URL` points at. |
| `RELEASE_TITLE_BASE_URL` | Variable | Optional | Base URL of an OpenAI-compatible endpoint, e.g. `https://gateway.example.com/v1`. Unset means `https://openrouter.ai/api/v1`. |
| `RELEASE_TITLE_MODEL` | Variable | Optional | Model id sent to that endpoint. Unset means `meta-llama/llama-3.3-70b-instruct:free`. |
| `RELEASE_TITLE_TIMEOUT_MS` | Variable | Optional | Request timeout in milliseconds, covering both the response headers and the body. Unset means `30000`. |
| `DEPLOY_DISPATCH_TOKEN` | Secret | Optional | Personal access token or GitHub App token with `repo` scope to dispatch to deployment repos. |
| `DEPLOYMENT_REPO` | Variable | Optional | Full repository name for GitOps dispatch (e.g. `Churma16/my-app-deployment`). |

### Step 3: Configure Workflow Permissions
In your GitHub repository settings:
1. Navigate to **Settings** > **Actions** > **General**.
2. Under **Workflow permissions**, select **Read and write permissions**.
3. Check the box **Allow GitHub Actions to create and approve pull requests**.
