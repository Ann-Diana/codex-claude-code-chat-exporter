// Packs the npm package, installs it offline into an empty project and exports with it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { verifyInstalledDependencies } from "../scripts/third-party-licenses.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(await fs.readFile(path.join(repositoryRoot, "package.json"), "utf8"));
const packageLock = JSON.parse(await fs.readFile(path.join(repositoryRoot, "package-lock.json"), "utf8"));
const command = "codex-claude-code-chat-exporter";
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, "Run this suite with: npm run test:npm");
// A new file belongs in the package only after it was added here on purpose.
const OWN_FILES = [
  "LICENSE",
  "README.md",
  "THIRD_PARTY_LICENSES.txt",
  "bin/codex-claude-code-chat-exporter.mjs",
  "bin/export-claude-code-chats.mjs",
  "bin/export-codex-project-chats.mjs",
  "fonts/NotoEmoji-Variable.ttf",
  "fonts/NotoSans-Bold.ttf",
  "fonts/NotoSans-Italic.ttf",
  "fonts/NotoSans-Regular.ttf",
  "fonts/NotoSansMono-Regular.ttf",
  "fonts/NotoSansSymbols-Regular.ttf",
  "fonts/NotoSansSymbols2-Regular.ttf",
  "fonts/OFL-EMOJI.txt",
  "fonts/OFL-SYMBOLS.txt",
  "fonts/OFL.txt",
  "fonts/README.md",
  "lib/archive-index.mjs",
  "lib/archive-keys.mjs",
  "lib/asset-store.mjs",
  "lib/bounded-base64.mjs",
  "lib/claude-code-export.mjs",
  "lib/claude-code-source.mjs",
  "lib/claude-display.mjs",
  "lib/coverage-ledger.mjs",
  "lib/document-model.mjs",
  "lib/docx-renderer.mjs",
  "lib/export-abort.mjs",
  "lib/export-error.mjs",
  "lib/export-generation.mjs",
  "lib/image-dimension-probe.mjs",
  "lib/jsonl-token-adapter.mjs",
  "lib/markdown-escape.mjs",
  "lib/model-history.mjs",
  "lib/ooxml-text.mjs",
  "lib/path-safety.mjs",
  "lib/pdf-renderer.mjs",
  "lib/pdf-structure.mjs",
  "lib/product-name.mjs",
  "lib/reading-asset-selection.mjs",
  "lib/reading-content.mjs",
  "lib/reading-projection.mjs",
  "lib/recorded-path-identity.mjs",
  "lib/rollout-source.mjs",
  "lib/safe-publication.mjs",
  "lib/secret-redaction.mjs",
  "lib/session-record-reader.mjs",
  "lib/verified-asset.mjs",
  "package.json",
];
// Settings of the surrounding `npm run` would otherwise point the nested npm at this repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));

let temp;
let consumer;
let packedFiles;

function npm(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [npmCli, ...args], { cwd, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

// Starts the installed command the way npx does, through the shim or link that npm created.
// --silent keeps npm's own notices out of stderr, as the README recommends for JSON output.
const run = (...args) => npm(["exec", "--silent", "--offline", "--", command, ...args], consumer);

async function filesBelow(directory) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
}

async function writeJsonl(file, rows) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

before(async () => {
  temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "npm-package-")));
  consumer = path.join(temp, "consumer project");
  await fs.mkdir(consumer);
  await fs.writeFile(path.join(consumer, "package.json"), '{ "name": "consumer", "version": "1.0.0", "private": true }\n');

  // The release build passes the archive that will be published. Otherwise the current checkout is packed.
  const archive = process.env.NPM_PACKAGE_ARCHIVE;
  const packed = await npm(["pack", "--json", "--pack-destination", temp, ...(archive ? [archive] : [])], repositoryRoot);
  assert.equal(packed.code, 0, packed.stderr);
  // npm 12 reports an object keyed by package name, older versions an array.
  const [report] = Object.values(JSON.parse(packed.stdout));
  packedFiles = report.files.map((file) => file.path);

  // Offline and with an empty cache, the installation succeeds only if the package brings every dependency.
  const installed = await npm(["install", "--offline", "--cache", path.join(temp, "empty cache"), "--ignore-scripts", "--no-audit", "--no-fund", archive || path.join(temp, report.filename)], consumer);
  assert.equal(installed.code, 0, installed.stderr);
});

