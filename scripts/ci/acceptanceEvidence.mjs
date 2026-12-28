import assert from "node:assert/strict";
import { editorArchive } from "./editor-archives.mjs";

export const acceptanceEditors = ["vscode", "vscodium", "cursor"];
export const workspaceWorkload = { notes: 20_000, images: 4_200 };

const saveCases = ["LF", "CRLF"].flatMap(eol =>
  ["content", "search", "native", "save-all", "undo-redo"].map(entry => `${eol}/${entry}`));
const corpusFiles = 14;
const corpusChecksPerFile = 3;
const wheelGestures = 200;
const minimumMatchedPositions = 180;
const maxWheelErrorPx = 1;
const maxWheelProgressMs = 500;

const stages = [
  { name: "integration", script: "out/test/runTest.js", installed: false, timeoutMs: 600_000 },
  {
    name: "save-barrier", script: "test/e2e/save-barrier.e2e.mjs", timeoutMs: 600_000,
    readEvidence: readSaveBarrier, summaryField: "saveBarrier", checkSummary: checkSaveBarrier,
  },
  {
    name: "native-scroll", script: "test/e2e/native-scroll-anchor.e2e.mjs", installed: false, timeoutMs: 600_000,
    readEvidence: evidence => checkScrollResults(evidence, 93),
  },
  {
    name: "observer-controls", script: "test/e2e/wheel-observer.e2e.mjs", installed: false, timeoutMs: 300_000,
    readEvidence: evidence => checkScrollResults(evidence, 6),
  },
  {
    name: "livepreview-viewport-clock", readEvidence: readVisibleWheel,
    summaryField: "visibleWheel", checkSummary: checkVisibleWheel,
  },
  ...[
    "todo-strict", "external-update-command-map", "theme-mode", "image-index-lifecycle",
    "issue-regressions", "panel-sync-preserve-focus", "crlf-boundaries",
  ].map(name => ({ name })),
  {
    name: "corpus", script: "test/acceptance/corpus-session.mjs", timeoutMs: 3_600_000,
    readEvidence: readCorpus, summaryField: "corpus", checkSummary: checkCorpus,
  },
  {
    name: "workspace", script: "test/acceptance/workspace-registered.mjs", timeoutMs: 1_800_000,
    outputDirectory: "workspace-stress",
    readEvidence: readWorkspace, summaryField: "workspace", checkSummary: checkWorkspace,
  },
].map(stage => ({
  script: `test/acceptance/${stage.name}.e2e.mjs`,
  installed: true,
  timeoutMs: 900_000,
  outputDirectory: stage.name,
  ...stage,
}));

const stagePlan = stages.map(({ readEvidence, summaryField, checkSummary, ...execution }) => execution);

function checkStageExit(stage) {
  assert.equal(stage.exitCode, 0, `${stage.name} failed; inspect the full runner.log`);
}

export function validateStageEvidence(record, vsixSha256, evidence) {
  checkStageExit(record);
  const stage = stages.find(stage => stage.name === record.name);
  assert(stage, `Unknown acceptance stage: ${record.name}`);
  if (stage.installed) {
    assert.equal(evidence.readJson("installed-candidate.json").vsixSha256, vsixSha256,
      `${stage.name}: installed VSIX digest mismatch`);
  }
  const summary = stage.readEvidence?.(evidence);
  if (!stage.summaryField) return {};
  stage.checkSummary(summary);
  return { [stage.summaryField]: summary };
}

function readSaveBarrier({ readJson }) {
  const raw = readJson("save-barrier.json");
  assert.equal(raw.passed, true, "Save barrier must pass");
  assert.deepEqual(raw.records.map(record => `${record.eol}/${record.entry}`), saveCases);
  assert(raw.records.every(record => record.passed === true), "All Save barrier cases must pass");
  assert.deepEqual(raw.errors, []);
  return { cases: raw.records.length, hostDiagnostics: raw.hostDiagnostics ?? [] };
}

function checkSaveBarrier(summary) {
  assert.equal(summary?.cases, saveCases.length, "Save barrier case count");
}

