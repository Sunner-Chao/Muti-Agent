# Claude + Codex 多 Agent 框架分析

目标目录：`D:\pro_sunner\demo_vscode\Multi-Agent`

本文基于当前调研过的开源项目，分析各类 Claude CLI / Codex CLI 多 agent 协作方案，并总结本仓库轻量编排器的优势。

## 总体判断

现有项目大致可以分为六类：

| 类型 | 代表项目 | 核心价值 | 主要代价 |
| --- | --- | --- | --- |
| Claude Code 插件桥接 | [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) | 在 Claude Code 内直接调用 Codex，适合以 Claude Code 为主界面的用户 | 协作入口偏 Claude Code 插件生态，不是独立编排层 |
| 实时团队编排 | [michelhelsdingen/ensemble](https://github.com/michelhelsdingen/ensemble) | Claude + Codex 通过消息总线实时协作，有 TUI、CLI、HTTP API | 需要服务进程，偏 macOS/Linux，Linux 依赖 tmux |
| 全量 agent harness | [ruvnet/ruflo](https://github.com/ruvnet/ruflo) | 提供 swarm、hooks、MCP、记忆、插件和大量预置 agent | 功能强但引入面很大，会改变工作区和 Claude Code 运行方式 |
| 任务分解型 swarm | [affaan-m/claude-swarm](https://github.com/affaan-m/claude-swarm) | 自动拆任务、并行执行、冲突检测、预算控制、质量门和回放 | 主要围绕 Claude Agent SDK，不是 Claude CLI + Codex CLI 对等协作 |
| 多模型共识评审 | [AltimateAI/claude-consensus](https://github.com/AltimateAI/claude-consensus) | 多模型独立评审，再做结构化综合，适合 code review 和 plan review | 偏评审/共识，不负责完整开发闭环 |
| 终端编码 Agent 平台 | [just-every/code](https://github.com/just-every/code) | 从 Codex fork 出更完整的终端编码体验，含 multi-agent、浏览器、Auto Review | 是替代/扩展型 CLI 平台，不是专门桥接本机 Claude CLI 与 Codex CLI |

本仓库选择的路线是：不先做“大平台”，先做一个可控、可审计、Windows 友好的本地编排器。

## 各框架启发

### openai/codex-plugin-cc

这个项目的价值在于“官方桥接”：在 Claude Code 中提供 `/codex:review`、`/codex:rescue`、`/codex:transfer` 等命令，把 Codex 放进 Claude Code 工作流。

可借鉴点：

- Codex 很适合被作为外部 reviewer 或 specialist 调用。
- “review / rescue / transfer / status / result” 说明多 agent 协作需要明确生命周期，而不是只发一条 prompt。
- Claude 作为主入口时，插件体验很好。

本仓库不直接采用插件形态，因为我们希望 Claude 和 Codex 在同一层被编排，而不是把 Codex 固定为 Claude Code 的子能力。

### ensemble

ensemble 是最接近“Claude Code + Codex 团队协作”的方案。它提供团队启动、结构化消息总线、实时 monitor、CLI 和 HTTP API，并且可以让 Claude 与 Codex 在同一任务中互相通信。

可借鉴点：

- 多 agent 不只是串行调用，更重要的是共享上下文和协作状态。
- role 配置很重要，比如 lead、worker、reviewer。
- monitor 和 run artifact 能显著提升可观察性。

本仓库没有引入 server、HTTP API 和实时 TUI，因为第一版目标是低摩擦落地。当前编排器通过 `.multi-agent/runs/` 保留每个 agent 的 prompt、stdout、stderr、命令和 brief，先满足可追溯性。

### Ruflo

Ruflo 是更重型的 harness：它强调 swarm、记忆、MCP、hooks、daemon、插件和大量预置 agent。它适合想把 Claude Code 变成完整 agentic engineering 环境的团队。

可借鉴点：

- hooks、memory、MCP 和 agent 模板是后续增强方向。
- 对复杂任务，单一 agent 很快会遇到上下文、验证、回归管理的问题。
- 自动路由和经验沉淀是长期价值。

本仓库暂时避免这些能力，因为它们会带来配置复杂度和工作区侵入。第一版先保持“一个 CLI 文件 + 无依赖 + 可删除”的形态。

### claude-swarm

claude-swarm 的强项是任务分解和并行执行。它会把复杂任务拆成依赖图，并行跑多个 agent，再经过质量门汇总。

可借鉴点：

- 对大任务，先分解再并行执行比单 agent 直接开干更稳。
- 文件冲突检测和预算控制非常关键。
- session replay 对复盘很有用。

本仓库当前采用更保守的“两方独立规划 + 单 lead 实施 + 另一方复审”，主要是为了降低并发写文件的冲突风险。等基础流程稳定后，可以增加 task graph 和并行 worker。

### claude-consensus

claude-consensus 证明了“独立意见 + 结构化综合”的价值。它不是为了让多个 agent 同时改代码，而是让多个模型分别做 review 或 plan review，再由 host 汇总。

可借鉴点：

- plan review 比直接 implementation review 更早发现方向错误。
- reviewer 之间保持独立，能减少互相污染。
- synthesis 应该结构化，而不是简单拼接。

本仓库的 plan 阶段正是采用这个思路：Claude 和 Codex 先独立规划，再生成 collaboration brief。

### just-every/code

Every Code 更像一个完整编码平台：它从 Codex 体系扩展出 multi-agent、Auto Review、浏览器集成、MCP、安全模式和更强的终端体验。

可借鉴点：

- Auto Review 应该尽量不阻塞主开发流。
- 浏览器验证、截图、运行时错误收集是前端/全栈开发的高价值能力。
- sandbox、approval 和工作区隔离必须是一等能力。

本仓库可以借鉴它的“后台复审”和“验证优先”思想，但不会替换用户已有的 Claude CLI 和 Codex CLI。

## 当前编排器的综合优势

### 1. Windows 友好

很多成熟方案偏 macOS/Linux，或者依赖 tmux、iTerm、daemon、Unix shell。当前编排器直接在 PowerShell/Windows 环境中调用 `claude` 和 `codex`，更贴合本机目录：

```text
D:\pro_sunner\demo_vscode\Multi-Agent
```

这对你的环境是很实际的优势。

### 2. 低侵入、低依赖

当前实现没有 npm 运行时依赖，不启动服务，不安装 MCP，不修改 Claude/Codex 全局配置。失败时最多留下 `.multi-agent/runs/` 里的记录文件。

这让它适合作为第一版基础设施：容易理解，容易删除，也容易扩展。

### 3. Claude 与 Codex 对等协作

插件型方案通常以某个 host 为主，比如 Claude Code 里调用 Codex，或者 Codex 里调用外部模型。当前编排器把两者都看作 agent adapter：

- `claude` 可以当 lead，也可以当 reviewer。
- `codex` 可以当 lead，也可以当 reviewer。
- `--lead claude|codex` 能按任务类型切换主实现者。

这种对等设计更适合长期扩展到 Gemini、Qwen、Kimi 或本地模型。

### 4. 默认降低并发写文件风险

真正的 swarm 很强，但多个 agent 同时改同一仓库很容易引入冲突。当前编排器采用保守闭环：

```text
Claude plan + Codex plan -> collaboration brief -> lead implement -> other review
```

也就是说，规划可以并行，写文件默认串行。这样能保留多 agent 的判断优势，同时避免早期系统被并发冲突拖垮。

### 5. 可审计、可复盘

每次运行都会记录：

- 原始 task
- Claude plan prompt 和输出
- Codex plan prompt 和输出
- collaboration brief
- implement prompt 和输出
- review prompt 和输出
- 每个 agent 实际调用命令
- stdout / stderr

这些文件是最朴素但很可靠的 observability。后续可以很自然地加 Web UI、run diff、成本统计或 session replay。

### 6. 安全边界清晰

当前策略是：

- `plan` 和 `review` 只读。
- `implement` 才允许 lead agent 写工作区。
- Codex 使用 `read-only` / `workspace-write` sandbox。
- Claude 使用 `plan` / `acceptEdits` permission mode。

这比“所有 agent 都能随时改文件”的模式更容易控制。

### 7. 适合渐进增强

这个编排器可以作为核心内核，后续分层扩展：

| 阶段 | 可以增加的能力 |
| --- | --- |
| v0.2 | JSON run manifest、配置文件、角色 prompt 模板 |
| v0.3 | 自动读取 git diff、自动生成 review summary |
| v0.4 | task decomposition，把大任务拆成 plan graph |
| v0.5 | 并行 worker，但通过文件锁或 worktree 隔离写操作 |
| v0.6 | 简易 Web/TUI monitor |
| v0.7 | 引入 MCP、浏览器验证、截图和测试报告 |
| v1.0 | 多模型 adapter，支持 Claude/Codex/Gemini/Qwen/Kimi |

## 推荐定位

当前编排器最适合定位为：

> Claude CLI 与 Codex CLI 的本地协作内核。

不是完整替代 ensemble、Ruflo 或 Every Code，而是先把最重要的协作闭环跑通：

```text
独立思考 -> 结构化共识 -> 单点实施 -> 交叉复审 -> 可追溯记录
```

这个路线务实，而且很适合你的 Windows + VS Code 项目目录。等这个内核稳定之后，再按真实痛点逐步吸收成熟框架里的能力。