after(async () => {
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

test("the package contains only the command line, its fonts and the package documents", async () => {
  const ownFiles = packedFiles.filter((file) => !file.startsWith("node_modules/"));
  assert.deepEqual(ownFiles.sort(), [...OWN_FILES].sort());
  // A carriage return after the interpreter line would break the command on Linux and macOS.
  const installed = await fs.readFile(path.join(consumer, "node_modules", command, packageJson.bin[command]), "utf8");
  assert.ok(installed.startsWith("#!/usr/bin/env node\n"));
});

test("the package brings exactly the runtime dependencies of the lockfile", async () => {
  assert.deepEqual([...packageJson.bundleDependencies].sort(), Object.keys(packageJson.dependencies).sort());
  const locked = Object.entries(packageLock.packages).filter(([name, entry]) => name && !entry.dev).map(([name, entry]) => [name, entry.version]);
  // A package folder follows directly after node_modules, with or without a scope.
  const manifests = packedFiles.filter((file) => /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/@][^/]*\/package\.json$/.test(file));
  const installed = await Promise.all(manifests.map(async (file) => {
    const manifest = JSON.parse(await fs.readFile(path.join(consumer, "node_modules", command, file), "utf8"));
    return [path.posix.dirname(file), manifest.version];
  }));
  assert.deepEqual(Object.fromEntries(installed.sort()), Object.fromEntries(locked.sort()));
});

test("the package brings a complete license notice for every runtime dependency", async () => {
  const licenses = await fs.readFile(path.join(consumer, "node_modules", command, "THIRD_PARTY_LICENSES.txt"), "utf8");
  const sections = new Map(licenses.split("\n----\n").map((section) => [/^Package: (.+)$/m.exec(section)?.[1], section]));
  for (const [name, entry] of Object.entries(packageLock.packages)) {
    if (!name || entry.dev) continue;
    const id = `${name.slice(name.lastIndexOf("node_modules/") + "node_modules/".length)}@${entry.version}`;
    assert.match(sections.get(id) ?? "", /Permission is hereby granted|Permission to use, copy|Apache License|Redistribution and use|Blue Oak Model License/, id);
  }
  const fontkit = sections.get("fontkit@2.0.4");
  for (const text of ["Copyright (c) 2014-present Devon Govett", "Copyright (c) 2012 Niklas von Hertzen", "Copyright © 2015  Mozilla Foundation.", "Copyright © 2015  Google, Inc.", "Copyright © 2012  Google, Inc.", "Copyright © 2007,2008,2009,2010  Red Hat, Inc."]) assert.ok(fontkit.includes(text), text);
  const fontkitFiles = fontkit.match(/^src\/\S+$/gm);
  assert.equal(fontkitFiles.length, 11);
  for (const file of fontkitFiles) await fs.access(path.join(repositoryRoot, "node_modules", "fontkit", file));
  const brotli = sections.get("brotli@1.3.3");
  for (const text of ["Copyright 2013 Google Inc. All Rights Reserved.", "Copyright (c) 2009, 2010, 2013-2016 by the Brotli Authors.", "END OF TERMS AND CONDITIONS"]) assert.ok(brotli.includes(text), text);
  const decoder = path.join(repositoryRoot, "node_modules", "brotli", "dec");
  for (const file of await fs.readdir(decoder)) {
    const hasNotice = (await fs.readFile(path.join(decoder, file), "utf8")).includes("Copyright 2013 Google Inc.");
    assert.equal(brotli.includes(`\ndec/${file}\n`), hasNotice, file);
  }
  const unicode = licenses.split("\n----\n").find((section) => section.includes("Bundled Unicode data"));
  assert.ok(unicode.includes("Copyright © 1991-2026 Unicode, Inc."));
  for (const name of ["fontkit", "linebreak", "pdfkit", "unicode-properties"]) {
    assert.ok(unicode.includes(`\n${name}@${packageLock.packages[`node_modules/${name}`].version}`), name);
  }
  for (const font of ["Noto Sans 2.015", "Noto Sans Symbols 2 2.008", "Noto Emoji 3.002"]) assert.ok(licenses.includes(font), font);
});

test("packing stops when the runtime dependencies are not installed", async () => {
  const checkout = path.join(temp, "checkout without dependencies");
  await fs.mkdir(checkout);
  for (const name of ["package.json", "package-lock.json", "README.md", "LICENSE", "bin", "lib", "fonts", "scripts"]) {
    await fs.cp(path.join(repositoryRoot, name), path.join(checkout, name), { recursive: true });
  }
  const refused = await npm(["pack"], checkout);
  assert.notEqual(refused.code, 0);
  assert.ok(refused.stderr.includes('Run "npm ci" first.'), refused.stderr);
  assert.deepEqual((await fs.readdir(checkout)).filter((name) => name.endsWith(".tgz")), []);
});

test("packing accepts only the dependency versions and copies of the lockfile", async () => {
  const root = path.join(temp, "dependency fixture");
  const install = async (folder, name, version) => {
    await fs.mkdir(path.join(root, folder), { recursive: true });
    await fs.writeFile(path.join(root, folder, "package.json"), JSON.stringify({ name, version }));
  };
  const locked = { version: "1.0.0", integrity: "sha512-fixture", resolved: "https://registry.npmjs.org/fixture" };
  const manifest = { dependencies: { outer: "1.0.0" }, bundleDependencies: ["outer"] };
  const lock = { lockfileVersion: 3, packages: { "": manifest, "node_modules/outer": locked, "node_modules/inner": locked } };
  const verify = () => verifyInstalledDependencies(root, manifest, lock);

  await install("node_modules/outer", "outer", "1.0.0");
  await assert.rejects(verify, /not installed: node_modules\/inner/);
  await install("node_modules/inner", "inner", "1.0.1");
  await assert.rejects(verify, /differs from package-lock\.json: node_modules\/inner/);
  await install("node_modules/inner", "inner", "1.0.0");
  await verify();
  await assert.rejects(verifyInstalledDependencies(root, { ...manifest, bundleDependencies: [] }, lock), /bundleDependencies in package\.json/);
  const unbundledLock = { ...lock, packages: { ...lock.packages, "": { dependencies: manifest.dependencies } } };
  await assert.rejects(verifyInstalledDependencies(root, manifest, unbundledLock), /bundleDependencies in package-lock\.json/);
  for (const name of ["inner", "@scope/inner"]) {
    await install(`node_modules/outer/node_modules/${name}`, name, "2.0.0");
    await assert.rejects(verify, new RegExp(`not in package-lock\\.json: node_modules/outer/node_modules/${name}`));
    await fs.rm(path.join(root, "node_modules", "outer", "node_modules"), { recursive: true });
  }
});

test("a shortened or empty documented notice stops the package", async () => {
  const scripts = path.join(temp, "changed notices");
  await fs.cp(path.join(repositoryRoot, "scripts"), scripts, { recursive: true });
  const { renderThirdPartyLicenses } = await import(pathToFileURL(path.join(scripts, "third-party-licenses.mjs")).href);
  await renderThirdPartyLicenses(repositoryRoot, packageLock);
  for (const id of ["brotli@1.3.3", "dfa@1.2.0", "fontkit@2.0.4", "unicode-data"]) {
    const file = path.join(scripts, "third-party-notices", `${id.replace("@", "-")}.txt`);
    const complete = await fs.readFile(file, "utf8");
    for (const changed of ["", complete.slice(0, complete.indexOf("Permission is hereby granted") + 80)]) {
      await fs.writeFile(file, changed);
      await assert.rejects(renderThirdPartyLicenses(repositoryRoot, packageLock), (error) => error.message.includes(`notice for ${id} differs`));
    }
    await fs.writeFile(file, complete);
  }
});

test("publishing the folder instead of the tested archive is refused", async () => {
  const refused = await npm(["run", "prepublishOnly"], repositoryRoot);
  assert.notEqual(refused.code, 0);
  assert.ok(refused.stderr.includes("npm run package:npm"), refused.stderr);
});

test("the installed command shows its version and help and rejects an unknown source", async () => {
  assert.equal((await run("--version")).stdout.trim(), packageJson.version);
  assert.equal((await run("codex", "--version")).stdout.trim(), packageJson.version);
  const help = await run("--help");
  assert.equal(help.code, 0);
  for (const source of ["codex", "claude"]) {
    assert.ok(help.stdout.includes(`npx ${command} ${source} --list`), source);
    const sourceHelp = await run(source, "--help");
    assert.equal(sourceHelp.code, 0, source);
    assert.ok(sourceHelp.stdout.includes("Usage:"), source);
  }
  for (const args of [[], ["other"]]) {
    const refused = await run(...args);
    assert.equal(refused.code, 2);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /codex or claude/);
  }
});

