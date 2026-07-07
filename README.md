# Claude + Codex Team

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
--claude-effort <level> Claude 推理强度：low/medium/high/xhigh/max，也可用 CC_TEAM_CLAUDE_EFFORT
--codex-effort <level>  Codex 推理强度：minimal/low/medium/high/xhigh，也可用 CC_TEAM_CODEX_EFFORT
--effort <level>        兼容旧参数，会尽量应用到两个 agent
--from <run-dir>        复用已有 run 目录
--task-file <file>      从文件读取任务
--dry-run               只生成 prompt 和命令记录，不调用模型
--skip-review           run/implement 后跳过复审
--timeout-min <n>       单次 agent 调用超时，默认 30
--port <n>              UI 端口，默认 4768
```

UI 支持保存/选择配置预设，预设保存在 `.multi-agent/presets.json`。Run History 区域支持固定高度滚动、滚动到底自动加载更多，以及 `Clear` 清空 `.multi-agent/runs` 历史记录。

## Safety Notes

`plan` 和 `review` 使用只读/计划模式。`run` 和 `implement` 会允许 lead agent 修改工作区：

- Codex lead 使用 `codex exec -s workspace-write -a never`
- Claude lead 使用 `claude -p --permission-mode acceptEdits`

建议在干净 git 工作区运行，并先用 `plan --dry-run` 看 prompt 是否符合预期。
