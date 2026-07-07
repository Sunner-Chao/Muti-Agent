# Workflow Modes

本地编排器现在把多个成熟项目的协作形态汇聚成可选 workflow。它们不是直接安装外部框架，而是在本机 `claude` / `codex` CLI 之上复刻可控的协作模式。

## pair

来源启发：`claude-consensus` 的独立意见 + 本地 handoff。

流程：

```text
Claude plan + Codex plan -> collaboration brief -> lead implement -> reviewer review
```

适合日常开发。规划并行，写文件串行，风险最低。

```powershell
node .\bin\cc-team.mjs run --workflow pair "实现任务"
```

## codex-bridge

来源启发：`openai/codex-plugin-cc`。

流程：

```text
Claude/Codex plan -> Codex specialist advice -> Claude implement -> Codex review
```

适合你希望 Claude 主导开发，同时让 Codex 扮演外部专家、reviewer 或 rescue advisor 的任务。

```powershell
node .\bin\cc-team.mjs run --workflow codex-bridge "修复复杂 bug"
```

## ensemble

来源启发：`ensemble`。

流程：

```text
Plan -> implement round 1 -> review round 1 -> implement round 2 -> review round 2 ...
```

适合需要多轮推进的任务。默认 2 轮，可以用 `--rounds` 调整。

```powershell
node .\bin\cc-team.mjs run --workflow ensemble --rounds 2 "完善模块并处理 reviewer 反馈"
```

## swarm

来源启发：`claude-swarm` 和 `Ruflo`。

流程：

```text
Claude decompose + Codex decompose -> swarm brief -> lead implement -> reviewer review
```

适合任务较大、需要先拆解依赖和风险的开发。当前版本保持单工作区串行写入，避免多个 agent 同时改文件。

```powershell
node .\bin\cc-team.mjs run --workflow swarm "拆解并实现设置中心"
```

## consensus

来源启发：`claude-consensus`。

流程：

```text
Claude plan + Codex plan -> Claude review + Codex review -> lead synthesis
```

适合架构评估、方案评审、PR 计划评审。这个模式默认不改文件。

```powershell
node .\bin\cc-team.mjs run --workflow consensus "评估是否应该引入插件系统"
```

## auto-review

来源启发：`Every Code` 的 Auto Review。

流程：

```text
Plan -> lead implement -> Claude review + Codex review in parallel
```

适合你想快速让一个 agent 写，再让两个 agent 同时做质量检查的任务。

```powershell
node .\bin\cc-team.mjs run --workflow auto-review "实现功能并进行双 agent 复审"
```

## UI

启动本地控制台：

```powershell
node .\bin\cc-team.mjs ui
```

默认地址：

```text
http://127.0.0.1:4768
```

UI 支持选择 workflow、lead、reviewer、轮数、dry-run 和 skip-review，并能查看 `.multi-agent/runs/` 下的历史产物。

## Probe And Models

`doctor` 只检查 CLI 是否存在；`probe` 会真实调用 Claude 和 Codex 做最小只读请求：

```powershell
node .\bin\cc-team.mjs probe
```

如果你的 Claude 或 Codex 网关需要指定模型，可以在 CLI 或 UI 中填写：

```powershell
node .\bin\cc-team.mjs probe --claude-model sonnet --codex-model gpt-5.5
node .\bin\cc-team.mjs run --workflow pair --claude-model sonnet --claude-effort high --codex-effort xhigh "实现任务"
```

也可以用环境变量设置默认值：

```powershell
$env:CC_TEAM_CLAUDE_MODEL = "sonnet"
$env:CC_TEAM_CODEX_MODEL = "gpt-5.5"
$env:CC_TEAM_CLAUDE_EFFORT = "high"
$env:CC_TEAM_CODEX_EFFORT = "xhigh"
```

Claude 和 Codex 的推理强度是分开的：

```text
Claude: low, medium, high, xhigh, max
Codex:  minimal, low, medium, high, xhigh
```

`--claude-effort` 会传给 Claude 的原生 `--effort` 参数；`--codex-effort` 会通过 Codex 配置 `model_reasoning_effort` 传给 Codex。旧参数 `--effort` 仍然保留，会尽量应用到两个 agent 都接受的值。

## Presets

UI 的 Task 面板支持保存配置预设。预设包含 workflow、lead、reviewer、rounds、timeout、模型、两套 effort、dry-run、skip-review 和 prompt。

预设文件位于：

```text
.multi-agent/presets.json
```

## Run History

UI 的 Run History 面板现在固定高度显示，向下滚动会分页加载更多历史记录。点击 `Clear` 会清空当前 workspace 下的 `.multi-agent/runs`，不会删除项目代码或 `.multi-agent/README.md`。
