// Builds the npm package for a release: from the committed state, with dependencies freshly installed
// from the lockfile. The archive is stored in dist only after the package tests passed with it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Run this script with: npm run package:npm");
// Settings of the surrounding `npm run` would otherwise point the nested npm at this repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));

const git = (...args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
if (git("status", "--porcelain")) throw new Error("Commit or remove local changes first. The package is built from the committed state.");
const commit = git("rev-parse", "HEAD");

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "npm-release-")));
try {
  const checkout = path.join(temp, "checkout");
  // LF line endings on every system, so that the package does not depend on local Git settings.
  git("-c", "core.autocrlf=false", "clone", "--quiet", "--no-checkout", "--config", "core.autocrlf=false", repoRoot, checkout);
  git("-C", checkout, "checkout", "--quiet", "--detach", commit);

  const npm = (args, options) => execFileSync(process.execPath, [npmCli, ...args], { cwd: checkout, env, stdio: "inherit", ...options });
  npm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  npm(["pack", "--pack-destination", temp]);
  const [name] = (await fs.readdir(temp)).filter((file) => file.endsWith(".tgz"));
  const archive = path.join(temp, name);
  npm(["run", "test:npm"], { env: { ...env, NPM_PACKAGE_ARCHIVE: archive } });

  const target = path.join(repoRoot, "dist", name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(archive, target);
  console.log(`\nTested package: ${target}`);
  console.log(`Source commit: ${commit}`);
  console.log(`SHA-256: ${createHash("sha256").update(await fs.readFile(target)).digest("hex")}`);
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
