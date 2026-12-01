# JetBrains and ACP

Codeify runs as an [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent, so ACP clients such as JetBrains AI Assistant and Zed can use it as their coding agent.

```bash
codeify --acp
```

The client starts this command and talks to it over stdin and stdout. Do not run it by hand except for debugging; it prints nothing for humans on stdout.

## Install in JetBrains IDEs

Open **Settings > Tools > AI Assistant > Agents**, find **Codeify**, and click **Install**. The IDE downloads the pinned npm package and runs `npx codeify-coding-agent@<version> --acp`. Node.js 22.19 or newer must be on the IDE's `PATH`.

To use a local or unreleased build instead, open the AI Chat tool window, click the three-dot menu, choose **Add Custom Agent**, and add Codeify to `~/.jetbrains/acp.json`. Use the full path from `which codeify`:

```json
{
  "agent_servers": {
    "Codeify": {
      "command": "/Users/you/.local/bin/codeify",
      "args": ["--acp"]
    }
  }
}
```

## Sign-in

Codeify shares credentials with the terminal CLI (`~/.codeify/agent/auth.json`) and also honors `CODEIFY_API_KEY`. If you already signed in with `codeify`, the IDE needs nothing else.

Otherwise the IDE offers two methods:

| Method | What happens |
| --- | --- |
| Sign in with Codeify | Codeify opens codeify.cc in your browser and completes OAuth. |
| Sign in from a terminal | The IDE runs `codeify --login` in a terminal, where you choose OAuth or paste an API key. |

`codeify --login` also works on its own to replace the saved credential.

## Modes

Choose the mode from the agent's mode selector in the chat:

| Mode | Behavior |
| --- | --- |
| Ask (default) | Reading, listing, and searching run freely. Edits, writes, shell commands, background tasks, SSH, browser control, MCP and custom tools, and delegations that grant those tools ask first. File changes show a diff in the approval prompt. |
| Bypass | Every tool runs without asking, like the terminal CLI. |

**Always allow** and **Always reject** apply to that tool for the rest of the chat session.

## What the IDE shows

- Streaming replies and reasoning.
- Tool calls with file locations, live command output, and before/after diffs for edits and writes.
- Model and reasoning-level selectors populated from the Codeify catalog.
- Prompt templates and skills as slash commands (`/name` and `/skill:name`).
- Saved sessions. Sessions started in the IDE are stored with CLI sessions and can be reopened from either.

## Limits

- MCP servers configured in the IDE are not forwarded; Codeify uses its own `~/.codeify/agent/mcp.json`.
- Project-local resources load only for folders already trusted in the CLI, or when `defaultProjectTrust` is `always`.
- The agent's `request_user_input` question tool is not available; the model asks in its reply instead.
