import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { verifyMatrix as verifyEvidenceMatrix } from "../../scripts/ci/acceptanceEvidence.mjs";
import { editorArchive } from "../../scripts/ci/editor-archives.mjs";

const verifier = resolve("scripts/ci/verify-matrix.mjs");
const publicationVerifier = resolve("scripts/ci/verify-release-candidate.mjs");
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
  root: string;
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
      root,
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

const releaseVsix = "flintmark-1.2.3.vsix";
const releaseProofFile = "acceptance-proof/verification.json";
const releaseBytes = Buffer.from("synthetic release candidate");
const releaseManifest = {
  ...candidate,
  vsix: releaseVsix,
  vsixSha256: createHash("sha256").update(releaseBytes).digest("hex"),
};
const releaseChecksum = `${releaseManifest.vsixSha256}  ${releaseVsix}\n`;

function withReleaseCandidate(test: (root: string) => void) {
  withMatrix(({ root, proofFile, verify }) => {
    const result = verify();
    assert.equal(result.status, 0, result.stderr);
    const downloadedProof = join(root, releaseProofFile);
    mkdirSync(dirname(downloadedProof));
    copyFileSync(proofFile, downloadedProof);
    writeJson(join(root, "manifest.json"), releaseManifest);
    writeFileSync(join(root, "SHA256SUMS.txt"), releaseChecksum);
    writeFileSync(join(root, releaseVsix), releaseBytes);
    test(root);
  }, releaseManifest);
}

function verifyPublication(cwd: string, args = [candidate.version, candidate.sourceCommit]) {
  return spawnSync(process.execPath, [publicationVerifier, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function assertPublicationRejected(root: string, reason: RegExp, args?: string[]) {
  const result = verifyPublication(root, args);
  assert.equal(result.status, 1, "expected the publication command to reject the candidate");
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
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

test("the publication command prints only the accepted VSIX basename", () => {
  withReleaseCandidate(root => {
    writeFileSync(join(root, "flintmark-1.2.2.vsix"), "unrelated candidate");
    const result = verifyPublication(root);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${releaseVsix}\n`);
  });
});

const wrongCommit = "c".repeat(40);
const wrongDigest = "d".repeat(64);
const rejectedIdentityFields: Array<[string, string, string, RegExp]> = [
  ["manifest.json", "sourceCommit", wrongCommit, /Manifest source commit mismatch/],
  ["manifest.json", "version", "1.2.2", /Manifest release version mismatch/],
  ["manifest.json", "vsix", "flintmark-1.2.2.vsix", /Manifest VSIX basename mismatch/],
  ["manifest.json", "vsixSha256", wrongDigest, /Manifest VSIX digest mismatch/],
  [releaseProofFile, "sourceCommit", wrongCommit, /Proof source commit mismatch/],
  [releaseProofFile, "version", "1.2.2", /Proof release version mismatch/],
  [releaseProofFile, "vsixSha256", wrongDigest, /Proof VSIX digest mismatch/],
];

for (const [name, field, wrongValue, reason] of rejectedIdentityFields) {
  for (const [failure, value] of [["missing", undefined], ["mismatched", wrongValue]] as const) {
    test(`publication rejects a ${failure} ${field} in ${name}`, () => {
      withReleaseCandidate(root => {
        const file = join(root, name);
        const contents = JSON.parse(readFileSync(file, "utf8"));
        writeJson(file, { ...contents, [field]: value });
        assertPublicationRejected(root, reason);
      });
    });
  }
}

test("publication rejects a matching manifest and proof from a different checkout", () => {
  withReleaseCandidate(root => {
    assertPublicationRejected(root, /Manifest source commit mismatch/, [candidate.version, wrongCommit]);
  });
});

test("publication rejects a missing checkout commit argument", () => {
  withReleaseCandidate(root => {
    assertPublicationRejected(root, /Usage:/, [candidate.version]);
  });
});

test("publication rejects a version that cannot identify a release basename", () => {
  withReleaseCandidate(root => {
    assertPublicationRejected(root, /Expected a release version/, ["../1.2.3", candidate.sourceCommit]);
  });
});

type ReleaseProof = Manifest & { passed?: boolean; rows: Array<typeof cells[number] & { passed?: boolean }> };
const rejectedProofs: Array<[string, (proof: ReleaseProof) => void, RegExp]> = [
  ["a failed proof", proof => { proof.passed = false; }, /Matrix proof must have passed/],
  ["a missing proof verdict", proof => { delete proof.passed; }, /Matrix proof must have passed/],
  ["a failed row", proof => { proof.rows[0].passed = false; }, /Matrix row must have passed/],
  ["a missing row verdict", proof => { delete proof.rows[0].passed; }, /Matrix row must have passed/],
  ["a missing row", proof => { proof.rows.pop(); }, /Matrix proof row count/],
  ["an extra row", proof => { proof.rows.push(proof.rows[0]); }, /Matrix proof row count/],
  ["a duplicate row replacing another", proof => { proof.rows[0] = proof.rows[1]; }, /Matrix cell mismatch/],
  ["reordered rows", proof => { proof.rows.reverse(); }, /Matrix cell mismatch/],
  ["the wrong OS", proof => { proof.rows[0].os = "macos-15"; }, /Matrix cell mismatch/],
  ["the wrong platform", proof => { proof.rows[0].platform = "darwin"; }, /Matrix cell mismatch/],
  ["the wrong architecture", proof => { proof.rows[0].arch = "arm64"; }, /Matrix cell mismatch/],
  ["the wrong editor", proof => { proof.rows[0].editor = "unknown"; }, /Matrix cell mismatch/],
];

for (const [name, mutate, reason] of rejectedProofs) {
  test(`publication rejects a matrix with ${name}`, () => {
    withReleaseCandidate(root => {
      const file = join(root, releaseProofFile);
      const proof: ReleaseProof = JSON.parse(readFileSync(file, "utf8"));
      mutate(proof);
      writeJson(file, proof);
      assertPublicationRejected(root, reason);
    });
  });
}

for (const file of ["manifest.json", releaseProofFile, releaseVsix, "SHA256SUMS.txt"]) {
  test(`publication rejects a missing ${file}`, () => {
    withReleaseCandidate(root => {
      rmSync(join(root, file));
      assertPublicationRejected(root, /ENOENT/);
    });
  });
}

test("publication rejects a VSIX whose measured digest changed", () => {
  withReleaseCandidate(root => {
    writeFileSync(join(root, releaseVsix), "different candidate bytes");
    assertPublicationRejected(root, /Manifest VSIX digest mismatch/);
  });
});

const rejectedChecksums = [
  ["a different basename", `${releaseManifest.vsixSha256}  flintmark-1.2.2.vsix\n`],
  ["a different digest", `${wrongDigest}  ${releaseVsix}\n`],
  ["an extra entry", releaseChecksum.repeat(2)],
];

for (const [reason, checksum] of rejectedChecksums) {
  test(`publication rejects a checksum asset with ${reason}`, () => {
    withReleaseCandidate(root => {
      writeFileSync(join(root, "SHA256SUMS.txt"), checksum);
      assertPublicationRejected(root, /Checksum asset must contain the matching VSIX entry/);
    });
  });
}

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
