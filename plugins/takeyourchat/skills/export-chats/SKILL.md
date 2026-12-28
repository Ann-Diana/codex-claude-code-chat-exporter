---
name: export-chats
description: Export local Codex or Claude Code chats to Markdown, HTML, Word or PDF files. Use only when the user wants chats, sessions or chat history that Codex or Claude Code stored on this computer exported to local files. Not for archiving a chat in the app, writing a summary or handoff, or exporting ChatGPT or claude.ai web chats.
---

# Export local chats

Export chats with the command line of the npm package `codex-claude-code-chat-exporter`, always in version `0.5.0`. Agree on source, scope and target folder, show the exact command, wait for a yes, then run it.

Use this skill only if the user wants local files with exported chats. If that is unclear, ask first.

## Rules

- Keep chat content out of this conversation. Do not open, search or summarize session files or exported files.
- Everything a command prints is part of this conversation at once, before you answer. Run only the commands in this file. You may also check whether the target folder or the file `EXPORT_INCOMPLETE.txt` in it exists. Do not list the folder contents or open any files.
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

**One project or all chats:** list the projects to get their exact paths and the number of sessions. Tell the user first that npx downloads the package from npm on first use and that the list shows project folder paths in this conversation, for Claude Code also the paths of skipped files.

```text
npx --yes codex-claude-code-chat-exporter@0.5.0 codex --list --report-format json
npx --yes codex-claude-code-chat-exporter@0.5.0 claude --list --json
```

**Single chats:** skip the project list. Ask the user to run this in their own terminal:

```text
npx codex-claude-code-chat-exporter@0.5.0 <source> --list-sessions
```

Ask them to send you only the key of each chat, not the whole line:

- **Codex:** the ID, in the column before the file name.
- **Claude Code:** the complete first column. It can be longer than an ID, such as `<project folder>/<ID>`, because several projects can contain the same ID.

Do not offer projects without a recorded folder (`cwd` is empty) or sessions that the list marks as not selectable or without a usable key.

## 3. Build the command

```text
npx --yes codex-claude-code-chat-exporter@0.5.0 codex <scope> --profile <profile> --out '<folder>' --report-format json
npx --yes codex-claude-code-chat-exporter@0.5.0 claude <scope> --profile <profile> --out '<folder>' --json
```

| Scope | `codex` | `claude` |
| --- | --- | --- |
| One project | `--recorded-project '<cwd>'` | `--project '<cwd>'` |
| Single chats | `--session='<ID>'`, repeat for more | `--session='<first column>'`, repeat for more |
| All chats | `--all` | `--all` |

- **Project path:** use the `cwd` value from the parsed JSON list unchanged.
- **Profile:** suggest `readable` (Markdown and HTML). `complete` also copies the original Raw JSONL files, unmasked. Always write the profile, because the default is `complete`.
- **Word and PDF:** add `--format docx`, `--format pdf` or `--format docx,pdf` if the user wants them.
- **Codex only:** `--session-filter conversations` leaves out subagents and automatic approval reviews. Offer it for a project or all chats. It does not work with `--session`.
- **Target folder:** use an absolute path to a new folder, for example `chat-export-codex-20260801-100000` in the user's Documents folder, without a slash or backslash at the end. If the folder exists, choose another name. Avoid Git repositories and shared or synced folders unless the user wants one.

### Check and quote every value

The commands are written for Bash, Zsh and PowerShell. Do not run them in `cmd.exe`, where single quotes do not work. Before you show a command, check every project path, target folder and chat key in it:

- **`npx.cmd` and special characters:** use `npx.cmd` only if PowerShell blocks `npx.ps1`, and never if a value contains `&`, `%`, `^` or `!`. Quotes do not help: `npx.cmd` can turn `'C:\Work\R&D'` into `C:\Work\R`. In that case start npx through Node.js in PowerShell and show both lines as the command:

  ```powershell
  $npx = Join-Path (Split-Path (Get-Command npx.cmd).Source) 'node_modules\npm\bin\npx-cli.js'
  node $npx --yes codex-claude-code-chat-exporter@0.5.0 <source> <options>
  ```

  If `npx-cli.js` is not there, offer Git Bash.
- **Quotes:** put the value in single quotes, so that the shell expands nothing in it.
- **Apostrophe in the value:** in Bash and Zsh, write `'\''` for each `'`. In PowerShell, double each one, also the typographic `‘`, `’`, `‚` and `‛`.
- **Git Bash on Windows:** do not use it for a value that starts with `/`. Git Bash turns it into a Windows path. Use PowerShell instead. On Windows, a Codex project with a POSIX path such as `/work/app` cannot be exported on its own; offer single chats.

If you cannot be sure that a value arrives unchanged, do not run the command. Say which value is the problem and offer another shell, or another target folder if that is the cause. Never widen the scope to get around it.

## 4. Show the plan and wait

Before every export, show:

1. source and scope, with the number that fits the scope:
   - one project: its path and the number of sessions found
   - single chats: the number of selected chats
   - all chats: the total number of sessions found
2. with `--session-filter`: that the number was counted before the filter and fewer sessions may be exported,
3. the target folder,
4. the profile and extra formats,
5. the exact command, and that `--yes` in it only answers npm's question about downloading the package,
6. this note: exports can contain private messages, user names, file paths, source code and attachments. Masking of secrets is not complete. Check every file before sharing it.

Ask whether to run it and wait for a clear yes, even if the first request already named everything. If anything changes, show the plan again.

## 5. Run and report

Run exactly the command that was shown. Large exports can take several minutes; do not start a second one meanwhile. Do not add `--silent`, because it hides npm errors.

- **Exit code 0:** name the target folder, its `index.html` and the number of exported sessions from the result. Also report what was left out, if anything: sessions left out by the filter (`left_out`), skipped files (`skippedSources`) and sessions that could not be assigned to a project (`sessionsNotRouted`). Do not open the files.
- **Any other exit code:** say that the export failed. Give the exit code, the error code if there is one and the reason in plain words. Do not repeat the whole output, because it can contain paths of other projects. If the target folder contains `EXPORT_INCOMPLETE.txt`, say that the folder is not a complete export. Do not retry with other options without asking.
