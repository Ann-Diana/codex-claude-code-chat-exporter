# Privacy policy for TakeYourChat

Last updated: 29 December 2026

TakeYourChat is a plugin for Codex and Claude Code. It exports chats that are stored on your computer to files on your computer.

**In short:** the developer receives no chats, no exports and no usage data from the plugin. There is no account, no server, no tracking and no telemetry.

This policy covers the plugin and the npm package `codex-claude-code-chat-exporter` that it starts. The developer is Annette-Diana Majchrowicz ([Ann-Diana](https://github.com/Ann-Diana) on GitHub).

## What data is processed and why

Everything in this table happens on your computer.

| Data | Purpose |
| --- | --- |
| Local session files of Codex or Claude Code, for Codex also its session index. To find the right chats, the exporter also checks files that you do not export in the end. | List projects and chats, create the export |
| Project folder paths, number of sessions and dates | Let you choose what to export |
| Target folder, formats and other options | Run the export you asked for |

Chats can contain personal data of any kind, such as names, messages, file paths, source code, images or passwords that someone typed into a chat. The exporter does not evaluate this data. It copies what belongs to your selection into the export. Masking of secrets in the export is not complete.

The exporter only reads the original session files. It never changes or deletes them.

## Who receives data

- **The developer:** nothing from the plugin. GitHub and npm show the developer total numbers, such as downloads, but not who you are.
- **The AI provider you use in Codex or Claude Code, such as OpenAI or Anthropic:** everything that appears in the conversation. This includes your request, project folder paths, number of sessions, dates, chat IDs, the target folder and the result or error message. The skill tells the assistant not to open chats or exports. This is an instruction, not a technical barrier. The privacy terms of your provider apply.
- **GitHub and npm:** GitHub provides the plugin and npm provides the exporter. When they are downloaded or checked for updates, these services receive technical data such as your IP address. The privacy policies of [GitHub](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement) and [npm](https://docs.npmjs.com/policies/privacy) apply.

The export itself uploads nothing. If you choose a synced or shared folder as the target, that service receives the files.

## How long data is kept

- **Exports:** stay in the folder you chose until you delete them.
- **npm on your computer:** keeps the downloaded package in its cache and writes log files. The logs contain the command that was run, including project paths, chat IDs and the target folder. By default, npm keeps the last 10 log files.
- **Your conversation with the assistant:** is kept by Codex or Claude Code and your AI provider under their own rules.
- **The developer:** keeps nothing from the plugin, because nothing arrives.

## Your choices

- You choose the source, the scope and the target folder. The skill tells the assistant to export only after your yes.
- To keep project paths out of the conversation, run the exporter in your own terminal without the plugin. The [README](https://github.com/Ann-Diana/codex-claude-code-chat-exporter#readme) shows how.
- You can delete exports and npm's cache and logs at any time.
- You can uninstall the plugin at any time. Your chats and exports stay where they are.

## Questions

[Open an issue](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/issues) on GitHub. Issues are public and show your GitHub name, so do not include chats, exports or other private data. You can edit your own issue later or ask there for its removal.

For security problems, follow the [security policy](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/blob/main/SECURITY.md#reporting-a-vulnerability).

## Changes

Changes to this policy appear in this file with a new date. Earlier versions stay visible in the [file history](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/commits/main/plugins/takeyourchat/PRIVACY.md).
