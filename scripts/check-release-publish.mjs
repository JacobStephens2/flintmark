import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Caller fetches refs/tags/<tag> first. The full tag ref avoids a same-named
// branch, and ^{commit} peels an annotated tag to the commit acceptance verified.
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

function git(args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveTagCommit(tag) {
  if (!/^[0-9A-Za-z._+-]+$/.test(tag)) fail(`release tag ${tag} is not a single ref name`);
  try {
    return git(["rev-parse", "--verify", "--end-of-options", `refs/tags/${tag}^{commit}`]).trim();
  } catch {
    fail(`release tag ${tag} does not resolve to a commit`);
  }
}

function manifestSourceCommit() {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
  } catch {
    fail("candidate manifest is not readable");
  }
  const sourceCommit = manifest?.sourceCommit;
  if (typeof sourceCommit !== "string" || !commitId.test(sourceCommit)) {
    fail("candidate manifest source commit is missing");
  }
  return sourceCommit;
}

function acceptedCommit(tag, verified) {
  if (typeof verified !== "string" || !commitId.test(verified)) {
    fail("verified checkout commit must be the recorded commit id");
  }
  const tagCommit = resolveTagCommit(tag);
  const sourceCommit = manifestSourceCommit();
  if (tagCommit !== verified) {
    fail(`release tag ${tag} resolves to ${tagCommit}, not verified checkout ${verified}`);
  }
  if (sourceCommit !== verified) {
    fail(`candidate manifest source commit ${sourceCommit} does not match verified checkout ${verified}`);
  }
  return verified;
}

// targetCommitish is the string the Release API stored. A branch name can
// point at this commit today and another tomorrow, so only the verified
// commit id is a publishable target.
function publishedRelease(tag) {
  let output;
  try {
    output = execFileSync("gh", ["release", "view", tag, "--json", "tagName,targetCommitish"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    fail(`published release ${tag} could not be read`);
  }
  try {
    return JSON.parse(output);
  } catch {
    fail(`published release ${tag} could not be read`);
  }
}

const [mode, tag, verified] = process.argv.slice(2);
if (process.argv.length !== 5 || (mode !== "tag" && mode !== "release")) {
  fail("Usage: node scripts/check-release-publish.mjs <tag|release> <release-tag> <verified-checkout-commit>");
}

const commit = acceptedCommit(tag, verified);
if (mode === "release") {
  const release = publishedRelease(tag);
  if (release?.tagName !== tag) {
    fail(`published release tag is ${release?.tagName}, not ${tag}`);
  }
  if (release?.targetCommitish !== commit) {
    fail(`published release target is ${release?.targetCommitish}, not verified checkout ${commit}`);
  }
}
console.log(commit);
