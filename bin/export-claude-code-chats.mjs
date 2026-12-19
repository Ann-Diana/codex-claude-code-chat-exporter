#!/usr/bin/env node
// Pilot CLI: export local Claude Code sessions into a project-aware archive.
import { PRODUCT_NAME } from "../lib/product-name.mjs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { exportClaudeCodeArchive, isValidClaudeSelectionKey, listClaudeCodeProjects, listRoutableClaudeSessions } from "../lib/claude-code-export.mjs";

import { displayField, isUnpairedSurrogate, unicodeEscape } from "../lib/claude-display.mjs";

export { displayField };

const VALUE_OPTIONS = new Set(["claude-home", "out", "project", "session", "profile", "format"]);
const FLAG_OPTIONS = new Set(["all", "include-tools", "no-redact-markdown", "list", "list-sessions", "json", "help"]);

export function parseClaudeCodeArgs(argv) {
  const args = { format: [], session: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw usageError(`Unexpected argument: ${token}`);
    // Only --session takes the = form: a selection key can itself start with --.
    const joined = token.startsWith("--session=");
    const name = joined ? "session" : token.slice(2);
    if (FLAG_OPTIONS.has(name)) { args[name] = true; continue; }
    if (!VALUE_OPTIONS.has(name)) throw usageError(`Unknown option: ${token}`);
    const value = joined ? token.slice("--session=".length) : argv[index + 1];
    if (value === undefined || (!joined && value.startsWith("--"))) throw usageError(`Missing value for ${token}${name === "session" ? ". For a key that starts with --, use --session=<key>" : ""}`);
    if (!joined) index += 1;
    if (name === "format") args.format.push(...value.split(","));
    else if (name === "session") {
      if (!isValidClaudeSelectionKey(value)) throw usageError("--session needs a session ID as --list-sessions prints it.");
      if (!args.session.includes(value)) args.session.push(value);
    } else args[name] = value;
  }
  if ([args.all, args.project, args.session.length].filter(Boolean).length > 1) throw usageError("Choose only one of --all, --project or --session.");
  if (args.session.length && (args.list || args["list-sessions"])) throw usageError("--session exports sessions and cannot be combined with --list or --list-sessions.");
  if (args["list-sessions"] && args.list) throw usageError("Choose only one of --list or --list-sessions.");
  if ((args.list || args["list-sessions"]) && (args.all || args.project)) throw usageError("--list and --list-sessions show everything and cannot be combined with --all or --project.");
  return args;
}

// The same characters except the line breaks JSON.stringify uses for layout;
// inside strings it already escapes C0 controls.
const JSON_UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

// JSON for terminals: parses to exactly the same values.
export function terminalJson(value) {
  return JSON.stringify(value, null, 2).replace(JSON_UNSAFE, unicodeEscape);
}

// One project per line: sessions, latest timestamp, then the working
// directory or, when none is recorded, "(unknown) " and the storage folder
// names joined by ", ". To keep these apart, a working directory that starts
// with "(" shows it as \u0028 and a comma in a folder name shows as \u002C.
export function formatProjectLine(project) {
  const where = project.cwd
    ? displayField(project.cwd, (char, index) => index === 0 && char === "(")
    : `(unknown) ${project.projectStorageDirs.map((name) => displayField(name, (char) => char === ",")).join(", ")}`;
  return `${project.sessions}\t${displayField(project.latestTimestamp)}\t${where}`;
}

// One session per line: selection key for --session, last change, working
// directory (or "(unknown)" and the project folder) and title.
export function formatSessionLine(session) {
  const where = session.cwd
    ? displayField(session.cwd, (char, index) => index === 0 && char === "(")
    : `(unknown) ${displayField(session.projectStorageDir)}`;
  return [session.selectable ? displayField(session.selectionKey) : `(no usable key) ${displayField(session.sessionId)}`, displayField(session.updatedAt), where, displayField(session.title || "(untitled)")].join("\t");
}

// A --project value crosses the process boundary as an argument. On the way,
// an unpaired UTF-16 surrogate can be replaced with U+FFFD, so the value that
// arrives may name another recorded project. The CLI therefore refuses any
// --project value with U+FFFD or an unpaired surrogate before it reads a
// source or creates output; it does not guess, decode or fall back to another
// selection. The programmatic API still compares original values exactly.
export function assertExactProjectArgument(value) {
  if (value.isWellFormed() && !value.includes("\uFFFD")) return;
  const error = new Error("--project contains U+FFFD or an unpaired UTF-16 surrogate. Such a value can change on its way into this process and could name another project, so the CLI does not use it. Export this project with exportClaudeCodeArchive from lib/claude-code-export.mjs and its original cwd value.");
  error.code = "UNSUPPORTED_PROJECT_ARGUMENT";
  throw error;
}

