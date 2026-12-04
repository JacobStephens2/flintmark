import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { verifyMatrix as verifyEvidenceMatrix } from "../../scripts/ci/acceptanceEvidence.mjs";
import { editorArchive } from "../../scripts/ci/editor-archives.mjs";

const verifier = resolve("scripts/ci/verify-matrix.mjs");
const candidate = { sourceCommit: "a".repeat(40), version: "1.2.3", vsixSha256: "b".repeat(64) };
type Manifest = Partial<typeof candidate>;
const systems = [
  { os: "ubuntu-24.04", platform: "linux", arch: "x64" },
  { os: "windows-2025", platform: "win32", arch: "x64" },
  { os: "windows-11-arm", platform: "win32", arch: "arm64" },
  { os: "macos-15", platform: "darwin", arch: "arm64" },
];
const cells = systems.flatMap(system => ["vscode", "vscodium", "cursor"].map(editor => ({ ...system, editor })));
const stageNames = [
  "integration", "save-barrier", "native-scroll", "observer-controls",
  "livepreview-viewport-clock", "todo-strict", "external-update-command-map", "theme-mode",
  "image-index-lifecycle", "issue-regressions", "panel-sync-preserve-focus", "crlf-boundaries",
  "corpus", "workspace",
];
const corpus = { files: 14, editSaveChecks: 42, durationMs: 80, peakWorkingSetBytes: 4_096 };
const workspace = { notes: 20_000, images: 4_200, writerOperations: 1, durationMs: 90 };

function passingSummary({ platform, arch, editor }: typeof cells[number], manifest: Manifest = candidate) {
  return {
    sourceCommit: manifest.sourceCommit,
    vsixSha256: manifest.vsixSha256,
    platform,
    arch,
    editor,
    desktop: platform === "win32" ? { sessionId: 1, interactive: true, width: 1600, height: 1200 } : undefined,
    diagnosticOrder: undefined as boolean | undefined,
    stages: stageNames.map(name => ({ name, exitCode: 0 })),
    passed: true,
    saveBarrier: { cases: 10 },
    corpus: { ...corpus },
    workspace: { ...workspace },
    visibleWheel: { gestures: 200, maxErrorPx: 1 as number | null, maxBrowserProgressMs: 500 },
  };
}

function writeJson(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}

type MatrixFixture = {
  summaryFile: (cell: typeof cells[number]) => string;
  editorFile: (cell: typeof cells[number]) => string;
  proofFile: string;
  jobSummary: string;
  verify: () => ReturnType<typeof verifyMatrix>;
};

function withMatrix(test: (fixture: MatrixFixture) => void, manifest: Manifest = candidate) {
  const root = mkdtempSync(join(tmpdir(), "flintmark-matrix-"));
  try {
    const evidence = join(root, "acceptance-evidence");
    const artifact = (cell: typeof cells[number]) => join(evidence, `acceptance-${cell.os}-${cell.editor}`);
    const summaryFile = (cell: typeof cells[number]) =>
      join(artifact(cell), "acceptance", cell.editor, "summary.json");
    const editorFile = (cell: typeof cells[number]) => join(artifact(cell), "acceptance", "editor.json");
    writeJson(join(root, "candidate", "manifest.json"), manifest);
    for (const cell of cells) {
      const { editor, platform, arch } = cell;
      const { sha256 } = editorArchive(editor, platform, arch);
      writeJson(editorFile(cell), { sha256 });
      writeJson(summaryFile(cell), passingSummary(cell, manifest));
    }
    const jobSummary = join(root, "job-summary.md");
    test({
      summaryFile,
      editorFile,
      proofFile: join(evidence, "verification.json"),
      jobSummary,
      verify: () => verifyMatrix(root, jobSummary),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function verifyMatrix(cwd: string, jobSummary: string) {
  return spawnSync(process.execPath, [verifier], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GITHUB_STEP_SUMMARY: jobSummary },
  });
}

let failed = 0;
function test(name: string, run: () => void) {
  try {
    run();
    console.log("  ✓ " + name);
  } catch (error) {
    failed++;
    console.error("  ✗ " + name + "\n      " + (error as Error).message);
  }
}

test("a complete matrix with matching editor pins writes the ordered proof and job summary", () => {
  withMatrix(({ verify, proofFile, jobSummary }) => {
    const result = verify();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(proofFile, "utf8")), {
      ...candidate,
      rows: cells.map(cell => ({ ...cell, passed: true, corpus, workspace })),
      passed: true,
    });
    assert.equal(readFileSync(jobSummary, "utf8"),
      "## Full release acceptance passed\n\n" +
      `All 12 platform/editor combinations passed with the same VSIX (${candidate.vsixSha256}). ` +
      "Each ran 14 corpus files and 42 edit/save checks, plus 20,000 notes and 4,200 images with continuous file creation/deletion.\n");
  });
});

test("a matrix can also be verified using an in-memory reader", () => {
  const summaries = new Map(cells.map(cell => [`${cell.os}/${cell.editor}`, passingSummary(cell)]));
  const proof = verifyEvidenceMatrix(candidate, ({ os, editor, platform, arch }) => ({
    summaries: [summaries.get(`${os}/${editor}`)],
    archiveSha256: editorArchive(editor, platform, arch).sha256,
  }));
  assert.deepEqual(proof.rows, cells.map(cell => ({ ...cell, passed: true, corpus, workspace })));
});

