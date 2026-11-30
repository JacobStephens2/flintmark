import assert from "node:assert/strict";
import {
  checkInteractiveDesktop, completeRun, stagePlan, startRun, validateStageEvidence,
} from "../../scripts/ci/acceptanceEvidence.mjs";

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

test("the editor plan keeps the 14 stage entrypoints, order, timeouts, output locations and install requirements", () => {
  assert.deepEqual(stagePlan.map(({ name, script, installed, timeoutMs, outputDirectory }) =>
    [name, script, installed, timeoutMs, outputDirectory]), expectedStages);
});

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

function validateCorpus(raw: ReturnType<typeof rawCorpus>, fingerprint: RawEvidence["fingerprint"] = file => {
  assert.match(file, /^C:\\original-runner\\case-\d+\.md$/);
  return { sha256: "c".repeat(64), bytes: 7 };
}) {
  return validate("corpus", { files: { ...installed, "corpus-summary.json": raw }, fingerprint });
}

test("all 14 corpus files contribute three checks and retain performance fields", () => {
  assert.deepEqual(validateCorpus(rawCorpus()), {
    corpus: { files: 14, editSaveChecks: 42, durationMs: 100, peakWorkingSetBytes: 2048 },
  });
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

test("an interactive Windows desktop requires a positive session and display size", () => {
  const desktop = { sessionId: 1, interactive: true, width: 1600, height: 1200 };
  assert.doesNotThrow(() => checkInteractiveDesktop(desktop));
  for (const invalid of [{ sessionId: 0 }, { interactive: false }, { width: 0 }, { height: 0 }]) {
    assert.throws(() => checkInteractiveDesktop({ ...desktop, ...invalid }), /requires an interactive desktop/);
  }
  assert.throws(() => checkInteractiveDesktop(undefined), /requires an interactive desktop/);
});

test("run completion checks externally supplied local identity and refuses partial evidence", () => {
  const expected = { platform: "linux", arch: "arm64", editor: "vscode", sourceCommit: "a".repeat(40), vsixSha256: digest };
  const report = startRun({ ...expected, version: "1.2.3" });
  assert.equal(report.passed, false);
  assert.throws(() => completeRun(report, expected), /Stage order or count/);
  const measured = {
    ...report,
    stages: expectedStages.map(([name]) => ({ name, exitCode: 0 })),
    saveBarrier: { cases: 10 }, corpus: { files: 14, editSaveChecks: 42 }, workspace, visibleWheel: wheel,
  };
  assert.deepEqual(completeRun(measured, expected), { ...measured, passed: true });
  assert.throws(() => completeRun(measured, { ...expected, arch: "x64" }), /Architecture mismatch/);
  assert.throws(() => completeRun({ ...measured, workspace: undefined }, expected), /Workspace note count/);
});

if (failed) process.exitCode = 1;
