import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { delimiter, join } from "node:path";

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

function readLeader(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(160);
    const n = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, n);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Node on Windows resolves `gh` through PATHEXT and will not run an
// extensionless shim, so a later gh.exe would hide the gh bash just ran.
function launchShebang(file, leader, args) {
  const parts = leader.split(/\r?\n/, 1)[0].slice(2).trim().split(/[ \t]+/).filter(Boolean);
  if (parts[0] === "/usr/bin/env" || parts[0] === "/bin/env") parts.shift();
  const command = parts.shift();
  if (command === "node" || (command && /[/\\]node(?:\.exe)?$/.test(command))) {
    return { file: process.execPath, args: [...parts, file, ...args] };
  }
  if (process.platform !== "win32") return { file, args };
  if (command && existsSync(command)) return { file: command, args: [...parts, file, ...args] };
  return null;
}

function ghInvocation(args) {
  for (const entry of (process.env.PATH || "").split(delimiter)) {
    if (!entry) continue;
    const exact = join(entry, "gh");
    if (existsSync(exact)) {
      const leader = readLeader(exact);
      if (leader.startsWith("#!")) {
        const launched = launchShebang(exact, leader, args);
        if (launched) return launched;
      } else if (process.platform !== "win32") {
        return { file: exact, args };
      }
    }
    if (process.platform === "win32") {
      const exe = join(entry, "gh.exe");
      if (existsSync(exe)) return { file: exe, args };
    }
  }
  return { file: "gh", args };
}

// targetCommitish is the string the Release API stored. A branch name can
// point at this commit today and another tomorrow, so only the verified
// commit id is a publishable target.
function publishedRelease(tag) {
  const launch = ghInvocation(["release", "view", tag, "--json", "tagName,targetCommitish"]);
  let output;
  try {
    output = execFileSync(launch.file, launch.args, {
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