test("an in-memory reader that supplies only passing summaries cannot verify a matrix", () => {
  assert.throws(() => verifyEvidenceMatrix(candidate, cell => [passingSummary(cell)]),
    /Editor archive SHA-256 mismatch/);
});

test("matching omissions of both candidate identities cannot verify an in-memory matrix", () => {
  const incompleteManifest = { version: "1.2.3" };
  assert.throws(() => verifyEvidenceMatrix(incompleteManifest, cell => ({
    summaries: [passingSummary(cell, incompleteManifest)],
    archiveSha256: editorArchive(cell.editor, cell.platform, cell.arch).sha256,
  })), /Candidate source commit is required/);
});

type Summary = ReturnType<typeof passingSummary>;
const rejectedSummaries: Array<[string, (summary: Summary) => void, RegExp]> = [
  ["a failed run", summary => { summary.passed = false; }, /Run must have passed/],
  ["diagnostic ordering", summary => { summary.diagnosticOrder = true; }, /Diagnostic ordering/],
  ["the wrong platform", summary => { summary.platform = "linux"; }, /Platform mismatch/],
  ["the wrong architecture", summary => { summary.arch = "arm64"; }, /Architecture mismatch/],
  ["the wrong editor", summary => { summary.editor = "cursor"; }, /Editor mismatch/],
  ["a stale source commit", summary => { summary.sourceCommit = "c".repeat(40); }, /Candidate source commit mismatch/],
  ["the wrong VSIX digest", summary => { summary.vsixSha256 = "c".repeat(64); }, /Candidate VSIX digest mismatch/],
  ["a missing Windows desktop", summary => { summary.desktop = undefined; }, /requires an interactive desktop/],
  ["a non-interactive Windows session", summary => { summary.desktop!.interactive = false; }, /requires an interactive desktop/],
  ["service session zero", summary => { summary.desktop!.sessionId = 0; }, /requires an interactive desktop/],
  ["a missing stage", summary => { summary.stages.pop(); }, /Stage order or count/],
  ["misordered stages", summary => { summary.stages.reverse(); }, /Stage order or count/],
  ["a failed stage", summary => { summary.stages[0].exitCode = 1; }, /integration failed/],
  ["an incomplete Save barrier", summary => { summary.saveBarrier.cases = 9; }, /Save barrier case count/],
  ["an incomplete corpus", summary => { summary.corpus.editSaveChecks = 41; }, /Corpus edit\/save check count/],
  ["a mis-sized workspace", summary => { summary.workspace.images = 4_199; }, /Workspace image count/],
  ["an idle workspace", summary => { summary.workspace.writerOperations = 0; }, /positive writer activity/],
  ["a null wheel measurement", summary => { summary.visibleWheel.maxErrorPx = null; }, /position error/],
  ["excess wheel position error", summary => { summary.visibleWheel.maxErrorPx = 1.01; }, /position error/],
  ["excess wheel latency", summary => { summary.visibleWheel.maxBrowserProgressMs = 501; }, /progress latency/],
];

function assertRejected(fixture: MatrixFixture, reason: RegExp) {
  const result = fixture.verify();
  assert.equal(result.status, 1, "expected the CLI to reject the evidence");
  assert.match(result.stderr, reason);
  assert.equal(existsSync(fixture.proofFile), false);
  assert.equal(existsSync(fixture.jobSummary), false);
}

for (const [name, mutate, reason] of rejectedSummaries) {
  test(`${name} cannot produce a passing proof`, () => {
    withMatrix(fixture => {
      const cell = cells[3]; // Windows x64, VS Code
      const summary = passingSummary(cell);
      mutate(summary);
      writeJson(fixture.summaryFile(cell), summary);
      assertRejected(fixture, reason);
    });
  });
}

test("a missing summary cannot produce a passing proof", () => {
  withMatrix(fixture => {
    rmSync(fixture.summaryFile(cells[cells.length - 1]));
    assertRejected(fixture, /macos-15\/cursor: Expected exactly one summary/);
  });
});

test("duplicate summaries cannot produce a passing proof", () => {
  withMatrix(fixture => {
    const cell = cells[0];
    writeJson(join(dirname(fixture.summaryFile(cell)), "duplicate", "summary.json"), passingSummary(cell));
    assertRejected(fixture, /ubuntu-24\.04\/vscode: Expected exactly one summary/);
  });
});

test("an editor archive digest that differs from the pin cannot produce a passing proof", () => {
  withMatrix(fixture => {
    const { sha256 } = editorArchive("vscodium", "win32", "arm64");
    writeJson(fixture.editorFile(cells[4]), { sha256 });
    assertRejected(fixture, /windows-2025\/vscodium: Editor archive SHA-256 mismatch/);
  });
});

test("missing editor archive evidence cannot produce a passing proof", () => {
  withMatrix(fixture => {
    rmSync(fixture.editorFile(cells[0]));
    assertRejected(fixture, /ubuntu-24\.04\/vscode: .*editor\.json/);
  });
});

test("a missing candidate digest in both manifest and summaries cannot produce a passing proof", () => {
  const manifest = { sourceCommit: candidate.sourceCommit, version: candidate.version };
  withMatrix(fixture => assertRejected(fixture, /Candidate VSIX digest is required/), manifest);
});

test("a missing candidate source in both manifest and summaries cannot produce a passing proof", () => {
  const manifest = { vsixSha256: candidate.vsixSha256, version: candidate.version };
  withMatrix(fixture => assertRejected(fixture, /Candidate source commit is required/), manifest);
});

if (failed) process.exitCode = 1;
