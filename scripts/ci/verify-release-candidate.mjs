import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { releaseCandidateBasename, verifyReleaseCandidate } from "./acceptanceEvidence.mjs";

const readJson = file => JSON.parse(readFileSync(file, "utf8"));

try {
  const [, , version, sourceCommit] = process.argv;
  assert.equal(process.argv.length, 4, "Usage: node scripts/ci/verify-release-candidate.mjs <version> <checkout-commit>");
  const vsix = releaseCandidateBasename(version);
  const manifest = readJson("manifest.json");
  const proof = readJson("acceptance-proof/verification.json");
  const vsixSha256 = createHash("sha256").update(readFileSync(vsix)).digest("hex");
  const checksums = readFileSync("SHA256SUMS.txt", "utf8");
  console.log(verifyReleaseCandidate({ manifest, proof, sourceCommit, version, vsix, vsixSha256, checksums }));
} catch (error) {
  console.error(`Release candidate verification failed: ${error.message}`);
  process.exitCode = 1;
}