function usageError(message) {
  const error = new Error(message);
  error.code = "USAGE";
  return error;
}

function printHelp() {
  console.log(`${PRODUCT_NAME}
Export local Claude Code sessions (pilot)

Usage:
  node bin/export-claude-code-chats.mjs --list [--claude-home <dir>]
  node bin/export-claude-code-chats.mjs --all --out <dir> [options]
  node bin/export-claude-code-chats.mjs --project <recorded working directory> --out <dir> [options]
  node bin/export-claude-code-chats.mjs --list-sessions [--claude-home <dir>]
  node bin/export-claude-code-chats.mjs --session <selection key> --out <dir> [options]

Options:
  --claude-home <dir>     Claude Code home. Default: CLAUDE_CONFIG_DIR or ~/.claude
  --out <dir>             Output folder (required for exports)
  --profile <name>        complete (default, includes Raw JSONL) or readable
  --format <docx|pdf>     Add Word and/or PDF reading views; repeat or comma-separate
  --session <key>         Export one session by its selection key from --list-sessions; repeat for more.
                          Write --session=<key> for a key that starts with two hyphens
  --include-tools         Show tool calls and tool results in reading views
  --no-redact-markdown    Do not mask token-shaped secrets in reading views
  --json                  Print one JSON result object
  --help                  Show this help

--list prints a masked display for reading. To choose a project for --project,
parse the output of --list --json and pass the chosen entry's cwd value unchanged.
--project refuses values with U+FFFD or an unpaired UTF-16 surrogate
(UNSUPPORTED_PROJECT_ARGUMENT); see docs/claude-code-source.md.

Source transcripts are opened read-only. The Raw JSONL snapshot is the canonical copy;
Markdown, HTML, DOCX and PDF are derived reading views.`);
}

export async function runClaudeCodeCli(argv) {
  const args = parseClaudeCodeArgs(argv);
  if (args.help) { printHelp(); return null; }
  if (args.list) {
    const result = await listClaudeCodeProjects({ claudeHome: args["claude-home"] });
    if (args.json) console.log(terminalJson(result));
    else {
      for (const project of result.projects) console.log(formatProjectLine(project));
      if (result.skipped.length) console.log(`Skipped source files: ${result.skipped.length}`);
    }
    return result;
  }
  if (args["list-sessions"]) {
    const sessions = (await listRoutableClaudeSessions({ claudeHome: args["claude-home"] })).map(({ binding: _binding, ...session }) => session);
    if (args.json) console.log(terminalJson({ sessions }));
    else for (const session of sessions) console.log(formatSessionLine(session));
    return { sessions };
  }
  if (!args.all && !args.project && !args.session.length) throw usageError("Choose --all, --project <recorded working directory>, --session <id> or --list.");
  if (!args.out) throw usageError("Choose an output folder with --out <folder>.");
  if (args.project) assertExactProjectArgument(args.project);
  const result = await exportClaudeCodeArchive({
    claudeHome: args["claude-home"],
    outputDirectory: args.out,
    scope: args.all ? "all" : (args.session.length ? "sessions" : "project"),
    project: args.project,
    sessionIds: args.session.length ? args.session : undefined,
    exportProfile: args.profile || "complete",
    documentFormats: args.format,
    includeTools: Boolean(args["include-tools"]),
    redactMarkdown: !args["no-redact-markdown"],
  });
  if (args.json) {
    const { rows: _rows, ...summary } = result;
    console.log(terminalJson(summary));
  } else {
    console.log(`Exported ${result.exportedSessionCount} Claude Code session(s) from ${result.exportedProjectCount} project(s) to ${displayField(result.outputDirectory)}`);
    console.log(`Index: ${displayField(result.htmlIndexPath)}`);
    if (result.skippedSources) console.log(`Skipped source files: ${result.skippedSources} (see manifest.json)`);
  }
  return result;
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCli) {
  runClaudeCodeCli(process.argv.slice(2)).catch((error) => {
    // Only the printed text is masked; the error object and exit code stay as they are.
    console.error(displayField(`${error?.code ? `${error.code}: ` : ""}${error?.message ?? error}`));
    process.exitCode = error?.code === "USAGE" ? 2 : 1;
  });
}

export const CLI_PATH = fileURLToPath(import.meta.url);