function checkScrollResults({ readJson }, count) {
  const { results, pageErrors } = readJson("results/results.json");
  assert.equal(results.length, count, "Scroll result count");
  assert(results.every(result => result.pass === true), "All scroll results must pass");
  assert.deepEqual(pageErrors, []);
}

function readVisibleWheel({ logText }) {
  const prefix = "VISIBLE_WHEEL_DISPLACEMENT ";
  const records = logText.split("\n").filter(line => line.startsWith(prefix));
  assert.equal(records.length, 1, "Expected exactly one visible wheel record");
  const result = JSON.parse(records[0].slice(prefix.length));
  assert(Number.isInteger(result?.matchedPositions) && result.matchedPositions >= minimumMatchedPositions,
    `Visible wheel requires at least ${minimumMatchedPositions} matched positions`);
  return result;
}

function checkVisibleWheel(summary) {
  assert.equal(summary?.gestures, wheelGestures, "Visible wheel gesture count");
  assert(Number.isFinite(summary.maxErrorPx) && summary.maxErrorPx >= 0 && summary.maxErrorPx <= maxWheelErrorPx,
    `Visible wheel position error must be at most ${maxWheelErrorPx} px`);
  assert(
    Number.isFinite(summary.maxBrowserProgressMs) && summary.maxBrowserProgressMs >= 0 &&
      summary.maxBrowserProgressMs <= maxWheelProgressMs,
    `Visible wheel browser progress latency must be at most ${maxWheelProgressMs} ms`,
  );
}

function readCorpus({ readJson, fingerprint }) {
  const raw = readJson("corpus-summary.json");
  assert.equal(raw.passed, true, "Corpus must pass");
  assert.equal(raw.results.length, corpusFiles, "Corpus file count");
  assert.equal(raw.cleanup.appCloseState, "closed");
  assert.equal(raw.cleanup.ownedProcessTerminated, true);
  assert.deepEqual(raw.runtimeErrors, []);
  assert.deepEqual(raw.finalizationErrors, []);
  let editSaveChecks = 0;
  for (const item of raw.results) {
    assert.equal(item.passed, true, "Each corpus file must pass");
    assert.equal(item.tabsClosed, true);
    assert.equal(item.records.length, corpusChecksPerFile);
    assert.deepEqual(item.errors, []);
    assert.deepEqual(item.pageErrors, []);
    for (const check of item.records) {
      assert.equal(check.passed, true);
      assert.match(check.expectedDiskHash, /^[a-f0-9]{64}$/, "Corpus check must report its expected disk digest");
      assert.equal(check.diskHash, check.expectedDiskHash, "Corpus edit/save disk digest mismatch");
      editSaveChecks++;
    }
    const { finalFile, sha256, bytes } = item.evidence;
    const actual = fingerprint(finalFile);
    assert.equal(actual.sha256, sha256, "Corpus final file digest mismatch");
    assert.equal(actual.bytes, bytes, "Corpus final file byte length mismatch");
  }
  return {
    files: raw.results.length, editSaveChecks, durationMs: raw.durationMs, peakWorkingSetBytes: raw.peakWorkingSetBytes,
  };
}

function checkCorpus(summary) {
  assert.equal(summary?.files, corpusFiles, "Corpus file count");
  assert.equal(summary.editSaveChecks, corpusFiles * corpusChecksPerFile, "Corpus edit/save check count");
}

function readWorkspace({ readJson }) {
  const raw = readJson("workspace-stress.json");
  assert.equal(raw.passed, true, "Workspace stress must pass");
  assert.deepEqual(raw.writerErrors, []);
  assert.equal(raw.cleanup.writerOk, true);
  assert.equal(raw.cleanup.ownedProcessTerminated, true);
  return {
    notes: raw.notes, images: raw.images, writerOperations: raw.tempFilesCreatedAndDeleted, durationMs: raw.durationMs,
  };
}

function checkWorkspace(summary) {
  assert.equal(summary?.notes, workspaceWorkload.notes, "Workspace note count");
  assert.equal(summary.images, workspaceWorkload.images, "Workspace image count");
  assert(Number.isInteger(summary.writerOperations) && summary.writerOperations > 0,
    "Workspace stress requires positive writer activity");
}

