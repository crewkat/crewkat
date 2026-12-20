// F-27 (security audit 2026-12-19): Office dist freshness check.
//
// The Dockerfile NEVER builds app/office — the image ships the
// COMMITTED app/office/dist verbatim (see the Office dist rule in
// AGENTS.md). Parity therefore rests entirely on commit-the-dist
// discipline: any app/office source change must be followed by
//   cd app/office && HATCH_SPACES_BUILD_DRIVER=1 bun build.mjs
// and a commit of the rebuilt dist. This check is the release gate
// that catches a forgotten rebuild: it builds the Office bundle fresh
// from source in a scratch copy and byte-compares it against the
// committed app/office/dist.
//
// Run from the repo root:  bun scripts/check-office-dist.mjs
// Exit 0 = committed dist matches a fresh build. Exit 1 = stale (the
// differing files are listed). Wire it into the pre-deploy checklist
// (DEPLOY-RUNBOOK.md §7) alongside the behavior suites.
//
// The scratch copy lives under app/ so Bun module resolution finds
// app/node_modules (bun-plugin-tailwind) exactly as the real build
// does; it is removed again on both success and failure.

import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { spawn } from "node:child_process";

const repoRoot = new URL("../", import.meta.url).pathname;
const appDir = join(repoRoot, "app");
const officeDir = join(appDir, "office");
const committedDist = join(officeDir, "dist");

async function listFiles(root) {
  const out = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.push(relative(root, path));
    }
  }
  await walk(root);
  return out.sort();
}

function run(cmd, args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, HATCH_SPACES_BUILD_DRIVER: "1" } });
    child.on("error", reject);
    child.on("exit", (code) => resolvePromise(code ?? 1));
  });
}

const scratch = await mkdtemp(join(appDir, ".office-dist-check-"));
let exitCode = 0;
try {
  // The scratch dir holds the Office tree CONTENTS directly (build.mjs
  // at its root, like a checkout of app/office itself): Bun's content
  // hashes are sensitive to the tree's depth under app/, and this
  // layout — one level under app/, next to app/node_modules — is the
  // one verified to reproduce the committed bundle byte-for-byte.
  const scratchOffice = scratch;
  // Copy the Office source tree (everything except the committed dist).
  await cp(officeDir, scratchOffice, {
    recursive: true,
    filter: (src) => !src.startsWith(committedDist),
  });
  const code = await run("bun", [join(scratchOffice, "build.mjs")], scratchOffice);
  if (code !== 0) {
    console.error("check-office-dist: fresh Office build FAILED — see output above.");
    process.exitCode = 1;
    throw new Error("fresh build failed");
  }
  const freshDist = join(scratchOffice, "dist");
  const [committedFiles, freshFiles] = await Promise.all([listFiles(committedDist), listFiles(freshDist)]);
  const problems = [];
  for (const file of new Set([...committedFiles, ...freshFiles])) {
    if (!committedFiles.includes(file)) problems.push(`only in fresh build: ${file}`);
    else if (!freshFiles.includes(file)) problems.push(`only in committed dist: ${file}`);
    else {
      const [a, b] = await Promise.all([readFile(join(committedDist, file)), readFile(join(freshDist, file))]);
      if (!a.equals(b)) problems.push(`content differs: ${file}`);
    }
  }
  if (problems.length) {
    console.error("check-office-dist: app/office/dist is STALE — it does not match a fresh build of app/office source:");
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error("Fix:  cd app/office && HATCH_SPACES_BUILD_DRIVER=1 bun build.mjs  — then commit app/office/dist with the source change.");
    exitCode = 1;
  } else {
    console.log("check-office-dist: OK — committed app/office/dist matches a fresh build of the Office source.");
  }
} catch (error) {
  if (!process.exitCode) console.error(`check-office-dist: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
process.exit(exitCode);
