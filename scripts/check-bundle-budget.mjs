#!/usr/bin/env node
// Bundle-budget checker for the @capsium/* packages.
//
// Reads bundle-budget.json (one cap per package, in gzipped bytes),
// builds every package, then measures each dist/*.js file's
// gzipped size and compares against the cap. Exits 1 on any
// overrun with a per-package + per-file report.
//
// Why gzipped size: it's the wire size users actually pay for.
// Reported sizes are the post-build numbers — run `yarn build`
// first or pass --build to have this script run it for you.

import { execSync } from "node:child_process";
import { readFile, writeFile, stat, readdir } from "node:fs/promises";
import { gzip as gzipCb } from "node:zlib";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const gzip = promisify(gzipCb);
const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const BUDGET_PATH = join(ROOT, "bundle-budget.json");
const PACKAGES_DIR = join(ROOT, "packages");
const HEADROOM_DEFAULT = 0.15; // 15% over current = warn-zone

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--build")) {
    execSync("yarn build", { stdio: "inherit", cwd: ROOT });
  }
  if (args.includes("--init")) {
    await initBudget();
    return;
  }

  const budgets = JSON.parse(await readFile(BUDGET_PATH, "utf8"));
  const report = await collect(budgets);
  printReport(report);
  if (report.some((entry) => entry.overBudget)) {
    process.exit(1);
  }
}

async function collect(budgets) {
  const entries = [];
  for (const [name, cap] of Object.entries(budgets)) {
    const distDir = join(PACKAGES_DIR, name.replace(/^@capsium\//, ""), "dist");
    const sizes = await distGzipSizes(distDir);
    const totalBytes = Object.values(sizes).reduce((a, b) => a + b, 0);
    const capBytes = Number(cap);
    entries.push({
      package: name,
      capBytes,
      totalBytes,
      overBudget: totalBytes > capBytes,
      headroomBytes: capBytes - totalBytes,
      files: sizes,
    });
  }
  return entries;
}

async function distGzipSizes(distDir) {
  let files;
  try {
    files = await readdir(distDir);
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }

  const sizes = {};
  for (const file of files) {
    if (!file.endsWith(".js")) continue;

    const path = join(distDir, file);
    const buf = await readFile(path);
    const gzipped = await gzipBuf(buf);
    sizes[file] = gzipped.length;
  }
  return sizes;
}

function gzipBuf(buf) {
  return gzip(buf, { level: 9 });
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}

function printReport(entries) {
  const padding = Math.max(...entries.map((entry) => entry.package.length));
  for (const entry of entries) {
    const status = entry.overBudget ? "OVER" : "ok ";
    const headroom = entry.headroomBytes >= 0
      ? `+${formatBytes(entry.headroomBytes)}`
      : `-${formatBytes(-entry.headroomBytes)}`;
    console.log(
      `${status}  ${entry.package.padEnd(padding)}  ` +
      `${formatBytes(entry.totalBytes).padStart(9)} / ${formatBytes(entry.capBytes).padStart(9)}  ` +
      `(${headroom})`,
    );
    if (entry.overBudget) {
      for (const [file, bytes] of Object.entries(entry.files)) {
        console.log(`       ${file.padEnd(20)}  ${formatBytes(bytes)}`);
      }
    }
  }
}

// Generates bundle-budget.json from the current dist/ sizes with
// HEADROOM_DEFAULT headroom. Idempotent: running again replaces the
// file. Use after a deliberate "we're growing the budget" decision.
async function initBudget() {
  let packageDirs;
  try {
    packageDirs = await readdir(PACKAGES_DIR, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") {
      console.error(`No packages/ dir at ${PACKAGES_DIR}`);
      process.exit(1);
    }
    throw err;
  }

  const budget = {};
  for (const entry of packageDirs) {
    if (!entry.isDirectory()) continue;

    const distDir = join(PACKAGES_DIR, entry.name, "dist");
    let stats;
    try {
      stats = await stat(distDir);
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    if (!stats.isDirectory()) continue;

    const sizes = await distGzipSizes(distDir);
    const totalBytes = Object.values(sizes).reduce((a, b) => a + b, 0);
    const cap = Math.ceil(totalBytes * (1 + HEADROOM_DEFAULT));
    budget[`@capsium/${entry.name}`] = cap;
  }

  await writeFile(BUDGET_PATH, JSON.stringify(budget, null, 2) + "\n", "utf8");
  console.log(`Wrote ${BUDGET_PATH}`);
  for (const [name, cap] of Object.entries(budget)) {
    console.log(`  ${name}: ${formatBytes(cap)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