export function checkInteractiveDesktop(desktop) {
  assert(
    Number.isInteger(desktop?.sessionId) && desktop.sessionId > 0 && desktop.interactive === true &&
      Number.isInteger(desktop.width) && desktop.width > 0 && Number.isInteger(desktop.height) && desktop.height > 0,
    "Windows GUI acceptance requires an interactive desktop, not service session zero",
  );
}

function startRun({ sourceCommit, vsixSha256, version, platform, arch, editor }) {
  return { desktop: undefined, sourceCommit, vsixSha256, version, platform, arch, editor, stages: [], passed: false };
}

function checkCandidateIdentity({ sourceCommit, vsixSha256 }) {
  assert(typeof sourceCommit === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sourceCommit),
    "Candidate source commit is required and must be a Git object ID");
  assert(typeof vsixSha256 === "string" && /^[a-f0-9]{64}$/i.test(vsixSha256),
    "Candidate VSIX digest is required and must be a SHA-256 digest");
}

function checkCompletedRun(report, expected) {
  assert.equal(report.diagnosticOrder, undefined, "Diagnostic ordering is not release acceptance");
  assert.equal(report.passed, true, "Run must have passed");
  assert.equal(report.platform, expected.platform, "Platform mismatch");
  assert.equal(report.arch, expected.arch, "Architecture mismatch");
  assert.equal(report.editor, expected.editor, "Editor mismatch");
  assert.equal(report.sourceCommit, expected.sourceCommit, "Candidate source commit mismatch");
  assert.equal(report.vsixSha256, expected.vsixSha256, "Candidate VSIX digest mismatch");
  if (expected.platform === "win32") checkInteractiveDesktop(report.desktop);

  assert.deepEqual(report.stages.map(stage => stage.name), stagePlan.map(stage => stage.name), "Stage order or count");
  for (const stage of report.stages) checkStageExit(stage);
  for (const stage of stages) stage.checkSummary?.(report[stage.summaryField]);
}

function completeRun(report, expected) {
  checkCandidateIdentity(expected);
  const completed = { ...report, passed: true };
  checkCompletedRun(completed, expected);
  return completed;
}

const jsonLine = value => JSON.stringify(value, null, 2) + "\n";

export function runAcceptance(expected, host) {
  const report = startRun(expected);
  const save = () => host.writeSummary(jsonLine(report));
  host.createSummary(jsonLine(report));
  try {
    host.generateCorpus();
    if (expected.platform === "win32") {
      report.desktop = host.probeDesktop();
      host.writeDesktop(report.desktop);
      checkInteractiveDesktop(report.desktop);
      save();
    }

    for (const stage of stagePlan) {
      const { name, installed } = stage;
      const result = host.executeStage({ ...stage });
      const record = {
        name, exitCode: result.status, signal: result.signal, error: result.error?.message,
        durationMs: result.durationMs, installed,
      };
      report.stages.push(record);
      save();

      const logText = result.readLog();
      host.writeOutput(logText.slice(-16_000));
      if (record.exitCode !== 0 && name === "workspace" && expected.platform === "darwin" && expected.editor === "cursor") {
        const { work } = result.readJson("workspace-stress.json");
        result.runControl("source", work);
        result.runControl("webview", work);
      }

      const fields = validateStageEvidence(record, expected.vsixSha256, {
        readJson: result.readJson, logText, fingerprint: result.fingerprint,
      });
      Object.assign(report, fields);
      save();
      const diagnostics = fields.saveBarrier?.hostDiagnostics;
      if (diagnostics?.length) host.warnDiagnostics(diagnostics.length);
    }

    const completed = completeRun(report, expected);
    const summary = jsonLine(completed);
    host.writeSummary(summary);
    host.writeOutput(summary);
    return completed;
  } catch (error) {
    report.error = String(error?.stack || error);
    try {
      save();
    } catch (writeError) {
      try {
        if (error instanceof Error) error.summaryWriteError = writeError;
      } catch {
        // Host errors can reject additional properties. Always rethrow the original failure.
      }
    }
    throw error;
  }
}

