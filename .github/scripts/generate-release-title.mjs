import { execFileSync } from "node:child_process";

// The provider is configuration, not code: any OpenAI-compatible
// /chat/completions endpoint works. Defaults keep OpenRouter working out of the
// box; point RELEASE_TITLE_BASE_URL at another gateway (for example a self-hosted
// router) without editing this file.
const apiKey = process.env.RELEASE_TITLE_API_KEY;
const baseUrl = (process.env.RELEASE_TITLE_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
const releaseModelName = process.env.RELEASE_TITLE_MODEL || "meta-llama/llama-3.3-70b-instruct:free";
const defaultRequestTimeoutMs = 30000;

// A non-numeric value would become NaN, which setTimeout treats as 1 ms and
// which would fail every release with a message blaming the gateway.
const configuredTimeoutMs = Number(process.env.RELEASE_TITLE_TIMEOUT_MS);
const hasValidTimeout = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0;
const requestTimeoutMs = hasValidTimeout ? configuredTimeoutMs : defaultRequestTimeoutMs;

if (process.env.RELEASE_TITLE_TIMEOUT_MS && !hasValidTimeout) {
  console.warn(
    `[warn] RELEASE_TITLE_TIMEOUT_MS is not a positive number (${process.env.RELEASE_TITLE_TIMEOUT_MS}); using ${defaultRequestTimeoutMs}.`,
  );
}

if (!apiKey) {
  console.error("[fail-closed] Missing RELEASE_TITLE_API_KEY environment variable.");
  process.exit(1);
}

// 1. Collect conventional commits since the latest OFFICIAL release tag.
//    `git describe` is unusable here: the snapshot track tags every push with
//    v<last>-snapshot.<sha>, so the nearest tag always sits on HEAD and the range
//    would be empty. Only strict vX.Y.Z tags mark a published release.
const officialSemverTagPattern = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

let rawCommitLines = [];
try {
  const availableTags = execFileSync("git", ["tag", "--list", "v*", "--merged", "HEAD", "--sort=v:refname"], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => officialSemverTagPattern.test(line));

  const latestOfficialTag = availableTags[availableTags.length - 1] || "";
  const revisionTarget = latestOfficialTag ? `${latestOfficialTag}..HEAD` : "HEAD";

  const gitLogOutput = execFileSync("git", ["log", revisionTarget, "--pretty=format:* %s"], {
    encoding: "utf8",
  }).trim();

  if (gitLogOutput) {
    rawCommitLines = gitLogOutput.split("\n").filter((line) => line.trim().length > 0);
  }
} catch (error) {
  console.error("[fail-closed] Failed to retrieve git commit history:", error.message);
  process.exit(1);
}

if (rawCommitLines.length === 0) {
  console.error("[fail-closed] No commits found between the latest official release tag and HEAD.");
  process.exit(1);
}

// 2. Adaptive Filtering: If > 50 commits, prioritize high-impact types (feat, fix, perf, refactor, breaking)
// and filter out noise (chore, docs, test, ci) to keep the LLM context focused on core changes.
let selectedCommitLines = rawCommitLines;

if (rawCommitLines.length > 50) {
  const highImpactRegex = /^\*\s*(feat|fix|perf|refactor)(\(.*\))?!?:|BREAKING/i;
  const filteredHighImpactCommits = rawCommitLines.filter((line) => highImpactRegex.test(line));

  // If high-impact commits exist, use them (capping at 50); otherwise fall back to top 50 commits
  if (filteredHighImpactCommits.length > 0) {
    selectedCommitLines = filteredHighImpactCommits.slice(0, 50);
  } else {
    selectedCommitLines = rawCommitLines.slice(0, 50);
  }
}

const commitLogEntries = selectedCommitLines.join("\n");

// 3. Query LLM for concise release title synthesis
const synthesisPrompt = `You are an automated release coordinator. Below is the list of conventional commits included in this release:

${commitLogEntries}

Task: Write a single, concise release title (under 10 words) that summarizes the core user-facing and technical changes.
Rules:
- Output ONLY the title text.
- Do NOT include markdown formatting, backticks, emojis, prefixes like "Release Title:", or quotes.
- Focus on the main themes (e.g. Payment Gateway Migration and Session Refresh).`;

async function executeTitleSynthesis() {
  const abortController = new AbortController();
  const requestTimeoutId = setTimeout(() => abortController.abort(), requestTimeoutMs);

  try {
    const apiResponse = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model: releaseModelName,
        messages: [{ role: "user", content: synthesisPrompt }],
        temperature: 0.2,
        // Explicit: some gateways stream by default, which returns SSE rather
        // than a JSON body and breaks the parse below.
        stream: false,
      }),
      signal: abortController.signal,
    });

    // The timer stays armed until the body is read: a gateway that answers with
    // headers and then stalls would otherwise hang the job.
    if (!apiResponse.ok) {
      const errorBodyText = await apiResponse.text();
      clearTimeout(requestTimeoutId);
      console.error(`[fail-closed] ${baseUrl} returned HTTP ${apiResponse.status}: ${errorBodyText}`);
      process.exitCode = 1;
      return;
    }

    const rawBody = await apiResponse.text();
    clearTimeout(requestTimeoutId);
    let responseJsonPayload;
    try {
      responseJsonPayload = JSON.parse(rawBody);
    } catch (parseError) {
      console.error(`[fail-closed] Response was not JSON (content-type: ${apiResponse.headers.get("content-type")}).`);
      console.error(`[fail-closed] First 200 chars: ${rawBody.slice(0, 200)}`);
      process.exitCode = 1;
      return;
    }

    let synthesizedTitle = responseJsonPayload?.choices?.[0]?.message?.content?.trim();

    if (!synthesizedTitle) {
      console.error("[fail-closed] The endpoint returned empty response content.");
      process.exitCode = 1;
      return;
    }

    // Strip wrapping quotes, brackets, or markdown headers
    synthesizedTitle = synthesizedTitle.replace(/^["'`#\s]+|["'`\s]+$/g, "").replace(/[\r\n]+/g, " ");

    // The workflow writes this value through a fixed `EOF` heredoc delimiter. A
    // title of exactly "EOF" would terminate the value early and be rejected.
    if (synthesizedTitle === "EOF") {
      console.error("[fail-closed] The endpoint returned a title that collides with the output delimiter.");
      process.exitCode = 1;
      return;
    }

    process.stdout.write(synthesizedTitle);
    process.exitCode = 0;
    return;
  } catch (error) {
    clearTimeout(requestTimeoutId);
    if (error.name === "AbortError") {
      console.error(`[fail-closed] Request to ${baseUrl} timed out after ${requestTimeoutMs}ms.`);
      process.exitCode = 1;
      return;
    }
    console.error(`[fail-closed] Network or execution failure: ${error.message}`);
    process.exitCode = 1;
    return;
  }
}

executeTitleSynthesis();
