# Research Notes: Claude CLI + Codex CLI Multi-Agent Development

This workspace implements a small local orchestrator rather than vendoring a large framework. The design borrows the parts that are most useful on Windows: CLI adapters, role prompts, durable run artifacts, and reviewer/implementer separation.

## Mature or Relevant Open-Source Projects

| Project | Why it matters | Takeaway for this repo |
| --- | --- | --- |
| [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) | Official OpenAI plugin that exposes Codex inside Claude Code. It is the most direct Claude Code/Codex bridge. | Good when Claude Code is the primary UI and Codex is a delegated specialist. |
| [michelhelsdingen/ensemble](https://github.com/michelhelsdingen/ensemble) | A Claude Code + Codex teamwork setup with tmux-style multi-agent coordination. | Strong collaboration pattern, but less ideal as-is for this Windows workspace because tmux-first flows assume a Unix-like terminal. |
| [ruvnet/ruflo](https://github.com/ruvnet/ruflo) | A large Claude Code orchestration project with swarm-style agents, hooks, and workflow automation. | Useful prompt/workflow inspiration; too heavy for a first local Claude/Codex bridge. |
| [affaan-m/claude-swarm](https://github.com/affaan-m/claude-swarm) | Multi-agent orchestration for Claude Code with specialized workers. | Confirms the practical value of explicit roles and persistent run logs. |
| [AltimateAI/claude-consensus](https://github.com/AltimateAI/claude-consensus) | Consensus-oriented multi-model review for Claude Code. | The "ask several models, then synthesize/review" loop maps well to Claude + Codex. |
| [just-every/code](https://github.com/just-every/code) | A multi-agent coding CLI that can coordinate different coding agents. | Useful reference for tool-agnostic agent adapters. |

## Local Architecture Chosen

The local implementation uses a simple four-step loop:

1. **Plan in parallel**: Claude and Codex each inspect the task in read-only mode and produce independent plans.
2. **Write a collaboration brief**: The orchestrator stores both plans and creates a deterministic brief file.
3. **Implement with one lead**: The selected lead agent receives the task plus both plans and is allowed to edit the workspace.
4. **Review with the other agent**: The reviewer inspects the current diff in read-only mode and reports findings.

This gives us the core benefit of multi-agent development without introducing a service, database, tmux dependency, or long-running background daemon.
