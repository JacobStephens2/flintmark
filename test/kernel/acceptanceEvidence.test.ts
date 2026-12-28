import assert from "node:assert/strict";
import {
  checkInteractiveDesktop, runAcceptance, validateStageEvidence, verifyMatrix,
} from "../../scripts/ci/acceptanceEvidence.mjs";
import { editorArchive } from "../../scripts/ci/editor-archives.mjs";

const digest = "a".repeat(64);

type RawEvidence = {
  exitCode?: number | null;
  files?: Record<string, unknown>;
  logText?: string;
  fingerprint?: (file: string) => { sha256: string; bytes: number };
};

function validate(name: string, { exitCode = 0, files = {}, logText = "", fingerprint }: RawEvidence = {}) {
  return validateStageEvidence({ name, exitCode }, digest, {
    readJson(file: string) {
      assert(Object.hasOwn(files, file), `Missing evidence file ${file}`);
      return files[file];
    },
    logText,
    fingerprint: fingerprint ?? (() => assert.fail("Unexpected file fingerprint request")),
  });
}

const installed = { "installed-candidate.json": { vsixSha256: digest } };
const expectedStages = [
  ["integration", "out/test/runTest.js", false, 600_000, "integration"],
  ["save-barrier", "test/e2e/save-barrier.e2e.mjs", true, 600_000, "save-barrier"],
  ["native-scroll", "test/e2e/native-scroll-anchor.e2e.mjs", false, 600_000, "native-scroll"],
  ["observer-controls", "test/e2e/wheel-observer.e2e.mjs", false, 300_000, "observer-controls"],
  ["livepreview-viewport-clock", "test/acceptance/livepreview-viewport-clock.e2e.mjs", true, 900_000, "livepreview-viewport-clock"],
  ["todo-strict", "test/acceptance/todo-strict.e2e.mjs", true, 900_000, "todo-strict"],
  ["external-update-command-map", "test/acceptance/external-update-command-map.e2e.mjs", true, 900_000, "external-update-command-map"],
  ["theme-mode", "test/acceptance/theme-mode.e2e.mjs", true, 900_000, "theme-mode"],
  ["image-index-lifecycle", "test/acceptance/image-index-lifecycle.e2e.mjs", true, 900_000, "image-index-lifecycle"],
  ["issue-regressions", "test/acceptance/issue-regressions.e2e.mjs", true, 900_000, "issue-regressions"],
  ["panel-sync-preserve-focus", "test/acceptance/panel-sync-preserve-focus.e2e.mjs", true, 900_000, "panel-sync-preserve-focus"],
  ["crlf-boundaries", "test/acceptance/crlf-boundaries.e2e.mjs", true, 900_000, "crlf-boundaries"],
  ["corpus", "test/acceptance/corpus-session.mjs", true, 3_600_000, "corpus"],
  ["workspace", "test/acceptance/workspace-registered.mjs", true, 1_800_000, "workspace-stress"],
] as const;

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

test("failed or interrupted stages cannot pass even if installed evidence is unavailable", () => {
  for (const exitCode of [1, null]) {
    assert.throws(() => validate("todo-strict", { exitCode }), /todo-strict failed/);
  }
});

test("only installed stages require the expected VSIX digest", () => {
  assert.deepEqual(validate("integration"), {});
  assert.deepEqual(validate("todo-strict", { files: installed }), {});
  assert.throws(() => validate("todo-strict"), /Missing evidence file installed-candidate.json/);
  assert.throws(() => validate("todo-strict", {
    files: { "installed-candidate.json": { vsixSha256: "b".repeat(64) } },
  }), /installed VSIX digest mismatch/);
});

function rawSaveBarrier() {
  return {
    passed: true,
    errors: [] as string[],
    hostDiagnostics: [{ activeCase: "CRLF/native", detail: "Cursor diff worker" }],
    records: [
      "LF/content", "LF/search", "LF/native", "LF/save-all", "LF/undo-redo",
      "CRLF/content", "CRLF/search", "CRLF/native", "CRLF/save-all", "CRLF/undo-redo",
    ].map(value => {
      const [eol, entry] = value.split("/");
      return { eol, entry, passed: true };
    }),
  };
}

