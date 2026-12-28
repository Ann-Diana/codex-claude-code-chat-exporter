---
name: export-chats
description: Export local Codex or Claude Code chats to Markdown, HTML, Word or PDF files. Use when the user wants to export, save, archive or hand off chats, sessions or chat history that Codex or Claude Code stored on this computer. Not for ChatGPT or claude.ai web chats, and not for summarizing a chat.
---

# Export local chats

Export chats with the command line of the npm package `codex-claude-code-chat-exporter`, always in version `0.5.0`. Agree on source, scope and target folder, show the exact command, wait for a yes, then run it.

## Rules

- Keep chat content out of this conversation. Do not open, search or summarize session files or exported files.
- Do not run `--list-sessions` yourself. Its titles can contain the beginning of a chat.
- Use only the options in this file. For other wishes, read the help with `codex --help` or `claude --help` after the package name. Never guess an option.
- Add `--include-tools` (tool calls and their results) or `--no-redact-markdown` (no masking of secrets) only if the user asks for it.
- Session files are the original source. Never change, move or delete them.
- If the sandbox blocks the network, the session folder or the target folder, ask for permission the usual way. Do not work around it.

## 1. Check Node.js

Run `node --version`. The exporter needs Node.js 22 or newer. If it is missing or older, say so, point to https://nodejs.org and stop. Do not install it.

## 2. Agree on source and scope

Ask only for what the user has not said yet:

- **Source:** `codex` or `claude`. For both, run two exports into two folders.
- **Scope:** one project, single chats or all chats.

Then list the projects to get their exact paths and the number of chats. Tell the user first that npx downloads the package from npm on first use and that the list shows the project folder paths in this conversation.

```text
npx --yes codex-claude-code-chat-exporter@0.5.0 codex --list --report-format json
npx --yes codex-claude-code-chat-exporter@0.5.0 claude --list --json
```

For single chats, ask the user to run this in their own terminal and to send you only the IDs:

```text
npx codex-claude-code-chat-exporter@0.5.0 <source> --list-sessions
```

## 3. Build the command

```text
npx --yes codex-claude-code-chat-exporter@0.5.0 <source> <scope> --profile <profile> --out '<folder>'
```

| Scope | `codex` | `claude` |
| --- | --- | --- |
| One project | `--recorded-project '<cwd>'` | `--project '<cwd>'` |
| Single chats | `--session='<ID>'`, repeat for more | `--session='<ID>'`, repeat for more |
| All chats | `--all` | `--all` |

- **Project path:** use the `cwd` value from the parsed JSON list unchanged.
- **Profile:** suggest `readable` (Markdown and HTML). `complete` also copies the original Raw JSONL files, unmasked. Always write the profile, because the default is `complete`.
- **Word and PDF:** add `--format docx`, `--format pdf` or `--format docx,pdf` if the user wants them.
- **Codex only:** `--session-filter conversations` leaves out subagents and automatic approval reviews. Offer it for a project or all chats. It does not work with `--session`.
- **Target folder:** use an absolute path to a new folder, for example `chat-export-codex-20260801-100000` in the user's Documents folder. If the folder exists, choose another name. Avoid Git repositories and shared or synced folders unless the user wants one.
- **Quoting:** put paths and IDs in quotes for the current shell so that nothing in them is expanded.
- **Windows PowerShell:** if it blocks `npx.ps1`, write `npx.cmd` instead of `npx`. `npx.cmd` can misread `&`, `%`, `^` and `!` in paths. If a path contains one of them, do not run it with `npx.cmd`; offer Git Bash, single chats or all chats instead.

## 4. Show the plan and wait

Before every export, show:

1. source and scope, with the project path and the number of chats from the list,
2. the target folder,
3. the profile and extra formats,
4. the exact command,
5. this note: exports can contain private messages, user names, file paths, source code and attachments. Masking of secrets is not complete. Check every file before sharing it.

Ask whether to run it and wait for a clear yes, even if the first request already named everything. If anything changes, show the plan again.

## 5. Run and report

Run exactly the command that was shown. Large exports can take several minutes; do not start a second one meanwhile. Do not add `--silent`, because it hides npm errors.

- **Exit code 0:** name the target folder, its `index.html` and the number of exported chats from the output. Do not open the files.
- **Any other exit code:** say that the export failed and show the exit code and the error output unchanged. If the target folder contains `EXPORT_INCOMPLETE.txt`, say that the folder is not a complete export. Do not retry with other options without asking.
