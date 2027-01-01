import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

let failed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log("  ✓ " + name);
  } catch (error) {
    failed++;
    console.error("  ✗ " + name + "\n      " + (error as Error).stack);
  }
}

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Release Check",
  GIT_AUTHOR_EMAIL: "release-check@example.com",
  GIT_COMMITTER_NAME: "Release Check",
  GIT_COMMITTER_EMAIL: "release-check@example.com",
};

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return (result.stdout || "").trim();
}

function initRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "flintmark-release-publish-"));
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  git(cwd, ["config", "tag.gpgsign", "false"]);
  writeFileSync(join(cwd, "README"), "base\n");
  git(cwd, ["add", "README"]);
  git(cwd, ["commit", "-m", "base"]);
  return cwd;
}

function commitFile(cwd: string, name: string, body: string): string {
  writeFileSync(join(cwd, name), body);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-m", name]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

const otherCommit = "c".repeat(40);
const releaseTag = "v1.2.3";

function writeManifest(cwd: string, sourceCommit: string | null): void {
  writeFileSync(join(cwd, "manifest.json"), JSON.stringify({ sourceCommit }) + "\n");
}

function checkPublish(cwd: string, mode: "tag" | "release", tag: string, verified: string, env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [
    join(process.cwd(), "scripts/check-release-publish.mjs"),
    mode,
    tag,
    verified,
  ], { cwd, encoding: "utf8", env: { ...gitEnv, ...env } });
}

function tagRelease(cwd: string, commit: string): void {
  git(cwd, ["tag", "-a", releaseTag, commit, "-m", "Flintmark 1.2.3"]);
}