test("ordered Save barrier results retain known host diagnostics", () => {
  const raw = rawSaveBarrier();
  assert.deepEqual(validate("save-barrier", { files: { ...installed, "save-barrier.json": raw } }), {
    saveBarrier: { cases: 10, hostDiagnostics: raw.hostDiagnostics },
  });
  assert.throws(() => validate("save-barrier", { files: installed }), /Missing evidence file save-barrier.json/);
});

test("Save barrier results reject failures, errors and cases in the wrong order", () => {
  const mutations: Array<(raw: ReturnType<typeof rawSaveBarrier>) => void> = [
    raw => { raw.passed = false; },
    raw => { raw.records[4].passed = false; },
    raw => { raw.errors.push("page error"); },
    raw => { raw.records.reverse(); },
    raw => { raw.records.pop(); },
  ];
  for (const mutate of mutations) {
    const raw = rawSaveBarrier();
    mutate(raw);
    assert.throws(() => validate("save-barrier", { files: { ...installed, "save-barrier.json": raw } }));
  }
});

for (const [name, count] of [["native-scroll", 93], ["observer-controls", 6]] as const) {
  test(`${name} requires ${count} passing results and no page errors`, () => {
    const results = Array.from({ length: count }, () => ({ pass: true }));
    const check = (raw: { results: typeof results; pageErrors: string[] }) =>
      validate(name, { files: { "results/results.json": raw } });
    assert.deepEqual(check({ results, pageErrors: [] }), {});
    assert.throws(() => check({ results: results.slice(1), pageErrors: [] }), /Scroll result count/);
    assert.throws(() => check({ results, pageErrors: ["page error"] }));
    results[0].pass = false;
    assert.throws(() => check({ results, pageErrors: [] }), /scroll results must pass/);
  });
}

const wheel = { gestures: 200, matchedPositions: 180, maxErrorPx: 1, maxBrowserProgressMs: 500 };
const wheelLog = (measurements: object) => `VISIBLE_WHEEL_DISPLACEMENT ${JSON.stringify(measurements)}`;

test("a single wheel record passes at the measurement limits", () => {
  assert.deepEqual(validate("livepreview-viewport-clock", {
    files: installed, logText: "other output\r\n" + wheelLog(wheel) + "\r\n",
  }), { visibleWheel: wheel });
});

test("missing, duplicate, invalid or out-of-limit wheel measurements fail", () => {
  const check = (logText: string) => validate("livepreview-viewport-clock", { files: installed, logText });
  for (const log of ["", wheelLog(wheel) + "\n" + wheelLog(wheel)]) {
    assert.throws(() => check(log), /exactly one visible wheel record/);
  }
  assert.throws(() => check("VISIBLE_WHEEL_DISPLACEMENT {"), SyntaxError);
  for (const [measurement, value, error] of [
    ["gestures", 199, /gesture count/],
    ["matchedPositions", 179, /matched positions/],
    ["maxErrorPx", 1.01, /position error/],
    ["maxBrowserProgressMs", 501, /progress latency/],
  ] as const) {
    assert.throws(() => check(wheelLog({ ...wheel, [measurement]: value })), error);
  }
});

function rawCorpus() {
  const sha256 = "c".repeat(64);
  return {
    passed: true,
    cleanup: { appCloseState: "closed", ownedProcessTerminated: true },
    runtimeErrors: [] as string[],
    finalizationErrors: [] as string[],
    durationMs: 100,
    peakWorkingSetBytes: 2048,
    results: Array.from({ length: 14 }, (_, index) => ({
      passed: true,
      tabsClosed: true,
      errors: [] as string[],
      pageErrors: [] as string[],
      records: Array.from({ length: 3 }, () => ({ passed: true, diskHash: sha256, expectedDiskHash: sha256 })),
      evidence: { finalFile: `C:\\original-runner\\case-${index}.md`, sha256, bytes: 7 },
    })),
  };
}

function corpusFingerprint(file: string) {
  assert.match(file, /^C:\\original-runner\\case-\d+\.md$/);
  return { sha256: "c".repeat(64), bytes: 7 };
}

function validateCorpus(raw: ReturnType<typeof rawCorpus>, fingerprint = corpusFingerprint) {
  return validate("corpus", { files: { ...installed, "corpus-summary.json": raw }, fingerprint });
}