const hostedSystems = [
  { os: "ubuntu-24.04", platform: "linux", arch: "x64" },
  { os: "windows-2025", platform: "win32", arch: "x64" },
  { os: "windows-11-arm", platform: "win32", arch: "arm64" },
  { os: "macos-15", platform: "darwin", arch: "arm64" },
];

const hostedCells = hostedSystems.flatMap(system => acceptanceEditors.map(editor => ({ ...system, editor })));

export function verifyMatrix(candidate, readRunEvidence) {
  checkCandidateIdentity(candidate);
  const { sourceCommit, version, vsixSha256 } = candidate;
  const rows = hostedCells.map(cell => {
    const { os, editor, platform, arch } = cell;
    try {
      const { summaries, archiveSha256 } = readRunEvidence({ ...cell });
      assert.equal(archiveSha256, editorArchive(editor, platform, arch).sha256, "Editor archive SHA-256 mismatch");
      assert.equal(summaries.length, 1, "Expected exactly one summary");
      const [report] = summaries;
      checkCompletedRun(report, { ...cell, sourceCommit, vsixSha256 });
      return { ...cell, passed: true, corpus: report.corpus, workspace: report.workspace };
    } catch (error) {
      throw new Error(`${os}/${editor}: ${error.message}`, { cause: error });
    }
  });
  return { sourceCommit, version, vsixSha256, rows, passed: true };
}

export function releaseCandidateBasename(version) {
  const releaseVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
  assert(typeof version === "string" && releaseVersion.test(version), "Expected a release version");
  return `flintmark-${version}.vsix`;
}

export function formatCandidateChecksum({ vsix, vsixSha256 }) {
  return `${vsixSha256}  ${vsix}\n`;
}

export function verifyReleaseCandidate({ manifest, proof, sourceCommit, version, vsix, vsixSha256, checksums }) {
  checkCandidateIdentity({ sourceCommit, vsixSha256 });
  assert.equal(vsix, releaseCandidateBasename(version), "Selected VSIX basename mismatch");
  assert.equal(manifest?.sourceCommit, sourceCommit, "Manifest source commit mismatch");
  assert.equal(manifest?.version, version, "Manifest release version mismatch");
  assert.equal(manifest?.vsix, vsix, "Manifest VSIX basename mismatch");
  assert.equal(manifest?.vsixSha256, vsixSha256, "Manifest VSIX digest mismatch");
  assert.equal(proof?.sourceCommit, sourceCommit, "Proof source commit mismatch");
  assert.equal(proof?.version, version, "Proof release version mismatch");
  assert.equal(proof?.vsixSha256, vsixSha256, "Proof VSIX digest mismatch");
  assert.equal(proof.passed, true, "Matrix proof must have passed");
  assert(Array.isArray(proof.rows), "Matrix proof must contain an array of rows");
  assert.equal(proof.rows.length, hostedCells.length, "Matrix proof row count mismatch");
  for (const [index, cell] of hostedCells.entries()) {
    const { os, platform, arch, editor, passed } = proof.rows[index] ?? {};
    assert.deepEqual({ os, platform, arch, editor }, cell, `Matrix cell mismatch at row ${index + 1}`);
    assert.equal(passed, true, `Matrix row must have passed: ${os}/${editor}`);
  }
  assert.equal(checksums, formatCandidateChecksum({ vsix, vsixSha256 }),
    "Checksum asset must contain the matching VSIX entry");
  return vsix;
}

export function formatMatrixSummary(proof) {
  const { corpus, workspace } = proof.rows[0];
  return "## Full release acceptance passed\n\n" +
    `All ${proof.rows.length} platform/editor combinations passed with the same VSIX (${proof.vsixSha256}). ` +
    `Each ran ${corpus.files} corpus files and ${corpus.editSaveChecks} edit/save checks, plus ` +
    `${workspace.notes.toLocaleString("en-US")} notes and ${workspace.images.toLocaleString("en-US")} images with continuous file creation/deletion.\n`;
}
