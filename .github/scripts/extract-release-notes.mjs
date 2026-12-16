import fs from "node:fs";

// Turns the section commit-and-tag-version wrote into CHANGELOG.md into the
// GitHub Release body, so releases show grouped Features / Bug Fixes instead of
// GitHub's flat "What's Changed" PR list.
//
// commit-and-tag-version writes CHANGELOG.md even under --skip.commit, so this
// works without committing the version bump.
const releaseTag = (process.env.RELEASE_TAG || "").trim();
const outputFile = process.env.OUTPUT_FILE || "release-notes.md";

if (!releaseTag) {
  console.error("[fail-closed] RELEASE_TAG is required.");
  process.exit(1);
}

const version = releaseTag.replace(/^v/, "");

if (!fs.existsSync("CHANGELOG.md")) {
  console.error("[fail-closed] CHANGELOG.md is missing; run the version bump first.");
  process.exit(1);
}

const changelogLines = fs.readFileSync("CHANGELOG.md", "utf8").replace(/\r\n/g, "\n").split("\n");
const escapedVersion = version.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&");

// Accepts the generated form "## [1.2.0](https://...compare...) (2026-12-15)"
// and the hand-written forms "## 1.2.0" and "## v1.2.0 (2026-12-15)". The
// character class after the version stops 1.2.0 from matching 1.2.0-beta.1.
const versionHeadingPattern = new RegExp(`^##[ \\t]+\\[?v?${escapedVersion}(?:[ \\t\\]]|$)`);
const anySectionHeadingPattern = /^##[ \t]/;
const codeFencePattern = /^\s*(`{3,}|~{3,})/;

// A hand-maintained changelog can show a heading inside a fenced block, for
// example a previous release documenting this very version's format. Tracking
// the open fence by character and length (CommonMark: the closing fence must use
// the same character and be at least as long as the opener) keeps such a line
// from being mistaken for the real section start.
function closesFence(line, openFence) {
  const fenceMatch = codeFencePattern.exec(line);

  if (!fenceMatch) {
    return false;
  }

  return fenceMatch[1][0] === openFence.character && fenceMatch[1].length >= openFence.length;
}

function updateOpenFence(line, openFence) {
  if (openFence === null) {
    const fenceMatch = codeFencePattern.exec(line);

    if (fenceMatch) {
      return { character: fenceMatch[1][0], length: fenceMatch[1].length };
    }

    return null;
  }

  return closesFence(line, openFence) ? null : openFence;
}

const headingIndex = (() => {
  let openFence = null;

  for (let lineIndex = 0; lineIndex < changelogLines.length; lineIndex += 1) {
    const currentLine = changelogLines[lineIndex];

    if (openFence === null && versionHeadingPattern.test(currentLine)) {
      return lineIndex;
    }

    openFence = updateOpenFence(currentLine, openFence);
  }

  return -1;
})();

if (headingIndex === -1) {
  console.error(`[fail-closed] No changelog section found for version ${version}.`);
  process.exit(1);
}

let sectionEndIndex = changelogLines.length;
let openFence = null;

for (let lineIndex = headingIndex + 1; lineIndex < changelogLines.length; lineIndex += 1) {
  const currentLine = changelogLines[lineIndex];

  // A fenced block can contain a line starting with "## ", which would otherwise
  // end the section early and silently drop the rest of the body.
  if (openFence === null && anySectionHeadingPattern.test(currentLine)) {
    sectionEndIndex = lineIndex;
    break;
  }

  openFence = updateOpenFence(currentLine, openFence);
}

const releaseNotes = changelogLines.slice(headingIndex + 1, sectionEndIndex).join("\n").trim();

// commit-and-tag-version writes the heading even when every commit in the range
// was chore/docs/test, so an empty section is a valid release, not a broken one.
// Publishing a tag and then refusing to publish its Release would strand it.
const bodyText =
  releaseNotes ||
  "No Features or Bug Fixes entries for this release. See CHANGELOG.md for the full history.";

if (!releaseNotes) {
  console.warn(`[warn] Changelog section for ${version} is empty; publishing a placeholder body.`);
}

fs.writeFileSync(outputFile, `${bodyText}\n`);
console.log(`[success] Wrote release notes for ${releaseTag} to ${outputFile} (${bodyText.split("\n").length} lines)`);
