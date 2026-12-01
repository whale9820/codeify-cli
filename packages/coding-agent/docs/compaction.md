# Compaction

Compaction replaces older conversation context with a structured summary when a session approaches the model's context limit. Recent messages remain verbatim so current work keeps its immediate detail.

Use `/compact` to compact manually or configure automatic compaction in `/settings`.

## Automatic compaction

Auto-compaction runs when the reported context usage exceeds `compaction.thresholdPercent` of the model's context window (80% by default, so 800k tokens on a 1M model). The check runs after each response that ends in tool calls, before the next request in the same run, and again when the run ends. A hard context-overflow error from the provider compacts and retries the request once.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `compaction.enabled` | `true` | Enable automatic compaction |
| `compaction.thresholdPercent` | `80` | Percentage of the context window at which auto-compaction triggers |
| `compaction.reserveTokens` | `16384` | Token budget for generating the compaction summary |
| `compaction.keepRecentTokens` | `20000` | Preserve this much recent context verbatim |

## Branch summaries

When navigating a session tree, Codeify can summarize work from an abandoned branch before continuing elsewhere. The summary records the task, progress, decisions, remaining work, and critical context needed by the new branch.

Compaction and branch summaries are stored in the session JSONL and include usage metadata when the model reports it.