test("publish accepts a tag that still resolves to the verified checkout and the candidate source commit", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    writeManifest(cwd, commit);
    const result = checkPublish(cwd, "tag", releaseTag, commit);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${commit}\n`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish peels an annotated tag to the verified commit, not the tag object", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    const tagObject = git(cwd, ["rev-parse", `refs/tags/${releaseTag}`]);
    assert.notEqual(tagObject, commit);
    writeManifest(cwd, commit);
    const result = checkPublish(cwd, "tag", releaseTag, commit);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${commit}\n`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish follows the release tag when a branch uses the tag name", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    const branchTip = commitFile(cwd, "later.txt", "later\n");
    git(cwd, ["branch", releaseTag, branchTip]);
    writeManifest(cwd, commit);
    const accepted = checkPublish(cwd, "tag", releaseTag, commit);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stdout, `${commit}\n`);

    git(cwd, ["tag", "-d", releaseTag]);
    git(cwd, ["tag", "-a", releaseTag, branchTip, "-m", "moved"]);
    writeManifest(cwd, commit);
    const moved = checkPublish(cwd, "tag", releaseTag, commit);
    assert.notEqual(moved.status, 0);
    assert.equal(moved.stdout, "");
    assert.match(moved.stderr, new RegExp(`release tag ${releaseTag} resolves to ${branchTip}, not verified checkout ${commit}`));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish rejects a release tag that no longer resolves to the verified checkout", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    const moved = commitFile(cwd, "moved.txt", "moved\n");
    tagRelease(cwd, moved);
    writeManifest(cwd, commit);
    const result = checkPublish(cwd, "tag", releaseTag, commit);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`release tag ${releaseTag} resolves to ${moved}, not verified checkout ${commit}`));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish rejects a candidate manifest source commit that is not the verified checkout", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    writeManifest(cwd, otherCommit);
    const result = checkPublish(cwd, "tag", releaseTag, commit);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`candidate manifest source commit ${otherCommit} does not match verified checkout ${commit}`));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish rejects a tag and manifest that agree on some other commit", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    const moved = commitFile(cwd, "moved.txt", "moved\n");
    tagRelease(cwd, moved);
    writeManifest(cwd, moved);
    const result = checkPublish(cwd, "tag", releaseTag, commit);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /not verified checkout/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish rejects a symbolic verified checkout name", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    writeManifest(cwd, commit);
    const result = checkPublish(cwd, "tag", releaseTag, "HEAD");
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /verified checkout commit/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish rejects a missing release tag and a missing candidate source commit", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    writeManifest(cwd, commit);
    const missingTag = checkPublish(cwd, "tag", releaseTag, commit);
    assert.notEqual(missingTag.status, 0);
    assert.equal(missingTag.stdout, "");
    assert.match(missingTag.stderr, /does not resolve to a commit/);

    tagRelease(cwd, commit);
    writeManifest(cwd, null);
    const missingSource = checkPublish(cwd, "tag", releaseTag, commit);
    assert.notEqual(missingSource.status, 0);
    assert.equal(missingSource.stdout, "");
    assert.match(missingSource.stderr, /candidate manifest source commit is missing/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function ghPath(...entries: string[]): string {
  // Windows separates PATH with `;`. A `:` join never puts this directory on PATH.
  const current = process.env.PATH;
  return [...entries, ...(current ? [current] : [])].join(delimiter);
}

function fakeGh(targetCommitish: string | undefined, tagName = releaseTag, status = 0): string {
  const bin = mkdtempSync(join(tmpdir(), "flintmark-release-gh-"));
  const response = JSON.stringify({
    tagName,
    ...(targetCommitish === undefined ? {} : { targetCommitish }),
  });
  // Windows CreateProcess will not run a `#!/bin/sh` shim.
  const exitCode = status === 0 ? 0 : 1;
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
process.stdout.write(${JSON.stringify(response)});
process.exit(${exitCode});
`, { mode: 0o755 });
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

test("a published release must target the verified checkout, not merely reuse the tag name", () => {
  const cwd = initRepo();
  const bin = fakeGh(otherCommit);
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    writeManifest(cwd, commit);
    const result = checkPublish(cwd, "release", releaseTag, commit, { PATH: ghPath(bin) });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`published release target is ${otherCommit}, not verified checkout ${commit}`));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a published release rejects the default branch name even when that branch is the verified commit", () => {
  const cwd = initRepo();
  const bin = fakeGh("main");
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    writeManifest(cwd, commit);
    assert.equal(git(cwd, ["rev-parse", "refs/heads/main"]), commit);
    const result = checkPublish(cwd, "release", releaseTag, commit, { PATH: ghPath(bin) });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`published release target is main, not verified checkout ${commit}`));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a published release at the verified checkout is accepted", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    const bin = fakeGh(commit);
    try {
      tagRelease(cwd, commit);
      writeManifest(cwd, commit);
      const result = checkPublish(cwd, "release", releaseTag, commit, { PATH: ghPath(bin) });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `${commit}\n`);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a published release rejects a different tag name, a missing target, and an unreadable release", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    tagRelease(cwd, commit);
    writeManifest(cwd, commit);
    const cases: Array<[string, string | undefined, number, RegExp]> = [
      [fakeGh(commit, "untagged-abc123"), commit, 0, /published release tag is untagged-abc123, not v1\.2\.3/],
      [fakeGh(undefined), undefined, 0, /published release target is undefined, not verified checkout/],
      [fakeGh(commit, releaseTag, 1), commit, 1, /published release v1\.2\.3 could not be read/],
    ];
    for (const [bin, , , reason] of cases) {
      const result = checkPublish(cwd, "release", releaseTag, commit, { PATH: ghPath(bin) });
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, reason);
      rmSync(bin, { recursive: true, force: true });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a published release rejects a moved tag even when the release target is still the verified checkout", () => {
  const cwd = initRepo();
  try {
    const commit = git(cwd, ["rev-parse", "HEAD"]);
    const moved = commitFile(cwd, "moved.txt", "moved\n");
    tagRelease(cwd, moved);
    writeManifest(cwd, commit);
    const bin = fakeGh(commit);
    try {
      const result = checkPublish(cwd, "release", releaseTag, commit, { PATH: ghPath(bin) });
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, new RegExp(`release tag ${releaseTag} resolves to ${moved}, not verified checkout ${commit}`));
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function runBlock(stepName: string): string {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8").replaceAll("\r\n", "\n");
  const marker = `      - name: ${stepName}\n`;
  const start = workflow.indexOf(marker);
  assert.ok(start >= 0, `missing ${stepName}`);
  const rest = workflow.slice(start + marker.length);
  const next = rest.search(/\n {6}- /);
  const step = next === -1 ? rest : rest.slice(0, next);
  const runHeader = "        run: |\n";
  const runAt = step.indexOf(runHeader);
  assert.ok(runAt >= 0, `${stepName} has no script`);
  return step.slice(runAt + runHeader.length).split("\n").map((line) => (
    line.startsWith("          ") ? line.slice(10) : line
  )).join("\n").trim() + "\n";
}

type PublishRepo = { cwd: string; remote: string; commit: string };

function initPublishRepo(): PublishRepo {
  const remote = mkdtempSync(join(tmpdir(), "flintmark-release-origin-"));
  const cwd = initRepo();
  git(remote, ["init", "--bare", "-b", "main"]);
  const commit = git(cwd, ["rev-parse", "HEAD"]);
  tagRelease(cwd, commit);
  git(cwd, ["remote", "add", "origin", remote]);
  git(cwd, ["push", "origin", "main", releaseTag]);
  writeManifest(cwd, commit);
  writeFileSync(join(cwd, "RELEASE_NOTES.md"), "notes\n");
  writeFileSync(join(cwd, "flintmark-1.2.3.vsix"), "vsix\n");
  writeFileSync(join(cwd, "SHA256SUMS.txt"), "checksum\n");
  mkdirSync(join(cwd, "scripts"));
  writeFileSync(join(cwd, "scripts/check-release-publish.mjs"), readFileSync("scripts/check-release-publish.mjs"));
  return { cwd, remote, commit };
}

// How GitHub reports the release. record: as written. target-main: the target
// always reads back as main. untagged: create returns an untagged draft.
// retarget-on-publish: the target reads back as main once the release is public.
// Failing commands are PublishFaults, not modes.
type PublishMode = "record" | "target-main" | "untagged" | "retarget-on-publish";

function installPublishFakes(cwd: string, mode: PublishMode): string {
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GH_LOG, JSON.stringify(args) + "\\n");
const mode = process.env.GH_MODE;
function load() {
  return fs.existsSync(process.env.GH_STATE)
    ? JSON.parse(fs.readFileSync(process.env.GH_STATE, "utf8"))
    : { created: false, tagName: "", targetCommitish: "", assets: [], draft: true };
}
function save(state) { fs.writeFileSync(process.env.GH_STATE, JSON.stringify(state)); }
if (args[0] !== "release") process.exit(1);
if (args[1] === "view") {
  const state = load();
  if (!state.created) process.exit(1);
  const jsonAt = args.indexOf("--json");
  if (jsonAt >= 0) {
    const fields = args[jsonAt + 1];
    if (fields.startsWith("assets")) {
      process.stdout.write(state.assets.join("\\n") + "\\n");
      process.exit(0);
    }
    const retargeted = mode === "target-main" || (mode === "retarget-on-publish" && !state.draft);
    const target = retargeted ? "main" : state.targetCommitish;
    process.stdout.write(JSON.stringify({ tagName: state.tagName, targetCommitish: target }));
    process.exit(0);
  }
  process.exit(0);
}
if (args[1] === "create") {
  const target = args[args.indexOf("--target") + 1];
  const untagged = mode === "untagged";
  save({
    created: true,
    tagName: untagged ? "untagged-abc123" : args[2],
    targetCommitish: target,
    assets: [],
    draft: args.includes("--draft"),
  });
  const name = untagged ? "untagged-abc123" : args[2];
  process.stdout.write("https://github.com/example/flintmark/releases/tag/" + name + "\\n");
  process.exit(0);
}
if (args[1] === "upload") {
  const state = load();
  state.assets.push(...(process.env.GH_DROP_CHECKSUMS ? [args[3]] : [args[3], args[4]]));
  save(state);
  process.exit(0);
}
if (args[1] === "edit") {
  const state = load();
  const targetAt = args.indexOf("--target");
  if (targetAt >= 0) state.targetCommitish = args[targetAt + 1];
  const tagAt = args.indexOf("--tag");
  if (tagAt >= 0) state.tagName = args[tagAt + 1];
  if (args.includes("--draft=false")) state.draft = false;
  if (args.includes("--draft=true")) {
    if (process.env.GH_REDRAFT_FAILS && !state.draft) process.exit(1);
    state.draft = true;
  }
  save(state);
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(bin, "curl"), `const fs = require("fs");
fs.appendFileSync(process.env.CURL_LOG, process.argv.slice(2).join(" ") + "\\n");
process.exit(process.env.CURL_FAILS ? 22 : 0);
`, { mode: 0o755 });
  chmodSync(join(bin, "curl"), 0o755);
  return bin;
}

function installCurlDecoy(cwd: string): string {
  const decoy = join(cwd, "curl-decoy");
  mkdirSync(decoy);
  writeFileSync(join(decoy, "curl"), "#!/bin/sh\nprintf '%s\\n' 'decoy curl' >&2\nexit 1\n", { mode: 0o755 });
  chmodSync(join(decoy, "curl"), 0o755);
  return decoy;
}

// dropChecksums: only the VSIX upload lands. curlFails: no asset downloads.
// redraftFails: returning a public release to draft fails.
type PublishFaults = { dropChecksums?: boolean; curlFails?: boolean; redraftFails?: boolean };

function runPublishStep(repo: PublishRepo, mode: PublishMode, verified = repo.commit, faults: PublishFaults = {}) {
  const bin = installPublishFakes(repo.cwd, mode);
  const decoy = installCurlDecoy(repo.cwd);
  const log = join(repo.cwd, "gh.log");
  const curlLog = join(repo.cwd, "curl.log");
  const state = join(repo.cwd, "gh.json");
  writeFileSync(log, "");
  writeFileSync(curlLog, "");
  // Git Bash resolves `curl` to /usr/bin/curl before an extensionless shim, so
  // the public-download probe retried that curl and the step failed. Call the
  // Node double from this shell. The decoy is earlier on PATH and exits 1.
  // The download probe sleeps between retries; skip the waits.
  const script = `curl() { node "$FLINTMARK_CURL_SHIM" "$@"; }\nsleep() { :; }\n${runBlock("Create / update GitHub Release")}`;
  const result = spawnSync("bash", ["-c", script], {
    cwd: repo.cwd,
    encoding: "utf8",
    env: {
      ...gitEnv,
      PATH: ghPath(decoy, bin),
      RELEASE_TAG: releaseTag,
      RELEASE_VERSION: "1.2.3",
      VERIFIED_COMMIT: verified,
      VSIX: "flintmark-1.2.3.vsix",
      GITHUB_REPOSITORY: "example/flintmark",
      GH_LOG: log,
      GH_STATE: state,
      GH_MODE: mode,
      CURL_LOG: curlLog,
      FLINTMARK_CURL_SHIM: join(bin, "curl"),
      ...(faults.dropChecksums ? { GH_DROP_CHECKSUMS: "1" } : {}),
      ...(faults.curlFails ? { CURL_FAILS: "1" } : {}),
      ...(faults.redraftFails ? { GH_REDRAFT_FAILS: "1" } : {}),
    },
  });
  const commands = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  const release = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) as { draft: boolean } : undefined;
  return { result, commands, release };
}

function redraftsAfterPublish(commands: string[][]): string[][] {
  const undraftAt = commands.findIndex((args) => args.includes("--draft=false"));
  assert.ok(undraftAt >= 0, "expected the release to be published");
  return commands.slice(undraftAt + 1).filter((args) => args.includes("--draft=true"));
}

function assertRedraftAttempted(run: ReturnType<typeof runPublishStep>, reason: RegExp): void {
  const output = `${run.result.stdout}\n${run.result.stderr}`;
  assert.notEqual(run.result.status, 0, output);
  assert.match(output, reason);
  assert.deepEqual(redraftsAfterPublish(run.commands), [["release", "edit", releaseTag, "--draft=true"]]);
}

function assertReturnedToDraft(run: ReturnType<typeof runPublishStep>, reason: RegExp): void {
  assertRedraftAttempted(run, reason);
  assert.equal(run.release?.draft, true);
}

function ghCreated(commands: string[][]): boolean {
  return commands.some((args) => args[0] === "release" && (args[1] === "create" || args[1] === "edit"));
}

function assertPublicDownloads(cwd: string): void {
  const log = readFileSync(join(cwd, "curl.log"), "utf8");
  assert.equal(log.includes(`releases/download/${releaseTag}/flintmark-1.2.3.vsix`), true, log);
  assert.equal(log.includes(`releases/download/${releaseTag}/SHA256SUMS.txt`), true, log);
}

test("the release publish step publishes only at the verified checkout", () => {
  const repo = initPublishRepo();
  try {
    const { result, commands } = runPublishStep(repo, "record");
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assertPublicDownloads(repo.cwd);
    const create = commands.find((args) => args[1] === "create");
    assert.ok(create, "expected a release create");
    assert.equal(create[create.indexOf("--target") + 1], repo.commit);
    const published = commands.filter((args) => args.includes("--draft=false"));
    assert.equal(published.length, 1);
    assert.equal(published[0][published[0].indexOf("--target") + 1], repo.commit);
    const identityViews = commands.filter((args) => args[1] === "view" && String(args[args.indexOf("--json") + 1] || "").includes("targetCommitish"));
    assert.ok(identityViews.length >= 1);
    const undraftAt = commands.findIndex((args) => args.includes("--draft=false"));
    const checkedBeforePublish = commands.slice(0, undraftAt).some((args) => String(args[args.indexOf("--json") + 1] || "").includes("targetCommitish"));
    assert.equal(checkedBeforePublish, true);
    assert.deepEqual(redraftsAfterPublish(commands), []);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step returns the release to draft when the published target check fails", () => {
  const repo = initPublishRepo();
  try {
    assertReturnedToDraft(runPublishStep(repo, "retarget-on-publish"), /published release target is main/);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step returns the release to draft when a published asset is missing", () => {
  const repo = initPublishRepo();
  try {
    assertReturnedToDraft(runPublishStep(repo, "record", repo.commit, { dropChecksums: true }), /GitHub Release missing asset SHA256SUMS\.txt/);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step returns the release to draft when an asset is not publicly downloadable", () => {
  const repo = initPublishRepo();
  try {
    assertReturnedToDraft(runPublishStep(repo, "record", repo.commit, { curlFails: true }), /not publicly downloadable/);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step still fails when returning the release to draft fails", () => {
  const repo = initPublishRepo();
  try {
    const run = runPublishStep(repo, "record", repo.commit, { dropChecksums: true, redraftFails: true });
    assertRedraftAttempted(run, /could not return v1\.2\.3 to draft/);
    assert.equal(run.release?.draft, false);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step does not create a release when the tag moved off the verified checkout", () => {
  const repo = initPublishRepo();
  try {
    commitFile(repo.cwd, "later.txt", "later\n");
    git(repo.cwd, ["push", "--force", "origin", `HEAD:refs/tags/${releaseTag}`]);
    const { result, commands } = runPublishStep(repo, "record");
    assert.notEqual(result.status, 0);
    assert.equal(ghCreated(commands), false);
    assert.match(`${result.stdout}\n${result.stderr}`, /not verified checkout/);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step does not publish when the release target is only the tag name's branch", () => {
  const repo = initPublishRepo();
  try {
    const { result, commands } = runPublishStep(repo, "target-main");
    assert.notEqual(result.status, 0);
    assert.equal(commands.some((args) => args.includes("--draft=false")), false);
    assert.match(`${result.stdout}\n${result.stderr}`, /published release target is main/);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step fails when the verified checkout disagrees with a tag the manifest still names", () => {
  const repo = initPublishRepo();
  try {
    const { result, commands } = runPublishStep(repo, "record", otherCommit);
    assert.notEqual(result.status, 0);
    assert.equal(ghCreated(commands), false);
    assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(`not verified checkout ${otherCommit}`));
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the release publish step binds an untagged draft to the verified checkout before publishing", () => {
  const repo = initPublishRepo();
  try {
    const { result, commands } = runPublishStep(repo, "untagged");
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assertPublicDownloads(repo.cwd);
    const retarget = commands.find((args) => args[1] === "edit" && args[2] === "untagged-abc123");
    assert.ok(retarget, "expected the untagged draft to be bound to the release tag");
    assert.equal(retarget[retarget.indexOf("--tag") + 1], releaseTag);
    assert.equal(retarget[retarget.indexOf("--target") + 1], repo.commit);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(repo.remote, { recursive: true, force: true });
  }
});

test("the publish step uses the checkout commit the candidate verifier already accepted", () => {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  const verifyAt = workflow.indexOf("name: Verify accepted artifact and tagged source");
  const publishAt = workflow.indexOf("name: Create / update GitHub Release");
  assert.ok(verifyAt > 0 && publishAt > verifyAt);
  const verify = workflow.slice(verifyAt, publishAt);
  assert.match(verify, /node scripts\/ci\/verify-release-candidate\.mjs "\$VERSION" "\$CHECKOUT_SHA"/);
  assert.match(verify, /echo "commit=\$CHECKOUT_SHA" >> "\$GITHUB_OUTPUT"/);
  const publish = workflow.slice(publishAt);
  assert.match(publish, /VERIFIED_COMMIT: \$\{\{ steps\.accepted\.outputs\.commit \}\}/);
  const script = runBlock("Create / update GitHub Release");
  const fetchAt = script.search(/git fetch --force[^\n]*\$TAG/);
  const resolveAt = script.indexOf('node scripts/check-release-publish.mjs tag "$TAG" "$VERIFIED_COMMIT"');
  const requireAt = script.indexOf('node scripts/check-release-publish.mjs release "$TAG" "$VERIFIED_COMMIT"');
  assert.ok(fetchAt >= 0 && resolveAt > fetchAt, "publish does not re-resolve the fetched tag");
  assert.ok(requireAt > resolveAt, "publish does not require the published release target");
  assert.equal(script.includes("--json tagName --jq '.tagName'"), false);
});

if (failed > 0) {
  console.error(`\n${failed} release publish test(s) FAILED`);
  process.exit(1);
}
console.log("\nAll release publish tests passed");
