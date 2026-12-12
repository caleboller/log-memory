#!/usr/bin/env node
/**
 * sync-core.mjs — Deterministic zero-dependency sync from packages/core/src/*
 * into each harness package's src/core/* so both Pi (npm) and Claude Code
 * (marketplace plugin) remain 100% self-contained with zero runtime dependencies
 * and zero `npm install` step.
 *
 * Usage:
 *   node scripts/sync-core.mjs          # sync core into packages/pi and packages/claude
 *   node scripts/sync-core.mjs --check  # fail with exit 1 if any target drifted
 */

import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const CORE_SRC = path.join(ROOT, "packages/core/src");
const TARGETS = [
  path.join(ROOT, "packages/pi/src/core"),
  path.join(ROOT, "packages/claude/src/core"),
];

const HEADER = "// AUTO-GENERATED from packages/core/src/ — edit packages/core/src/ and run `npm run sync:core`.\n";
const checkOnly = process.argv.includes("--check");

const coreFiles = fs
  .readdirSync(CORE_SRC)
  .filter((f) => f.endsWith(".ts"))
  .sort();

let drifted = false;
let copied = 0;

for (const targetDir of TARGETS) {
  const relTarget = path.relative(ROOT, targetDir);
  if (checkOnly) {
    if (!fs.existsSync(targetDir)) {
      console.error(`DRIFT: missing ${relTarget}`);
      drifted = true;
      continue;
    }
    const existing = fs.readdirSync(targetDir).filter((f) => f.endsWith(".ts")).sort();
    if (JSON.stringify(existing) !== JSON.stringify(coreFiles)) {
      console.error(`DRIFT: file list mismatch in ${relTarget}`);
      drifted = true;
    }
    for (const f of coreFiles) {
      const want = HEADER + fs.readFileSync(path.join(CORE_SRC, f), "utf8");
      const dst = path.join(targetDir, f);
      const got = fs.existsSync(dst) ? fs.readFileSync(dst, "utf8") : "";
      if (got !== want) {
        console.error(`DRIFT: ${path.join(relTarget, f)} differs from packages/core/src/${f}`);
        drifted = true;
      }
    }
  } else {
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });
    for (const f of coreFiles) {
      const content = HEADER + fs.readFileSync(path.join(CORE_SRC, f), "utf8");
      fs.writeFileSync(path.join(targetDir, f), content, "utf8");
      copied++;
    }
  }
}

if (checkOnly) {
  if (drifted) {
    console.error("Core sync check FAILED. Run `npm run sync:core`.");
    process.exit(1);
  }
  console.log(`Core sync check OK (${coreFiles.length} files × ${TARGETS.length} packages).`);
} else {
  console.log(`Synced ${coreFiles.length} core files to ${TARGETS.length} packages (${copied} writes).`);
}
