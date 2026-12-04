import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editorArchive } from "../../scripts/ci/editor-archives.mjs";

const workflow = readFileSync(".github/workflows/ci.yml", "utf8").replaceAll("\r\n", "\n");

let failed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log("  ✓ " + name);
  } catch (error) {
    failed++;
    console.error("  ✗ " + name + "\n      " + (error as Error).message);
  }
}

test("an E2E retry is visibly distinguished from a clean first-pass", () => {
  assert.equal(
    workflow.includes("npm run test:e2e || npm run test:e2e"),
    false,
    "silent A || A retry must not return"
  );
  assert.match(workflow, /::warning[^\n]*E2E/i);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/);
});

function installScript() {
  const script = workflow.match(/      - name: Download and verify VSCodium\n        run: \|\n((?: {10}.*\n)+)/)?.[1];
  assert(script, "expected a step for the pinned VSCodium archive");
  return script;
}

test("CI pins the VSCodium release asset and its matching SHA-256", () => {
  const script = installScript();
  const { url, sha256 } = editorArchive("vscodium", "linux", "x64");
  assert(script.includes("url='" + url + "'"));
  assert(script.includes("sha256='" + sha256 + "'"));
});

// The install step runs on Ubuntu and uses GNU sha256sum.
if (process.platform === "linux") {
  for (const [archive, matches] of [["abc", true], ["different", false]] as const) {
    test(matches ? "CI extracts an archive with the matching pin" : "CI stops before extraction on a digest mismatch", () => {
      const root = mkdtempSync(join(tmpdir(), "flintmark-ci-editor-"));
      try {
        const envFile = join(root, "github-env");
        const fixtureScript = installScript().replace(
          /sha256='[0-9a-f]{64}'/,
          "sha256='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'",
        );
        const fakeTools = [
          'curl() { while [ "$1" != --output ]; do shift || return 1; done; printf "%s" "$ARCHIVE_CONTENTS" > "$2"; }',
          'tar() { touch "$RUNNER_TEMP/extracted"; }',
        ].join("\n");
        const result = spawnSync("bash", ["-e", "-c", fakeTools + "\n" + fixtureScript], {
          encoding: "utf8",
          env: { ...process.env, RUNNER_TEMP: root, GITHUB_ENV: envFile, ARCHIVE_CONTENTS: archive },
        });
        assert.equal(result.status, matches ? 0 : 1, result.error?.message ?? result.stderr);
        assert.equal(existsSync(join(root, "extracted")), matches);
        assert.equal(existsSync(envFile), matches);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

if (failed > 0) {
  console.error(`\n${failed} CI workflow test(s) FAILED`);
  process.exit(1);
}
console.log("\nAll CI workflow tests passed");
