import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  acceptanceEditors,
  checkInteractiveDesktop,
  completeRun,
  stagePlan,
  startRun,
  validateStageEvidence,
  workspaceWorkload,
} from "./acceptanceEvidence.mjs";

const repo = process.cwd();
const harness = path.join(repo, "test/acceptance");
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const jsonLine = value => JSON.stringify(value, null, 2) + "\n";

function fingerprint(file) {
  const contents = fs.readFileSync(file);
  return { sha256: createHash("sha256").update(contents).digest("hex"), bytes: contents.length };
}

const candidateFile = path.resolve(process.env.FLINTMARK_CANDIDATE_MANIFEST || "candidate/manifest.json");
const candidate = readJson(candidateFile);
const vsix = path.join(path.dirname(candidateFile), candidate.vsix);
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
assert.equal(fingerprint(vsix).sha256, candidate.vsixSha256);
assert.equal(candidate.sourceCommit, sourceCommit, "Candidate and tests must use the same source");
assert(process.env.VSCODE_BIN, "VSCODE_BIN is required");
const editor = process.env.FLINTMARK_EDITOR;
assert(acceptanceEditors.includes(editor));

const root = path.resolve("out/acceptance", editor);
fs.mkdirSync(root, { recursive: true });
const summaryFile = path.join(root, "summary.json");
assert(!fs.existsSync(summaryFile), "Preserve earlier evidence");
const common = {
  ...process.env,
  FLINTMARK_REPO: repo,
  FLINTMARK_DEPS: repo,
  FLINTMARK_READY_GATE: "1",
  FLINTMARK_READY_HELPERS: harness,
  FLINTMARK_VSIX: vsix,
  FLINTMARK_CANDIDATE_MANIFEST: candidateFile,
  FLINTMARK_CORPUS: path.resolve("out/acceptance-corpus"),
  FLINTMARK_STRESS_FILES: String(workspaceWorkload.notes),
  FLINTMARK_STRESS_IMAGES: String(workspaceWorkload.images),
  FLINTMARK_STRESS_NOISE: "1",
};
// PowerShell 7's module path is incompatible with nested Windows PowerShell 5.
if (process.platform === "win32") {
  for (const key of Object.keys(common)) {
    if (key.toLowerCase() === "psmodulepath") delete common[key];
  }
}

function probeDesktop() {
  const script = "Add-Type -AssemblyName System.Windows.Forms;[pscustomobject]@{sessionId=(Get-Process -Id $PID).SessionId;interactive=[Environment]::UserInteractive;width=[System.Windows.Forms.SystemInformation]::VirtualScreen.Width;height=[System.Windows.Forms.SystemInformation]::VirtualScreen.Height}|ConvertTo-Json -Compress";
  return JSON.parse(execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { env: common, encoding: "utf8", timeout: 30_000 }).trim());
}

function runLogged(args, env, log, timeout) {
  const fd = fs.openSync(log, "wx");
  try {
    return spawnSync(process.execPath, args, { cwd: repo, env, stdio: ["ignore", fd, fd], timeout, killSignal: "SIGKILL" });
  } finally {
    fs.closeSync(fd);
  }
}

function runWorkspaceControls(out) {
  const failure = readJson(path.join(out, "workspace-stress.json"));
  for (const mode of ["source", "webview"]) {
    const controlOut = path.join(out, "native-control", mode);
    fs.mkdirSync(controlOut, { recursive: true });
    runLogged([path.join(harness, "native-workspace-control.mjs")], {
      ...common,
      FLINTMARK_OUT: controlOut,
      FLINTMARK_NATIVE_CONTROL_WORK: failure.work,
      FLINTMARK_NATIVE_CONTROL_MODE: mode,
    }, path.join(controlOut, "runner.log"), 240_000);
  }
}

const expected = { platform: process.platform, arch: process.arch, editor, sourceCommit, vsixSha256: candidate.vsixSha256 };
const report = startRun({ ...expected, version: candidate.version });
const save = () => fs.writeFileSync(summaryFile, jsonLine(report));
fs.writeFileSync(summaryFile, jsonLine(report), { flag: "wx" });
try {
  execFileSync(process.execPath, [path.join(harness, "generate-corpus.mjs")], { env: common, stdio: "inherit" });
  if (process.platform === "win32") {
    report.desktop = probeDesktop();
    fs.writeFileSync(path.join(root, "desktop.json"), jsonLine(report.desktop));
    checkInteractiveDesktop(report.desktop);
    save();
  }

  for (const { name, script, installed, timeoutMs, outputDirectory } of stagePlan) {
    const out = path.join(root, outputDirectory);
    fs.mkdirSync(out, { recursive: true });
    const log = path.join(out, "runner.log");
    const env = {
      ...common,
      FLINTMARK_OUT: out,
      FLINTMARK_TRIAGE_OUT: path.join(out, "diagnostics"),
      FLINTMARK_ANCHOR_RESULTS: path.join(out, "results"),
      FLINTMARK_OBSERVER_RESULTS: path.join(out, "results"),
    };
    const args = installed
      ? ["--require", path.join(harness, "readiness.cjs"), "--require", path.join(harness, "installed-candidate.cjs")]
      : [];
    args.push(path.resolve(script));
    const started = performance.now();
    console.log(`Starting ${editor}/${name}`);
    const result = runLogged(args, env, log, timeoutMs);
    const record = {
      name, exitCode: result.status, signal: result.signal, error: result.error?.message,
      durationMs: performance.now() - started, installed,
    };
    report.stages.push(record);
    save();

    const logText = fs.readFileSync(log, "utf8");
    process.stdout.write(logText.slice(-16_000));
    if (record.exitCode !== 0 && name === "workspace" && process.platform === "darwin" && editor === "cursor") {
      runWorkspaceControls(out);
    }

    const fields = validateStageEvidence(record, expected.vsixSha256, {
      readJson: file => readJson(path.join(out, file)),
      logText,
      fingerprint,
    });
    Object.assign(report, fields);
    save();
    const diagnostics = fields.saveBarrier?.hostDiagnostics;
    if (diagnostics?.length) {
      console.warn("Known Cursor CRLF diff-worker diagnostics (also reproduced without Flintmark):", diagnostics.length);
    }
  }

  const completed = jsonLine(completeRun(report, expected));
  fs.writeFileSync(summaryFile, completed);
  process.stdout.write(completed);
} catch (error) {
  report.error = String(error.stack || error);
  save();
  throw error;
}