const corpus = { files: 14, editSaveChecks: 42, durationMs: 100, peakWorkingSetBytes: 2048 };

test("all 14 corpus files contribute three checks and retain performance fields", () => {
  assert.deepEqual(validateCorpus(rawCorpus()), { corpus });
});

test("corpus rejects per-check digest mismatch, final-file digest mismatch and final-file byte mismatch", () => {
  const raw = rawCorpus();
  raw.results[0].records[0].diskHash = "d".repeat(64);
  assert.throws(() => validateCorpus(raw), /edit\/save disk digest mismatch/);
  assert.throws(() => validateCorpus(rawCorpus(), () => ({ sha256: "d".repeat(64), bytes: 7 })), /final file digest mismatch/);
  assert.throws(() => validateCorpus(rawCorpus(), () => ({ sha256: "c".repeat(64), bytes: 8 })), /final file byte length mismatch/);
});

test("corpus rejects incomplete checks, open tabs, reported errors and an editor that did not terminate", () => {
  const mutations: Array<(raw: ReturnType<typeof rawCorpus>) => void> = [
    raw => { raw.results.pop(); },
    raw => { raw.results[0].records.pop(); },
    raw => { raw.results[0].tabsClosed = false; },
    raw => { raw.results[0].records[0].passed = false; },
    raw => { raw.results[0].errors.push("corpus file error"); },
    raw => { raw.results[0].pageErrors.push("page error"); },
    raw => { raw.runtimeErrors.push("runtime failure"); },
    raw => { raw.finalizationErrors.push("cleanup failure"); },
    raw => { raw.cleanup.appCloseState = "failed"; },
    raw => { raw.cleanup.ownedProcessTerminated = false; },
  ];
  for (const mutate of mutations) {
    const raw = rawCorpus();
    mutate(raw);
    assert.throws(() => validateCorpus(raw));
  }
});

const workspace = { notes: 20_000, images: 4_200, writerOperations: 1, durationMs: 50 };
function rawWorkspace() {
  return {
    passed: true, writerErrors: [] as string[], notes: 20_000, images: 4_200, durationMs: 50,
    tempFilesCreatedAndDeleted: 1, cleanup: { writerOk: true, ownedProcessTerminated: true },
  };
}

test("workspace stress records the validated workload and writer activity", () => {
  assert.deepEqual(validate("workspace", { files: { ...installed, "workspace-stress.json": rawWorkspace() } }), { workspace });
});

test("workspace stress rejects failed, mis-sized, idle or unclean runs", () => {
  const mutations: Array<(raw: ReturnType<typeof rawWorkspace>) => void> = [
    raw => { raw.passed = false; },
    raw => { raw.notes = 19_999; },
    raw => { raw.images = 4_199; },
    raw => { raw.tempFilesCreatedAndDeleted = 0; },
    raw => { raw.writerErrors.push("writer failure"); },
    raw => { raw.cleanup.writerOk = false; },
    raw => { raw.cleanup.ownedProcessTerminated = false; },
  ];
  for (const mutate of mutations) {
    const raw = rawWorkspace();
    mutate(raw);
    assert.throws(() => validate("workspace", { files: { ...installed, "workspace-stress.json": raw } }));
  }
});

const desktop = { sessionId: 1, interactive: true, width: 1600, height: 1200 };
test("an interactive Windows desktop requires a positive session and display size", () => {
  assert.doesNotThrow(() => checkInteractiveDesktop(desktop));
  for (const invalid of [{ sessionId: 0 }, { interactive: false }, { width: 0 }, { height: 0 }]) {
    assert.throws(() => checkInteractiveDesktop({ ...desktop, ...invalid }), /requires an interactive desktop/);
  }
  assert.throws(() => checkInteractiveDesktop(undefined), /requires an interactive desktop/);
});

const candidate = { sourceCommit: "a".repeat(40), vsixSha256: digest, version: "1.2.3" };
const target = { ...candidate, platform: "linux", arch: "x64", editor: "vscode" };

const logTail = "x".repeat(16_000);
type Descriptor = { name: string; script: string; installed: boolean; timeoutMs: number; outputDirectory: string };
type HostEvent =
  | { type: "summary" | "generate" }
  | { type: "launch"; name: string }
  | { type: "read"; file: string }
  | { type: "output"; text: string }
  | { type: "warn"; count: number }
  | { type: "control"; mode: string; work: string };

