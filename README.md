# Claude + Codex Team
+

## 项目事实速览

本地 Claude Code + Codex CLI 多 Agent 编排器。

**运行与开发**：Node.js >=20；`npm install && npm link`，使用 `cc-team doctor/probe/plan`。

**边界与安全**：模型、第三方 API、支付渠道、桌面自动化、OCR 和外部数据源均受其自身授权、限额和兼容性约束；不要把演示数据或测试通过当作生产 SLA。禁止提交密钥、令牌、个人数据、模型文件和生产日志。许可证以仓库 LICENSE/NOTICE 及第三方组件声明为准。


一个轻量本地编排器，让 `claude` CLI 和 `codex` CLI 以多 agent 方式协作开发。

它没有 npm 依赖。默认核心流程是：

1. Claude 和 Codex 并行做只读方案。
2. 编排器把双方输出写成协作 brief。
3. 指定一个 lead agent 实施修改。
4. 另一个 agent 只读复审当前 diff。

运行记录会写到 `.multi-agent/runs/`，默认不进 git。

框架调研与选型分析见 [docs/framework-analysis.md](docs/framework-analysis.md)。
可选协作模式见 [docs/workflows.md](docs/workflows.md)。

## Quick Start

```powershell
npm run doctor
npm run probe
npm run demo
npm run modes
npm run ui
```

真实协作开发：

```powershell
node .\bin\cc-team.mjs run --workflow pair "实现一个 /health 接口，并补充测试"
```

只做双 agent 方案，不改文件：

```powershell
node .\bin\cc-team.mjs plan "重构登录模块，降低重复逻辑"
```

让 Codex 当主实现者、Claude 复审：

```powershell
node .\bin\cc-team.mjs run --lead codex "修复 flaky 测试并说明原因"
```

选择 swarm 拆解模式：

```powershell
node .\bin\cc-team.mjs run --workflow swarm "拆解并实现本地项目的设置页"
```

只做共识评审，不改文件：

```powershell
node .\bin\cc-team.mjs run --workflow consensus "评估当前架构是否适合增加插件系统"
```

启动本地 UI：

```powershell
node .\bin\cc-team.mjs ui
```

复审当前改动：

```powershell
node .\bin\cc-team.mjs review "检查当前改动是否满足需求"
```

## Commands

```text
doctor      检查 claude、codex、git 和当前工作区
probe       真实调用 claude 和 codex 做最小只读连通性测试
modes       列出可选协作模式
plan        Claude + Codex 并行只读规划
implement   先规划，再由 lead agent 实施
review      由 reviewer agent 只读复审
run         plan + implement + review 全流程
ui          启动简易本地网页控制台
help        显示帮助
```

## Useful Options

```text
--workspace <path>      指定工作区，默认当前目录
--workflow <name>       选择 pair/codex-bridge/ensemble/swarm/consensus/auto-review
--lead claude|codex     指定实现主 agent，默认 claude
--reviewer claude|codex 指定复审 agent，默认 lead 的另一方
--rounds <n>            ensemble 等多轮模式的轮数
--claude-model <model>  指定 Claude 模型，也可用 CC_TEAM_CLAUDE_MODEL
--codex-model <model>   指定 Codex 模型，也可用 CC_TEAM_CODEX_MODEL
--codex-provider <name> 指定 Codex model_provider，也可用 CC_TEAM_CODEX_PROVIDER
--claude-permission-mode <mode>
                        Claude 权限模式，默认 bypassPermissions，也可用 CC_TEAM_CLAUDE_PERMISSION_MODE
--claude-bypass-permissions
                        额外传递 Claude --dangerously-skip-permissions
--codex-sandbox <mode>  Codex 沙盒：read-only/workspace-write/danger-full-access，默认 danger-full-access
--codex-approval-policy <policy>
                        Codex 审批：untrusted/on-failure/on-request/never，默认 never
--claude-effort <level> Claude 推理强度：low/medium/high/xhigh/max，也可用 CC_TEAM_CLAUDE_EFFORT
--codex-effort <level>  Codex 推理强度：minimal/low/medium/high/xhigh，也可用 CC_TEAM_CODEX_EFFORT
--effort <level>        兼容旧参数，会尽量应用到两个 agent
--compact-strategy <s>  上下文溢出恢复策略：auto/none/artifact/agent-native/split-stage
--from <run-dir>        复用已有 run 目录
--task-file <file>      从文件读取任务
--dry-run               只生成 prompt 和命令记录，不调用模型
--analysis-only         以只读阶段运行当前 workflow，只产出阶段分析/方案，不进入实现写入
--no-quality-gate       关闭产物质量门禁和 Claude stdout 修复重试
--skip-planning         跳过初始双 agent 规划，直接用任务文本/已有阶段产物作为 brief
--skip-review           run/implement 后跳过复审
--skip-codex            跳过 Codex 分支并写入说明产物
--timeout-min <n>       单次 agent 调用超时，默认 30
--port <n>              UI 端口，默认 4768
```

UI 支持保存/选择配置预设，预设保存在 `.multi-agent/presets.json`。配置预设包含 workflow、agent、模型、provider、Claude 权限、Codex 沙盒/审批、两套推理强度、上下文压缩策略、产物质量门禁、只读阶段、dry-run、skip-planning、skip-review、skip-codex 和任务提示词。Run History 区域支持固定高度滚动、滚动到底自动加载更多，以及 `Clear` 清空 `.multi-agent/runs` 历史记录。

默认开启产物质量门禁。编排器会把输出契约追加到 agent prompt 中，允许 Claude 使用 Skill、子代理或内部计划，但最终产物必须回到 CLI 捕获的 Markdown。若 Claude 只返回“正在写入计划文件”这类状态句，编排器会保存 `.quality-failure.md` 诊断，自动用 Claude 做一次直接 stdout 修复重试；仍失败时，如果启用了接力，会交给另一位 agent 生成 fallback 产物。

默认 `--compact-strategy auto`。当某个 agent 明确因为 context window / token limit 失败时，编排器会优先让同一个 agent 以压缩提示重试：先复用 run 目录中的 artifact 和摘要，只做 targeted 文件读取，避免直接 fallback 到另一个 agent 消耗额外 token。`none` 表示失败即停止，`split-stage` 表示要求人工/上层把任务拆小，`agent-native` 用于标记优先采用该 agent/框架自己的 compact 语义。

## Safety Notes

默认面向无人值守自动化，避免 Windows sandbox helper 阻塞：

- Codex 默认使用 `codex -a never exec -s danger-full-access`
- Claude 默认使用 `claude -p --permission-mode bypassPermissions`

`--analysis-only` 是工作流/提示词层面的只读阶段，不会强制覆盖上述权限。需要硬只读时，请显式传入 `--claude-permission-mode plan --codex-sandbox read-only`。

建议在干净 git 工作区运行，并先用 `plan --dry-run` 看 prompt 是否符合预期。
