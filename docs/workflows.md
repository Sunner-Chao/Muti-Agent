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

UI 支持选择 workflow、lead、reviewer、轮数、模型、provider、Claude 权限、Codex 沙盒/审批、两套推理强度、分析阶段、dry-run、skip-review 和 skip-codex，并能查看 `.multi-agent/runs/` 下的历史产物。

当用 `--workspace` 指向具体项目启动 UI 时，阶段预设会自动把目标项目路径和该项目的 `.multi-agent/runs` 注入提示词。例如：

```powershell
node .\bin\cc-team.mjs ui --workspace "D:\pro_sunner\demo_vscode\SynthChat-V1.0.0"
```

内置的 7 个中文预设适合桌面 agent 项目成熟化：

```text
项目体检        consensus，只读阶段
主流能力矩阵    consensus，只读阶段，需要联网检索官方文档
链路测试设计    pair，只读阶段
测试闭环实现    ensemble --rounds 2，可写入
功能组修复      ensemble --rounds 2，可写入
成熟化升级      swarm --rounds 2，可写入
最终复审        auto-review，只读阶段
```

## Probe And Models

`doctor` 只检查 CLI 是否存在；`probe` 会真实调用 Claude 和 Codex 做最小只读请求：

```powershell
node .\bin\cc-team.mjs probe
```

如果你的 Claude 或 Codex 网关需要指定模型，可以在 CLI 或 UI 中填写：

```powershell
node .\bin\cc-team.mjs probe --claude-model sonnet --codex-model gpt-5.5 --codex-provider yujianwudi
node .\bin\cc-team.mjs run --workflow pair --claude-model sonnet --claude-effort high --codex-model gpt-5.5 --codex-provider yujianwudi --codex-effort xhigh "实现任务"
```

也可以用环境变量设置默认值：

```powershell
$env:CC_TEAM_CLAUDE_MODEL = "sonnet"
$env:CC_TEAM_CODEX_MODEL = "gpt-5.5"
$env:CC_TEAM_CODEX_PROVIDER = "yujianwudi"
$env:CC_TEAM_CLAUDE_EFFORT = "high"
$env:CC_TEAM_CODEX_EFFORT = "xhigh"
```

Claude 和 Codex 的推理强度是分开的：

```text
Claude: low, medium, high, xhigh, max
Codex:  minimal, low, medium, high, xhigh
```

`--claude-effort` 会传给 Claude 的原生 `--effort` 参数；`--codex-effort` 会通过 Codex 配置 `model_reasoning_effort` 传给 Codex。旧参数 `--effort` 仍然保留，会尽量应用到两个 agent 都接受的值。

## Compact And Long Runs

长任务不要只看最终 artifact。每个 agent 子进程都会在终端、UI live steps、`events.ndjson` 和 `status.json` 中记录：

- `start/running/exit`
- agent、PID、elapsed
- stdout/stderr 大小
- 最近一次输出变化 `lastOutput`
- Codex `-o` artifact 的大小和更新时间

默认压缩策略是：

```powershell
node .\bin\cc-team.mjs run --compact-strategy auto "大型阶段任务"
```

当 Codex/Claude 明确报 context window 或 token limit 时，编排器不会直接 fallback 到另一个 agent。它会先让同一个 agent 用 compact retry 重跑：优先读取已有 run artifact、摘要和 task，避免重复全仓库扫描或广泛联网。可选值：

```text
auto          自动同 agent 压缩重试
artifact      明确使用已有 artifact/摘要恢复
agent-native  标记优先使用该 agent/框架的原生 compact 语义
split-stage   不重试，提示应拆分阶段
none          关闭压缩恢复，失败即停止
```

## Presets

UI 的 Task 面板支持保存配置预设。预设包含 workflow、lead、reviewer、rounds、timeout、模型、provider、Claude 权限、Codex 沙盒/审批、两套 effort、compact strategy、产物质量门禁、分析阶段、dry-run、skip-planning、skip-review、skip-codex 和 prompt。

预设文件位于：

```text
.multi-agent/presets.json
```

## Run History

UI 的 Run History 面板现在固定高度显示，向下滚动会分页加载更多历史记录。点击 `Clear` 会清空当前 workspace 下的 `.multi-agent/runs`，不会删除项目代码或 `.multi-agent/README.md`。

## Artifact Quality Gate

默认开启产物质量门禁，用来处理 Claude CLI 在复杂任务里只返回状态句的问题，例如：

```text
正在整合所有文件信息，写入计划文件。
```

门禁会做三件事：

1. 给 agent prompt 追加输出契约：允许 Claude 使用 Skill、子代理、计划工具或草稿文件，但最终产物必须回到 CLI 捕获的 Markdown。
2. 检查空产物、状态句产物、过短阶段产物，并把诊断写入 `.quality-failure.md`，同时保留 `.invalid-before-quality-recovery.md`。
3. Claude 产物不合格时自动进行一次“直接 stdout”修复重试；仍不合格且启用了接力时，再交给另一位 agent 生成 fallback 产物。

如需临时关闭：

```powershell
node .\bin\cc-team.mjs run --no-quality-gate "特殊短输出任务"
$env:CC_TEAM_QUALITY_GATE = "0"
```

## Analysis Only Stages

`--analysis-only` 会把当前 workflow 转成分析阶段产物：

```powershell
node .\bin\cc-team.mjs run --analysis-only --workflow pair "设计测试方案，不改代码"
```

这种模式要求 agent 在提示词层面不改代码，但不会强制覆盖默认的自动化权限。默认仍是 Claude `bypassPermissions`、Codex `danger-full-access`/`never`。需要硬只读时，请显式传入 `--claude-permission-mode plan --codex-sandbox read-only`。