function scriptedHost() {
  const writes: string[] = [];
  const launches: Descriptor[] = [];
  const events: HostEvent[] = [];
  const artifacts: object[] = [];
  const scroll = (count: number) => ({ results: Array.from({ length: count }, () => ({ pass: true })), pageErrors: [] });
  const files: Record<string, Record<string, unknown>> = {
    "save-barrier": { "save-barrier.json": rawSaveBarrier() },
    "native-scroll": { "results/results.json": scroll(93) },
    "observer-controls": { "results/results.json": scroll(6) },
    corpus: { "corpus-summary.json": rawCorpus() },
    workspace: { "workspace-stress.json": { ...rawWorkspace(), work: "test-workspace" } },
  };
  const outcomes: Record<string, { status: number | null; signal?: string; error?: Error }> = {};
  function save(text: string) {
    writes.push(text);
    events.push({ type: "summary" });
  }
  const host = {
    createSummary(text: string) {
      assert.equal(writes.length, 0, "existing summary");
      save(text);
    },
    writeSummary: save,
    generateCorpus() { events.push({ type: "generate" }); },
    probeDesktop: () => desktop,
    writeDesktop(value: object) { artifacts.push(value); },
    writeOutput(text: string) { events.push({ type: "output", text }); },
    warnDiagnostics(count: number) { events.push({ type: "warn", count }); },
    executeStage(stage: Descriptor) {
      const { name } = stage;
      events.push({ type: "launch", name });
      launches.push(stage);
      return {
        status: 0, signal: null, durationMs: 20, ...outcomes[name],
        readLog: () => name === "livepreview-viewport-clock" ? wheelLog(wheel) + "\n" + logTail : "",
        readJson(file: string) {
          events.push({ type: "read", file });
          if (file === "installed-candidate.json") return installed[file];
          return files[name][file];
        },
        fingerprint: corpusFingerprint,
        runControl: (mode: string, work: string) => events.push({ type: "control", mode, work }),
      };
    },
  };
  return {
    host, launches, writes, events, outcomes, artifacts, files,
    latest: () => JSON.parse(writes.at(-1)!),
  };
}

test("an existing summary survives exclusive creation failure byte for byte", () => {
  const { host, writes, events } = scriptedHost();
  writes.push("  earlier summary\n");
  assert.throws(() => runAcceptance(target, host), /existing summary/);
  assert.deepEqual(writes, ["  earlier summary\n"]);
  assert.deepEqual(events, []);
});

test("Windows keeps the invalid desktop artifact and stops before any stage", () => {
  const { host, artifacts, launches, latest } = scriptedHost();
  const invalid = { ...desktop, sessionId: 0 };
  host.probeDesktop = () => invalid;
  assert.throws(() => runAcceptance({ ...target, platform: "win32" }, host), /requires an interactive desktop/);
  assert.deepEqual(artifacts, [invalid]);
  assert.deepEqual(launches, []);
  assert.deepEqual(latest().desktop, invalid);
  assert.match(latest().error, /requires an interactive desktop/);
  assert.equal(latest().passed, false);
});

test("a missing log preserves the returned exit and earlier measurements before propagating the error", () => {
  const { host, launches, writes, latest } = scriptedHost();
  const missing: Error & { summaryWriteError?: Error } = new Error("missing runner.log");
  const execute = host.executeStage;
  host.executeStage = stage => {
    const result = execute(stage);
    if (stage.name === "native-scroll") result.readLog = () => {
      assert.equal(latest().stages.at(-1).name, stage.name);
      throw missing;
    };
    return result;
  };
  assert.throws(() => runAcceptance(target, host), error => error === missing);
  assert.deepEqual(launches.map(stage => stage.name), ["integration", "save-barrier", "native-scroll"]);
  assert.equal(JSON.parse(writes.at(-2)!).error, undefined);
  const report = latest();
  assert.equal(report.passed, false);
  assert.equal(report.error, missing.stack);
  assert.equal(report.saveBarrier.cases, 10);
  assert.deepEqual(report.stages.at(-1), {
    name: "native-scroll", exitCode: 0, signal: null, durationMs: 20, installed: false,
  });
});

