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

Ask in your own words, for example: "Export my Codex chats of this project as PDF." You can also call the skill directly: type `$` in Codex and choose `export-chats`, or enter `/takeyourchat:export-chats` in Claude Code.

The skill asks for source, scope and target folder. It shows the exact command and exports only after your yes.

## What it runs, reads and writes

- **Runs:** `npx codex-claude-code-chat-exporter@0.5.0`. npm downloads this fixed version on first use. The export itself runs locally and uploads nothing.
- **Reads:** the exporter opens the local session files read-only and never changes them.
- **Writes:** only the export in the folder you confirmed, besides npm's own cache.
- **Shown in the conversation:** project folder paths, the number of chats and the result message. The skill tells the assistant not to read chat content into the conversation. For single chats you run the chat list in your own terminal, because its titles can contain the beginning of a chat.

Exports can contain private messages, user names, file paths, source code and attachments. Masking of secrets is not complete. Check every file before you share it.

More about formats, profiles and limits: [Codex & Claude Code Chat Exporter](https://github.com/Ann-Diana/codex-claude-code-chat-exporter#readme).
