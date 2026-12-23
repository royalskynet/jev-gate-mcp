# Jev Gate

[繁體中文](README.md) · **English**

**Help your AI assistant read less noise with governed cloud judgment.**

Coding assistants often receive long logs, search results, and tool output.
Jev Gate judges which parts matter to the current task, so less unrelated text
reaches the conversation. It also provides task classification and review
advice for Claude Code and Codex.

## What does it do?

| Situation | What Jev Gate does |
|---|---|
| A tool returns a wall of logs | Keeps relevant passages and removes noise where the host supports it |
| A conversation grows long | Shortens tool records where supported, keeping retained text verbatim |
| You need to assign work or check completion | Offers classification and review advice; completion still requires execution evidence |

For example, a tool might return hundreds of repeated messages while you are
looking for one error. Jev Gate aims to retain the useful clues and reduce the
repetition. It can make mistakes, so its judgments cannot authorize actions.

This project no longer uses a local model; every judgment is redacted and then sent through the cloud cascade.

## How is a long conversation compacted?

In Claude Code, compaction fires automatically at 60% of the context window or 200K tokens, whichever comes first:

1. JEV drops old tool records first; conversation text stays verbatim.
2. If that saves under 30%, more than 60K tokens remained after the last pass, or JEV fails, Claude Code's built-in summary compaction runs instead.

This "drop tool records first, summarise late" hybrid follows the JetBrains Research paper [The Complexity Trap](https://arxiv.org/abs/2508.21433) (arXiv 2508.21433). It found that dropping old tool output alone matches LLM summarization at half the cost, and a hybrid cuts cost a further 7% against dropping alone and 11% against summarization alone. Thresholds and measurements are in [ADR 0004](docs/adr/0004-jev-then-builtin-reset.md).

## How does the JEV cascade route requests?

Every judgment request follows the same cloud path:

1. Secret redaction and PII scrubbing.
2. Zen Jev free tier.
3. OpenRouter account 1.
4. OpenRouter account 2.
5. The free pool.

The local cascade daemon is only a shared HTTP entry point and cache; it does
not run inference locally. Legacy `x-jev-mode: laya-only` requests are not
routed to any model and receive 503 `LOCAL_ONLY_UNAVAILABLE`. Remote callers
outside the cloud-caller allowlist receive the same response.

## Before you start

- **Cost:** OpenRouter calls may cost money when the Zen free tier is unavailable. This is not an entirely free mode.
- **Privacy:** state is redacted and PII-scrubbed before it leaves for a cloud provider; a scrub failure never sends the original text.
- **Availability:** when every cloud layer fails, each caller follows its own fail-open or fallback design. No local model takes over.

## Get started

You need Node.js 22 or 24 and a configured JEV credential.

```sh
git clone https://github.com/royalskynet/jev-gate-mcp.git
cd jev-gate-mcp
npm install
```

Then connect your assistant:

- **Claude Code:** follow the [MCP setup](gateway/README.md#claude-code). For pruning and compaction, also follow the [plugin setup](docs/REFERENCE.en.md#install).
- **Codex:** follow the [Codex setup](gateway/README.md#codex). Host capabilities differ from Claude Code.
- **Already installed:** update the checkout or plugin your host actually uses, then restart its MCP process or session. MCP is the bridge that lets the assistant access these tools.

See [routing and configuration](docs/REFERENCE.en.md#cloud-routing) for cloud routing and advanced settings.

## More information

| Looking for | Read |
|---|---|
| Host capabilities and setup | [Connection guide, Traditional Chinese](docs/zh-TW/README.md) |
| Model routing, saved data, advanced settings | [Technical reference](docs/REFERENCE.en.md) |
| MCP interfaces and development | [Gateway documentation](gateway/README.md) |
| Test results and implementation history | [Development log, Traditional Chinese](docs/DEVLOG.md) |
| Bug reports and progress | [GitHub Issues](https://github.com/royalskynet/jev-gate-mcp/issues) |

