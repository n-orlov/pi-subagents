# pi-subagents

Pi extension providing a complete subagent framework — synchronous delegation, background (fire-and-forget) execution with log capture, and automatic completion notifications.

## Tools

| Tool | Mode | Description |
|------|------|-------------|
| `subagent` | Sync | Delegate tasks to specialized agents. Supports single, parallel, and chain modes. |
| `bg_agent` | Async | Launch a task in the background. Returns immediately. Notifies when done. |
| `bg_status` | Query | Check status of running/completed background tasks. |

## Features

- **Fire-and-forget**: `bg_agent` spawns a subagent and returns instantly — the main session continues working
- **Completion notifications**: When a background task finishes, a message is injected into the conversation (with `triggerTurn: true` so the LLM sees it)
- **Full log capture**: Every execution writes a Markdown log file with tool calls, results, and usage stats — accessible via `read`
- **Parallel execution**: `subagent` supports running multiple agents concurrently
- **Chain mode**: Sequential agent execution with `{previous}` output placeholders

## Install

### As a pi package

```bash
pi install git:github.com/n-orlov/pi-subagents
```

### Manual

Clone into your extensions directory:

```bash
git clone https://github.com/n-orlov/pi-subagents ~/.pi/agent/extensions/pi-subagents
```

Then `/reload` in pi.

## Usage

### Background agent (async)

The LLM uses `bg_agent` to launch independent tasks:

```
Use bg_agent with the "worker" agent to research X while I continue working on Y
```

The tool returns immediately with a task ID and log path. When the task completes, a notification appears in the conversation.

### Sync subagent

```
Use subagent with the "reviewer" agent to check my code changes
```

Blocks until the subagent completes, then returns the full output.

### Check status

```
Use bg_status to see how my background tasks are doing
```

## Agents

Agents are discovered from:
- `~/.pi/agent/agents/` (user scope)
- `.pi/agents/` (project scope, requires confirmation)

Each agent is a Markdown file with optional frontmatter:

```markdown
---
description: Code review specialist
model: anthropic/claude-sonnet-4-5
tools: read,bash,edit
---

You are a code reviewer. Analyze code for bugs, style issues, and suggest improvements.
```

## Log Format

Background tasks write Markdown logs to `/tmp/pi-bg-agents-<pid>/`:

```markdown
# Background Agent Log: bg-1-abc123

- **Agent:** worker
- **Task:** Do something
- **Started:** 2024-01-01T00:00:00Z

---

### Tool Call: `bash`
\```json
{"command": "ls -la"}
\```

### Tool Result: `bash`
\```
total 42
...
\```

## Turn 1 — Assistant

Here's what I found...

---

## Summary
- **Status:** completed
- **Duration:** 12.3s
- **Turns:** 2
- **Cost:** $0.0042
```

## License

MIT