test("the installed command passes on the exit codes of both tools", async () => {
  const codex = await run("codex", "--unknown", "--report-format", "json");
  assert.equal(codex.code, 2);
  assert.equal(codex.stdout, "");
  assert.equal(JSON.parse(codex.stderr).code, "CLI_UNKNOWN_OPTION");
  const claude = await run("claude", "--unknown");
  assert.equal(claude.code, 2);
  assert.ok(claude.stderr.includes("USAGE"));
});

test("the installed command exports Codex sessions to every format", async () => {
  const timestamp = "2026-08-01T10:00:00Z";
  const codexHome = path.join(temp, "codex home");
  await writeJsonl(path.join(codexHome, "sessions", "rollout-1.jsonl"), [
    { type: "session_meta", timestamp, payload: { id: "npm-package-1", cwd: "/Synthetic/Project", timestamp } },
    { type: "response_item", timestamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Synthetic question." }] } },
    { type: "response_item", timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic answer." }] } },
  ]);
  const output = path.join(temp, "codex export");
  const result = await run("codex", "--codex-home", codexHome, "--all", "--profile", "complete", "--format", "docx,pdf", "--out", output, "--report-format", "json");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(JSON.parse(result.stdout).kind, "export-result");
  const files = await filesBelow(output);
  for (const extension of [".md", ".html", ".docx", ".pdf", ".jsonl"]) assert.ok(files.some((name) => name.endsWith(extension)), extension);
  assert.equal(files.includes("EXPORT_INCOMPLETE.txt"), false);
});

test("the installed command exports Claude Code sessions to every format", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const base = { sessionId, cwd: "/work/alpha", version: "2.0.0", timestamp: "2026-08-01T10:00:00.000Z" };
  const claudeHome = path.join(temp, "claude home");
  await writeJsonl(path.join(claudeHome, "projects", "-work-alpha", `${sessionId}.jsonl`), [
    { ...base, type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "Synthetic question." } },
    { ...base, type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", model: "synthetic", content: [{ type: "text", text: "Synthetic answer." }] } },
  ]);
  const output = path.join(temp, "claude export");
  const result = await run("claude", "--claude-home", claudeHome, "--all", "--format", "docx,pdf", "--out", output, "--json");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(JSON.parse(result.stdout).exportedSessionCount, 1);
  const files = await filesBelow(output);
  for (const extension of [".md", ".html", ".docx", ".pdf", ".jsonl"]) assert.ok(files.some((name) => name.endsWith(extension)), extension);
  assert.equal(files.includes("EXPORT_INCOMPLETE.txt"), false);
});
