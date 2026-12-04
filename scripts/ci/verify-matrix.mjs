import fs from "node:fs";
import path from "node:path";
import { formatMatrixSummary, verifyMatrix } from "./acceptanceEvidence.mjs";

const evidenceRoot = "acceptance-evidence";
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const candidate = readJson("candidate/manifest.json");

function summaryFiles(root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...summaryFiles(file));
    else if (entry.name === "summary.json") files.push(file);
  }
  return files;
}

const proof = verifyMatrix(candidate, ({ os, editor }) => {
  const artifact = path.join(evidenceRoot, `acceptance-${os}-${editor}`);
  const { sha256 } = readJson(path.join(artifact, "acceptance", "editor.json"));
  return { summaries: summaryFiles(artifact).map(readJson), archiveSha256: sha256 };
});
const proofJson = JSON.stringify(proof, null, 2);
fs.writeFileSync(path.join(evidenceRoot, "verification.json"), proofJson + "\n");
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatMatrixSummary(proof));
}
console.log(proofJson);
