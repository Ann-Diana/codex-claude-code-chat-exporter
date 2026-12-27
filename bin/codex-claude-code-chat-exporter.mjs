#!/usr/bin/env node

// npm entry point. It picks one of the two command-line tools and hands over
// every remaining argument unchanged.
import fs from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PRODUCT_NAME } from "../lib/product-name.mjs";

const COMMAND = "codex-claude-code-chat-exporter";
const SOURCES = new Map([
  ["codex", "./export-codex-project-chats.mjs"],
  ["claude", "./export-claude-code-chats.mjs"],
]);
const USAGE = `Usage:
  npx ${COMMAND} codex <options>    Codex sessions
  npx ${COMMAND} claude <options>   Claude Code sessions

Examples:
  npx ${COMMAND} codex --list
  npx ${COMMAND} claude --list
  npx ${COMMAND} codex --all --profile readable --out <dir>

Show all options of one source:
  npx ${COMMAND} codex --help
  npx ${COMMAND} claude --help
Those examples start with "node ... .mjs"; use the npx commands above instead.`;

async function packageVersion() {
  return JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8")).version;
}

const [source, ...rest] = process.argv.slice(2);
if (SOURCES.has(source)) {
  const tool = fileURLToPath(new URL(SOURCES.get(source), import.meta.url));
  // Both tools run only when they are the started script, and Codex reads its arguments on import.
  process.argv = [process.argv[0], tool, ...rest];
  await import(pathToFileURL(tool).href);
} else if (source === "--version" || source === "-v") {
  console.log(await packageVersion());
} else if (source === "--help" || source === "-h") {
  console.log(`${PRODUCT_NAME} ${await packageVersion()}\n\n${USAGE}`);
} else {
  console.error(`${source === undefined ? "Choose a source" : "Unknown source"}: codex or claude.\n\n${USAGE}`);
  process.exitCode = 2;
}