test("a failed recovery write preserves the original log error and records the write error", () => {
  const { host, latest, launches } = scriptedHost();
  const missing = new Error("missing runner.log");
  const diskFull = new Error("disk full");
  const execute = host.executeStage;
  host.executeStage = stage => ({ ...execute(stage), readLog() { throw missing; } });
  const save = host.writeSummary;
  host.writeSummary = text => {
    if (JSON.parse(text).error) throw diskFull;
    save(text);
  };
  assert.throws(() => runAcceptance(target, host), error => error === missing);
  assert.equal(missing.summaryWriteError, diskFull);
  assert.equal(launches.length, 1);
  assert.equal(latest().error, undefined);
  assert.equal(latest().passed, false);
  assert.equal(latest().stages.at(-1).exitCode, 0);
});

test("a read-only summaryWriteError cannot mask a setup failure when recovery fails", () => {
  const { host, launches } = scriptedHost();
  const original = Object.defineProperty(new Error("setup failed"), "summaryWriteError", { value: undefined });
  host.generateCorpus = () => { throw original; };
  host.writeSummary = () => { throw new Error("disk full"); };
  assert.throws(() => runAcceptance(target, host), error => error === original);
  assert.deepEqual(launches, []);
});

test("all 14 stages save exits before reads and validated measurements before diagnostics or the next launch", () => {
  const { host, events, launches, writes, latest, artifacts } = scriptedHost();
  const windows = { ...target, platform: "win32" };
  const completed = runAcceptance(windows, host);
  assert.deepEqual(launches.map(({ name, script, installed, timeoutMs, outputDirectory }) =>
    [name, script, installed, timeoutMs, outputDirectory]), expectedStages);
  const snapshots = writes.map(text => JSON.parse(text));
  assert.deepEqual(snapshots[0], { ...windows, stages: [], passed: false });
  assert.deepEqual(artifacts, [desktop]);
  assert.deepEqual(snapshots[1].desktop, desktop);
  assert.deepEqual(events.slice(0, 4).map(event => event.type), ["summary", "generate", "summary", "launch"]);
  assert.equal(writes.length, 2 + 2 * expectedStages.length + 1);
  const measurements = new Map<string, [string, unknown]>([
    ["save-barrier", ["saveBarrier", { cases: 10, hostDiagnostics: rawSaveBarrier().hostDiagnostics }]],
    ["livepreview-viewport-clock", ["visibleWheel", wheel]],
    ["corpus", ["corpus", corpus]],
    ["workspace", ["workspace", workspace]],
  ]);
  for (const [index, [name, , installed]] of expectedStages.entries()) {
    const before = 2 + 2 * index;
    const raw = snapshots[before];
    const checked = snapshots[before + 1];
    assert.equal(raw.stages.length, index + 1);
    assert.deepEqual(raw.stages.at(-1), { name, installed, exitCode: 0, signal: null, durationMs: 20 });
    assert.deepEqual(checked.stages, raw.stages);
    const measurement = measurements.get(name);
    if (measurement) {
      const [field, value] = measurement;
      assert.equal(raw[field], undefined);
      assert.deepEqual(checked[field], value);
    }
    const start = events.findIndex(event => event.type === "launch" && event.name === name);
    assert.equal(events[start + 1].type, "summary");
    assert.equal(events.slice(0, start).filter(event => event.type === "summary").length, before);
  }
  const warning = events.findIndex(event => event.type === "warn");
  assert.deepEqual(events.slice(warning - 2, warning + 2), [
    { type: "read", file: "save-barrier.json" }, { type: "summary" },
    { type: "warn", count: 1 }, { type: "launch", name: "native-scroll" },
  ]);
  assert(events.some(event => event.type === "output" && event.text === logTail));
  assert(snapshots.slice(0, -1).every(report => report.passed === false));
  assert.equal(latest().passed, true);
  assert.equal(completed.passed, true);
  assert.deepEqual(events.at(-1), { type: "output", text: writes.at(-1) });
  assert.equal(writes.at(-1), JSON.stringify(completed, null, 2) + "\n");
});

