# TakeYourChat

**You decide where the conversation goes.**

A plugin for Codex and Claude Code with one skill, `export-chats`. It exports the chats that Codex or Claude Code stored on your computer to Markdown, HTML, Word and PDF.

> Unofficial project. Not affiliated with, endorsed by or supported by OpenAI or Anthropic.

## Requirements

- Node.js 22 or newer, with npm
- Codex or Claude Code with local chats on the same computer

## Install

Codex:

```text
codex plugin marketplace add Ann-Diana/codex-claude-code-chat-exporter
codex plugin add takeyourchat@ann-diana
```

Claude Code:

```text
claude plugin marketplace add Ann-Diana/codex-claude-code-chat-exporter
claude plugin install takeyourchat@ann-diana
```

Start a new session afterwards.

## Use

Ask in your own words, for example:

- "Export my Codex chats of this project as PDF."
- "Export a single Claude Code chat as a Word file." You pick the chat from a list in your own terminal.
- "Export all my Claude Code chats to Markdown and HTML."

You can also call the skill directly: type `$` in Codex and choose `export-chats`, or enter `/takeyourchat:export-chats` in Claude Code.

The skill asks for source, scope and target folder, shows the exact command and tells the assistant to export only after your yes. This is an instruction, not a technical barrier. The permission prompts of Codex and Claude Code still apply.

The command contains `--yes`. It only answers npm's question whether to download the package. It does not confirm the export.

## What it runs, reads and writes

- **Runs:** `npx codex-claude-code-chat-exporter@0.5.0`. npm downloads this fixed version on first use. The export itself runs locally and uploads nothing.
- **Reads:** the exporter opens the local session files read-only and never changes them.
- **Writes:** only the export in the folder you confirmed, besides npm's own cache.
- **Visible before you confirm:** for one project or all chats, the assistant first lists your projects. This puts the paths of all recorded project folders, the number of sessions and dates into the conversation, for Claude Code also the paths of skipped files, which can contain chat IDs. The assistant sees this output even if its answer does not repeat it.
- **Visible after the export:** the target folder, the number of exported and left-out sessions or an error message.
- **Not meant for the conversation:** chat content. The skill tells the assistant not to open session files or exports. For single chats you run the chat list in your own terminal, because its titles can contain the beginning of a chat.

Exports can contain private messages, user names, file paths, source code and attachments. Masking of secrets is not complete. Check every file before you share it.

The [privacy policy](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/blob/main/plugins/takeyourchat/PRIVACY.md) explains who can see which data and how long it is kept.

## Help

- **The export does not start:** check with `node --version` that Node.js 22 or newer is installed.
- **The target folder contains `EXPORT_INCOMPLETE.txt`:** the export is not complete. Export again into a new folder.
- **Questions and bugs:** [open an issue](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/issues). Issues are public, so do not attach chats or exports.
- **Security problems:** follow the [security policy](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/blob/main/SECURITY.md#reporting-a-vulnerability).

More about formats, profiles and limits: [Codex & Claude Code Chat Exporter](https://github.com/Ann-Diana/codex-claude-code-chat-exporter#readme).