test("a saved run verifies in its matching hosted matrix cell", () => {
  const proof = verifyMatrix(candidate, cell => {
    const { host, latest } = scriptedHost();
    runAcceptance({ ...candidate, ...cell }, host);
    return { summaries: [latest()], archiveSha256: editorArchive(cell.editor, cell.platform, cell.arch).sha256 };
  });
  assert.equal(proof.passed, true);
  assert.equal(proof.rows.length, 12);
  assert.deepEqual(proof.rows[0].workspace, workspace);
});

test("interruption keeps the signal, process error and Save barrier measurements and stops immediately", () => {
  const { host, outcomes, launches, latest, events } = scriptedHost();
  outcomes["native-scroll"] = { status: null, signal: "SIGKILL", error: new Error("timed out") };
  assert.throws(() => runAcceptance(target, host), /native-scroll failed/);
  assert.equal(launches.length, 3);
  assert.equal(latest().passed, false);
  assert.match(latest().error, /native-scroll failed/);
  assert.equal(latest().saveBarrier.cases, 10);
  assert.deepEqual(latest().stages.at(-1), {
    name: "native-scroll", exitCode: null, signal: "SIGKILL", error: "timed out", durationMs: 20, installed: false,
  });
  assert(!events.some(event => event.type === "read" && event.file === "results/results.json"));
});

test("invalid measurements after zero exit leave only previously validated fields", () => {
  const { host, files, launches, latest } = scriptedHost();
  files["save-barrier"]["save-barrier.json"] = { ...rawSaveBarrier(), passed: false };
  assert.throws(() => runAcceptance(target, host), /Save barrier must pass/);
  assert.equal(launches.length, 2);
  assert.equal(latest().passed, false);
  assert.equal(latest().saveBarrier, undefined);
  assert.equal(latest().stages.at(-1).name, "save-barrier");
  assert.equal(latest().stages.at(-1).exitCode, 0);
  assert.match(latest().error, /Save barrier must pass/);
});

test("macOS Cursor runs source then webview controls before rejecting a failed or interrupted workspace", () => {
  for (const status of [1, null]) {
    const { host, outcomes, events, latest } = scriptedHost();
    outcomes.workspace = { status };
    assert.throws(() => runAcceptance({ ...target, platform: "darwin", editor: "cursor" }, host), /workspace failed/);
    assert.deepEqual(events.slice(-4), [
      { type: "read", file: "workspace-stress.json" },
      { type: "control", mode: "source", work: "test-workspace" },
      { type: "control", mode: "webview", work: "test-workspace" },
      { type: "summary" },
    ]);
    assert.equal(latest().stages.at(-1).exitCode, status);
    assert.equal(latest().corpus.editSaveChecks, 42);
    assert.equal(latest().workspace, undefined);
    assert.equal(latest().passed, false);
  }
});

test("completion rejects an invalid checkout identity even after every stage succeeds", () => {
  const { host, latest, writes } = scriptedHost();
  assert.throws(() => runAcceptance({ ...target, sourceCommit: "unknown" }, host), /Candidate source commit/);
  assert.deepEqual(latest().workspace, workspace);
  assert(writes.every(text => !JSON.parse(text).passed));
});

test("a failed passing write rethrows and saves a failing summary with all measurements", () => {
  const { host, latest, events } = scriptedHost();
  const failure = new Error("summary write failed");
  const write = host.writeSummary;
  host.writeSummary = text => {
    if (JSON.parse(text).passed) throw failure;
    write(text);
  };
  assert.throws(() => runAcceptance(target, host), error => error === failure);
  assert.deepEqual(latest().workspace, workspace);
  assert.equal(latest().passed, false);
  assert.equal(latest().error, failure.stack);
  assert.equal(events.filter(event => event.type === "output").length, expectedStages.length);
});

test("an output failure after the passing write restores a failing summary", () => {
  const { host, writes, latest } = scriptedHost();
  host.writeOutput = text => {
    if (text === writes.at(-1)) throw "output closed";
  };
  assert.throws(() => runAcceptance(target, host), error => error === "output closed");
  assert.equal(JSON.parse(writes.at(-2)!).passed, true);
  assert.equal(latest().passed, false);
  assert.equal(latest().error, "output closed");
  assert.deepEqual(latest().workspace, workspace);
});

if (failed) process.exitCode = 1;
