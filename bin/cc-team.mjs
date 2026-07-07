#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";

const AGENTS = new Set(["claude", "codex"]);
const CLAUDE_EFFORTS = new Set(["", "low", "medium", "high", "xhigh", "max"]);
const CODEX_EFFORTS = new Set(["", "minimal", "low", "medium", "high", "xhigh"]);
const DEFAULT_TIMEOUT_MIN = 30;
const DEFAULT_RUN_PAGE_SIZE = 12;
const DEFAULT_UI_PORT = 4768;

const WORKFLOWS = {
  pair: {
    label: "Pair",
    source: "claude-consensus + local handoff",
    summary: "Claude and Codex independently plan, one lead edits, the other reviews.",
    edits: true,
    defaultRounds: 1
  },
  "codex-bridge": {
    label: "Codex Bridge",
    source: "openai/codex-plugin-cc",
    summary: "Claude leads the edit loop while Codex acts as specialist reviewer and rescue advisor.",
    edits: true,
    defaultRounds: 1
  },
  ensemble: {
    label: "Ensemble",
    source: "ensemble",
    summary: "A structured multi-round handoff loop with alternating implementation and review rounds.",
    edits: true,
    defaultRounds: 2
  },
  swarm: {
    label: "Swarm",
    source: "claude-swarm + Ruflo",
    summary: "Both agents decompose the task first, then the lead implements from a consolidated swarm brief.",
    edits: true,
    defaultRounds: 1
  },
  consensus: {
    label: "Consensus",
    source: "claude-consensus",
    summary: "Both agents produce independent plans or reviews, then the lead synthesizes a decision memo without editing.",
    edits: false,
    defaultRounds: 1
  },
  "auto-review": {
    label: "Auto Review",
    source: "Every Code",
    summary: "The lead implements, then Claude and Codex both review the resulting diff in parallel.",
    edits: true,
    defaultRounds: 1
  }
};

main().catch((error) => {
  console.error(`\ncc-team failed: ${error.message}`);
  if (process.env.DEBUG) {
    console.error(error.stack);
  }
  process.exitCode = 1;
});

async function main() {
  const [command = "help", ...rest] = process.argv.slice(2);

  switch (command) {
    case "doctor":
      await doctor(parseOptions(rest));
      break;
    case "probe":
      await commandProbe(parseOptions(rest));
      break;
    case "modes":
      commandModes(parseOptions(rest));
      break;
    case "plan":
      await commandPlan(parseOptions(rest));
      break;
    case "implement":
      await commandImplement(parseOptions(rest));
      break;
    case "review":
      await commandReview(parseOptions(rest));
      break;
    case "run":
      await commandRun(parseOptions(rest));
      break;
    case "ui":
      await commandUi(parseOptions(rest));
      break;
    case "help":
    case "-h":
    case "--help":
      printHelp();
      break;
    default:
      throw new Error(`Unknown command "${command}". Run "cc-team help".`);
  }
}

function parseOptions(args) {
  const options = {
    _: [],
    dryRun: false,
    json: false,
    skipReview: false,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    workspace: process.cwd(),
    lead: "claude",
    workflow: "pair",
    rounds: undefined,
    claudeModel: process.env.CC_TEAM_CLAUDE_MODEL || "",
    codexModel: process.env.CC_TEAM_CODEX_MODEL || "",
    effort: process.env.CC_TEAM_EFFORT || "",
    claudeEffort: process.env.CC_TEAM_CLAUDE_EFFORT || "",
    codexEffort: process.env.CC_TEAM_CODEX_EFFORT || "",
    host: "127.0.0.1",
    port: DEFAULT_UI_PORT
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (!arg.startsWith("-")) {
      options._.push(arg);
      continue;
    }

    const [rawKey, inlineValue] = arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const key = rawKey.replace(/^--/, "");
    const nextValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      if (index >= args.length) {
        throw new Error(`Missing value for ${rawKey}`);
      }
      return args[index];
    };

    switch (key) {
      case "workspace":
        options.workspace = nextValue();
        break;
      case "lead":
        options.lead = nextValue();
        break;
      case "reviewer":
        options.reviewer = nextValue();
        break;
      case "from":
        options.from = nextValue();
        break;
      case "task-file":
        options.taskFile = nextValue();
        break;
      case "timeout-min":
        options.timeoutMin = Number(nextValue());
        break;
      case "workflow":
      case "mode":
        options.workflow = nextValue();
        break;
      case "rounds":
        options.rounds = Number(nextValue());
        break;
      case "claude-model":
        options.claudeModel = nextValue();
        break;
      case "codex-model":
        options.codexModel = nextValue();
        break;
      case "effort":
      case "reasoning-effort":
        options.effort = nextValue();
        break;
      case "claude-effort":
        options.claudeEffort = nextValue();
        break;
      case "codex-effort":
        options.codexEffort = nextValue();
        break;
      case "host":
        options.host = nextValue();
        break;
      case "port":
        options.port = Number(nextValue());
        break;
      case "dry-run":
        options.dryRun = true;
        break;
      case "json":
        options.json = true;
        break;
      case "skip-review":
        options.skipReview = true;
        break;
      default:
        throw new Error(`Unknown option "${rawKey}"`);
    }
  }

  options.workspace = resolve(options.workspace);
  if (options.effort) {
    if (!options.claudeEffort && CLAUDE_EFFORTS.has(options.effort)) {
      options.claudeEffort = options.effort;
    }
    if (!options.codexEffort && CODEX_EFFORTS.has(options.effort)) {
      options.codexEffort = options.effort;
    }
    if (!CLAUDE_EFFORTS.has(options.effort) && !CODEX_EFFORTS.has(options.effort)) {
      throw new Error("effort must be accepted by at least one agent");
    }
  }
  validateAgent("lead", options.lead);
  if (options.reviewer) validateAgent("reviewer", options.reviewer);
  validateWorkflow(options.workflow);
  validateClaudeEffort(options.claudeEffort);
  validateCodexEffort(options.codexEffort);
  if (!Number.isFinite(options.timeoutMin) || options.timeoutMin <= 0) {
    throw new Error("--timeout-min must be a positive number");
  }
  if (options.rounds !== undefined && (!Number.isFinite(options.rounds) || options.rounds < 1)) {
    throw new Error("--rounds must be a positive number");
  }
  if (!Number.isFinite(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error("--port must be between 1 and 65535");
  }

  return options;
}

async function doctor(options) {
  const workspace = resolve(options.workspace || process.cwd());
  console.log(`Workspace: ${workspace}`);

  const checks = [
    ["claude", ["--version"]],
    ["codex", ["--version"]],
    ["git", ["--version"]],
    ["node", ["--version"]]
  ];

  for (const [command, args] of checks) {
    const result = await runProcess(command, args, {
      cwd: workspace,
      timeoutMs: 15_000,
      allowFailure: true
    });
    const firstLine = result.stdout.trim().split(/\r?\n/)[0] || result.stderr.trim().split(/\r?\n/)[0];
    const status = result.code === 0 ? "ok" : "missing";
    console.log(`${status.padEnd(7)} ${command.padEnd(8)} ${firstLine}`);
  }

  const gitRoot = await runProcess("git", ["rev-parse", "--show-toplevel"], {
    cwd: workspace,
    timeoutMs: 15_000,
    allowFailure: true
  });

  if (gitRoot.code === 0) {
    console.log(`ok      git-root ${gitRoot.stdout.trim()}`);
  } else {
    console.log("warn    git-root current workspace is not inside a git repo");
  }
}

async function commandProbe(options) {
  const context = createRunContext(options, "probe", "Probe Claude and Codex CLI connectivity.");
  const probeOptions = {
    ...options,
    timeoutMin: Math.min(options.timeoutMin, 3)
  };
  writeRunManifest(context, probeOptions);

  const probes = [
    ["codex", "Return exactly CODEX_PROBE_OK. Do not inspect files."],
    ["claude", "Return exactly CLAUDE_PROBE_OK. Do not inspect files."]
  ];

  const results = [];
  for (const [agent, prompt] of probes) {
    try {
      await runAgent({
        agent,
        mode: "plan",
        prompt,
        context,
        options: probeOptions,
        label: `${agent}-probe`
      });
      results.push({ agent, ok: true });
    } catch (error) {
      const file = join(context.runDir, `${agent}-probe.error.txt`);
      writeFileSync(file, `${error.message}\n`, "utf8");
      results.push({ agent, ok: false, error: error.message });
      console.log(`failed  ${agent}-probe`);
    }
  }

  writeFileSync(join(context.runDir, "probe-summary.json"), `${JSON.stringify(results, null, 2)}\n`, "utf8");
  printRunSummary(context, "Probe complete");
  for (const result of results) {
    console.log(`${result.ok ? "ok" : "failed"}   ${result.agent}`);
  }
}

function commandModes(options) {
  if (options.json) {
    console.log(JSON.stringify(getWorkflowList(), null, 2));
    return;
  }

  console.log("Available workflows:\n");
  for (const workflow of getWorkflowList()) {
    const editFlag = workflow.edits ? "edits" : "read-only";
    console.log(`${workflow.id.padEnd(13)} ${workflow.label.padEnd(12)} ${editFlag.padEnd(9)} ${workflow.summary}`);
  }
}

async function commandPlan(options) {
  const task = loadTask(options);
  const context = createRunContext(options, "plan", task);
  writeRunManifest(context, options);
  await runPlanningRound(context, options);
  printRunSummary(context, "Plan complete");
}

async function commandImplement(options) {
  const context = options.from
    ? loadRunContext(options)
    : await createPlannedRun(options);

  await runImplementation(context, options);

  if (!options.skipReview) {
    await runReview(context, options);
  }

  printRunSummary(context, "Implementation complete");
}

async function commandReview(options) {
  const context = options.from
    ? loadRunContext(options)
    : createRunContext(options, "review", loadOptionalTask(options) || "Review the current workspace changes.");

  if (!options.from) {
    writeRunManifest(context, options);
  }
  await runReview(context, options);
  printRunSummary(context, "Review complete");
}

async function commandRun(options) {
  const task = loadTask(options);
  const context = createRunContext(options, options.workflow, task);
  writeRunManifest(context, options);
  await runWorkflow(context, options);
  printRunSummary(context, `${WORKFLOWS[options.workflow].label} workflow complete`);
}

async function commandUi(options) {
  const jobs = new Map();
  const workspace = resolve(options.workspace || process.cwd());

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, `http://${options.host}:${options.port}`);

      if (request.method === "GET" && url.pathname === "/") {
        sendHtml(response, renderUiHtml());
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/modes") {
        sendJson(response, getWorkflowList());
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/presets") {
        sendJson(response, loadPresets(workspace));
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/presets") {
        const body = await readJsonBody(request);
        sendJson(response, savePreset(workspace, body));
        return;
      }

      const presetMatch = url.pathname.match(/^\/api\/presets\/([^/]+)$/);
      if (request.method === "DELETE" && presetMatch) {
        sendJson(response, deletePreset(workspace, presetMatch[1]));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/runs") {
        const offset = Number(url.searchParams.get("offset") || 0);
        const limit = Number(url.searchParams.get("limit") || DEFAULT_RUN_PAGE_SIZE);
        sendJson(response, listRuns(workspace, { offset, limit }));
        return;
      }

      if (request.method === "DELETE" && url.pathname === "/api/runs") {
        const result = clearRunHistory(workspace);
        sendJson(response, result);
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/run") {
        const body = await readJsonBody(request);
        const job = startUiJob(body, {
          workspace,
          script: resolve(process.argv[1]),
          jobs
        });
        sendJson(response, job);
        return;
      }

      const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (request.method === "GET" && jobMatch) {
        const job = jobs.get(jobMatch[1]);
        if (!job) {
          sendJson(response, { error: "Job not found" }, 404);
          return;
        }
        sendJson(response, job);
        return;
      }

      const artifactMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/files\/(.+)$/);
      if (request.method === "GET" && artifactMatch) {
        const content = readRunArtifact(workspace, artifactMatch[1], artifactMatch[2]);
        sendText(response, content);
        return;
      }

      sendJson(response, { error: "Not found" }, 404);
    } catch (error) {
      sendJson(response, { error: error.message }, 500);
    }
  });

  await new Promise((resolveServer) => {
    server.listen(options.port, options.host, resolveServer);
  });

  console.log(`cc-team UI running at http://${options.host}:${options.port}`);
  console.log(`Workspace: ${workspace}`);
  await new Promise(() => {});
}

async function runWorkflow(context, options) {
  switch (options.workflow) {
    case "pair":
      await runPairWorkflow(context, options);
      break;
    case "codex-bridge":
      await runCodexBridgeWorkflow(context, options);
      break;
    case "ensemble":
      await runEnsembleWorkflow(context, options);
      break;
    case "swarm":
      await runSwarmWorkflow(context, options);
      break;
    case "consensus":
      await runConsensusWorkflow(context, options);
      break;
    case "auto-review":
      await runAutoReviewWorkflow(context, options);
      break;
    default:
      throw new Error(`Unknown workflow "${options.workflow}"`);
  }
}

async function runPairWorkflow(context, options) {
  await runPlanningRound(context, options);
  await runImplementation(context, options);
  if (!options.skipReview) {
    await runReview(context, options);
  }
}

async function runCodexBridgeWorkflow(context, options) {
  const bridgeOptions = {
    ...options,
    lead: "claude",
    reviewer: "codex"
  };

  await runPlanningRound(context, bridgeOptions);
  await runSpecialistReview(context, bridgeOptions, {
    agent: "codex",
    label: "codex-bridge-advice",
    title: "Codex bridge advice",
    focus: "Act like a delegated Codex specialist. Identify implementation traps, rescue paths, and verification steps before Claude edits."
  });
  await runImplementation(context, bridgeOptions, {
    label: "claude-bridge-implement",
    extra: "Codex has already produced bridge advice. Treat it as an external specialist note and address the strongest concerns."
  });
  if (!options.skipReview) {
    await runReview(context, bridgeOptions, {
      reviewer: "codex",
      label: "codex-bridge-review",
      extra: "Review as the delegated Codex reviewer after Claude's implementation."
    });
  }
}

async function runEnsembleWorkflow(context, options) {
  const rounds = options.rounds || WORKFLOWS.ensemble.defaultRounds;
  await runPlanningRound(context, options);

  for (let round = 1; round <= rounds; round += 1) {
    await runImplementation(context, options, {
      label: `${options.lead}-ensemble-implement-r${round}`,
      extra: `This is ensemble round ${round} of ${rounds}. Use prior reviews in this run directory as coordination messages.`
    });

    if (!options.skipReview) {
      await runReview(context, options, {
        label: `${getReviewer(options)}-ensemble-review-r${round}`,
        extra: `This is ensemble round ${round} of ${rounds}. Focus on whether another implementation round is needed.`
      });
    }
  }
}

async function runSwarmWorkflow(context, options) {
  console.log(`\nDecomposing task with Claude and Codex...`);
  await Promise.all([
    runAgent({
      agent: "claude",
      mode: "plan",
      prompt: buildDecompositionPrompt("claude", context),
      context,
      options,
      label: "claude-swarm-decompose"
    }),
    runAgent({
      agent: "codex",
      mode: "plan",
      prompt: buildDecompositionPrompt("codex", context),
      context,
      options,
      label: "codex-swarm-decompose"
    })
  ]);

  writeSwarmBrief(context);
  await runImplementation(context, options, {
    label: `${options.lead}-swarm-implement`,
    extra: "Use the swarm decomposition brief as the execution plan. Keep writes serialized in this workspace."
  });

  if (!options.skipReview) {
    await runReview(context, options, {
      label: `${getReviewer(options)}-swarm-review`,
      extra: "Check whether the implementation covered the decomposed subtasks and whether any dependency was skipped."
    });
  }
}

async function runConsensusWorkflow(context, options) {
  await runPlanningRound(context, options);
  await Promise.all([
    runSpecialistReview(context, options, {
      agent: "claude",
      label: "claude-consensus-review",
      title: "Claude consensus review",
      focus: "Review the task and both plans independently. Do not edit files."
    }),
    runSpecialistReview(context, options, {
      agent: "codex",
      label: "codex-consensus-review",
      title: "Codex consensus review",
      focus: "Review the task and both plans independently. Do not edit files."
    })
  ]);

  await runAgent({
    agent: options.lead,
    mode: "plan",
    prompt: buildConsensusSynthesisPrompt(options.lead, context),
    context,
    options,
    label: `${options.lead}-consensus-synthesis`
  });
}

async function runAutoReviewWorkflow(context, options) {
  await runPlanningRound(context, options);
  await runImplementation(context, options, {
    label: `${options.lead}-auto-implement`,
    extra: "After implementation, both agents will review the diff. Leave enough context for reviewers to understand verification."
  });

  if (options.skipReview) return;

  console.log(`\nRunning parallel auto-review...`);
  await Promise.all([
    runReview(context, options, {
      reviewer: "claude",
      label: "claude-auto-review",
      extra: "Run an independent background-style review of the current diff."
    }),
    runReview(context, options, {
      reviewer: "codex",
      label: "codex-auto-review",
      extra: "Run an independent background-style review of the current diff."
    })
  ]);
}

async function createPlannedRun(options) {
  const task = loadTask(options);
  const context = createRunContext(options, "run", task);
  writeRunManifest(context, options);
  await runPlanningRound(context, options);
  return context;
}

async function runPlanningRound(context, options) {
  console.log(`\nPlanning with Claude and Codex...`);
  writeFileSync(context.files.task, `${context.task.trim()}\n`, "utf8");

  const claudePrompt = buildPlanPrompt("claude", context);
  const codexPrompt = buildPlanPrompt("codex", context);

  await Promise.all([
    runAgent({
      agent: "claude",
      mode: "plan",
      prompt: claudePrompt,
      context,
      options,
      label: "claude-plan"
    }),
    runAgent({
      agent: "codex",
      mode: "plan",
      prompt: codexPrompt,
      context,
      options,
      label: "codex-plan"
    })
  ]);

  writeCollaborationBrief(context);
}

async function runImplementation(context, options, details = {}) {
  const lead = options.lead || "claude";
  const prompt = buildImplementationPrompt(lead, context, details.extra || "");
  const label = details.label || `${lead}-implement`;
  console.log(`\nImplementing with ${lead}...`);

  await runAgent({
    agent: lead,
    mode: "implement",
    prompt,
    context,
    options,
    label
  });
}

async function runReview(context, options, details = {}) {
  const reviewer = details.reviewer || getReviewer(options);
  const prompt = buildReviewPrompt(reviewer, context, details.extra || "");
  const label = details.label || `${reviewer}-review`;
  console.log(`\nReviewing with ${reviewer}...`);

  await runAgent({
    agent: reviewer,
    mode: "review",
    prompt,
    context,
    options,
    label
  });
}

async function runSpecialistReview(context, options, details) {
  console.log(`\nRunning ${details.title || `${details.agent} specialist review`}...`);
  await runAgent({
    agent: details.agent,
    mode: "review",
    prompt: buildSpecialistReviewPrompt(details.agent, context, details.focus),
    context,
    options,
    label: details.label
  });
}

async function runAgent({ agent, mode, prompt, context, options, label }) {
  validateAgent("agent", agent);

  const promptFile = join(context.runDir, `${label}.prompt.md`);
  const stdoutFile = join(context.runDir, `${label}.stdout.txt`);
  const stderrFile = join(context.runDir, `${label}.stderr.txt`);
  const resultFile = join(context.runDir, `${label}.md`);
  const commandFile = join(context.runDir, `${label}.command.txt`);

  writeFileSync(promptFile, prompt, "utf8");

  const invocation = buildInvocation(agent, mode, context.workspace, resultFile, options);
  writeFileSync(commandFile, `${formatCommand(invocation.command, invocation.args)}\n`, "utf8");

  if (options.dryRun) {
    const dryRunText = [
      `# ${label}`,
      "",
      "Dry run only. The agent was not invoked.",
      "",
      "Command:",
      "",
      "```text",
      formatCommand(invocation.command, invocation.args),
      "```",
      ""
    ].join("\n");
    writeFileSync(resultFile, dryRunText, "utf8");
    writeFileSync(stdoutFile, dryRunText, "utf8");
    writeFileSync(stderrFile, "", "utf8");
    console.log(`dry-run ${label}`);
    return;
  }

  const result = await runProcess(invocation.command, invocation.args, {
    cwd: context.workspace,
    input: prompt,
    timeoutMs: options.timeoutMin * 60_000,
    allowFailure: false
  });

  writeFileSync(stdoutFile, result.stdout, "utf8");
  writeFileSync(stderrFile, result.stderr, "utf8");

  if (agent === "claude" || !existsSync(resultFile)) {
    const output = result.stdout.trim() || result.stderr.trim();
    writeFileSync(resultFile, `${output}\n`, "utf8");
  }

  console.log(`done    ${label}`);
}

function buildInvocation(agent, mode, workspace, outputFile, options = {}) {
  if (agent === "codex") {
    const sandbox = mode === "implement" ? "workspace-write" : "read-only";
    const modelArgs = options.codexModel ? ["-m", options.codexModel] : [];
    const effortArgs = options.codexEffort ? ["-c", `model_reasoning_effort=${options.codexEffort}`] : [];
    return {
      command: "codex",
      args: [
        "-a",
        "never",
        "exec",
        ...modelArgs,
        ...effortArgs,
        "-C",
        workspace,
        "-s",
        sandbox,
        "--ephemeral",
        "--color",
        "never",
        "-o",
        outputFile,
        "-"
      ]
    };
  }

  const permissionMode = mode === "implement" ? "acceptEdits" : "plan";
  const modelArgs = options.claudeModel ? ["--model", options.claudeModel] : [];
  const effortArgs = options.claudeEffort ? ["--effort", options.claudeEffort] : [];
  return {
    command: "claude",
    args: [
      "-p",
      ...modelArgs,
      ...effortArgs,
      "--input-format",
      "text",
      "--output-format",
      "text",
      "--no-session-persistence",
      "--permission-mode",
      permissionMode,
      "--add-dir",
      workspace
    ]
  };
}

function buildPlanPrompt(agent, context) {
  return [
    `You are the ${agent} planning agent in a two-agent local coding team.`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Rules:",
    "- Do not edit files.",
    "- Inspect the repository only as needed.",
    "- Prefer the existing architecture and test style.",
    "- Assume another agent will independently create a plan.",
    "",
    "Return concise Markdown with these sections:",
    "- Understanding",
    "- Proposed implementation",
    "- Files likely to change",
    "- Tests or verification",
    "- Risks and open questions"
  ].join("\n");
}

function buildImplementationPrompt(agent, context, extra = "") {
  const brief = readIfExists(context.files.brief);
  const workflow = WORKFLOWS[context.workflow] || WORKFLOWS.pair;
  return [
    `You are the ${agent} lead implementation agent in a Claude + Codex local coding team.`,
    "",
    `Workflow: ${workflow.label} (${context.workflow})`,
    `Workflow source inspiration: ${workflow.source}`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Collaboration brief:",
    brief || "(No brief was found.)",
    "",
    "Implementation rules:",
    "- Make the smallest useful set of edits that satisfies the task.",
    "- Preserve unrelated user changes.",
    "- Follow the repository's existing style.",
    "- Run focused verification when practical.",
    "- Leave a concise final note with changed files and verification.",
    extra ? "" : null,
    extra ? "Workflow-specific instruction:" : null,
    extra || null
  ].filter((line) => line !== null).join("\n");
}

function buildReviewPrompt(agent, context, extra = "") {
  const brief = readIfExists(context.files.brief);
  const implementation = readLatestMatching(context.runDir, /implement.*\.md$/);
  const workflow = WORKFLOWS[context.workflow] || WORKFLOWS.pair;
  return [
    `You are the ${agent} reviewer in a Claude + Codex local coding team.`,
    "",
    `Workflow: ${workflow.label} (${context.workflow})`,
    `Workflow source inspiration: ${workflow.source}`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Collaboration brief:",
    brief || "(No brief was found.)",
    "",
    "Implementation notes:",
    implementation || "(No implementation notes were found.)",
    "",
    "Review rules:",
    "- Do not edit files.",
    "- Review the current workspace diff against the task.",
    "- Prioritize correctness bugs, regressions, missing tests, and unsafe behavior.",
    "- Include file and line references when possible.",
    "- If no blocking issues are found, say that clearly and mention residual risk.",
    extra ? "" : null,
    extra ? "Workflow-specific instruction:" : null,
    extra || null
  ].filter((line) => line !== null).join("\n");
}

function buildDecompositionPrompt(agent, context) {
  return [
    `You are the ${agent} decomposition agent in a local swarm-inspired Claude + Codex workflow.`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Rules:",
    "- Do not edit files.",
    "- Decompose the task into independently understandable subtasks.",
    "- Note dependencies, file ownership risks, and verification checkpoints.",
    "- Keep the plan realistic for a single shared workspace where writes are serialized.",
    "",
    "Return concise Markdown with these sections:",
    "- Dependency graph",
    "- Subtasks",
    "- Suggested owner for each subtask",
    "- Conflict risks",
    "- Verification gates"
  ].join("\n");
}

function buildSpecialistReviewPrompt(agent, context, focus) {
  const brief = readIfExists(context.files.brief);
  return [
    `You are the ${agent} specialist reviewer in a Claude + Codex local coding team.`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Collaboration brief:",
    brief || "(No brief was found.)",
    "",
    "Focus:",
    focus,
    "",
    "Rules:",
    "- Do not edit files.",
    "- Be specific and actionable.",
    "- Prefer findings that change implementation choices or verification."
  ].join("\n");
}

function buildConsensusSynthesisPrompt(agent, context) {
  const brief = readIfExists(context.files.brief);
  const claudeReview = readIfExists(join(context.runDir, "claude-consensus-review.md"));
  const codexReview = readIfExists(join(context.runDir, "codex-consensus-review.md"));
  return [
    `You are the ${agent} consensus synthesizer for a Claude + Codex local coding team.`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Collaboration brief:",
    brief || "(No brief was found.)",
    "",
    "Claude consensus review:",
    claudeReview || "(No Claude consensus review was found.)",
    "",
    "Codex consensus review:",
    codexReview || "(No Codex consensus review was found.)",
    "",
    "Rules:",
    "- Do not edit files.",
    "- Produce a decision memo that a future implementation run can follow.",
    "- Separate agreed decisions, disagreements, unresolved risks, and recommended next command."
  ].join("\n");
}

function createRunContext(options, kind, task) {
  const workspace = resolve(options.workspace || process.cwd());
  const root = join(workspace, ".multi-agent", "runs");
  const runDir = join(root, `${timestamp()}-${kind}-${slug(task)}`);
  mkdirSync(runDir, { recursive: true });

  return {
    kind,
    workflow: options.workflow || "pair",
    task,
    workspace,
    runDir,
    files: {
      task: join(runDir, "task.md"),
      brief: join(runDir, "collaboration-brief.md")
    }
  };
}

function writeRunManifest(context, options) {
  const workflow = WORKFLOWS[options.workflow] || WORKFLOWS.pair;
  const manifest = {
    createdAt: new Date().toISOString(),
    workspace: context.workspace,
    runDir: context.runDir,
    task: context.task,
    workflow: options.workflow,
    workflowLabel: workflow.label,
    lead: options.lead,
    reviewer: getReviewer(options),
    claudeModel: options.claudeModel || "",
    codexModel: options.codexModel || "",
    effort: options.effort || "",
    claudeEffort: options.claudeEffort || "",
    codexEffort: options.codexEffort || "",
    dryRun: Boolean(options.dryRun),
    skipReview: Boolean(options.skipReview),
    timeoutMin: options.timeoutMin,
    rounds: options.rounds || workflow.defaultRounds
  };

  writeFileSync(join(context.runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(context.files.task, `${context.task.trim()}\n`, "utf8");
}

function loadRunContext(options) {
  const workspace = resolve(options.workspace || process.cwd());
  const runDir = isAbsolute(options.from) ? options.from : resolve(workspace, options.from);
  if (!existsSync(runDir)) {
    throw new Error(`Run directory does not exist: ${runDir}`);
  }

  const taskFile = join(runDir, "task.md");
  const task = existsSync(taskFile)
    ? readFileSync(taskFile, "utf8")
    : loadOptionalTask(options) || "Review or continue the existing run.";

  return {
    kind: "loaded",
    workflow: options.workflow || "pair",
    task,
    workspace,
    runDir,
    files: {
      task: taskFile,
      brief: join(runDir, "collaboration-brief.md")
    }
  };
}

function loadTask(options) {
  const task = loadOptionalTask(options);
  if (!task) {
    throw new Error("Provide a task as arguments or with --task-file <file>.");
  }
  return task;
}

function loadOptionalTask(options) {
  const fromArgs = options._.join(" ").trim();
  if (options.taskFile) {
    const taskPath = isAbsolute(options.taskFile)
      ? options.taskFile
      : resolve(options.workspace || process.cwd(), options.taskFile);
    const fromFile = readFileSync(taskPath, "utf8").trim();
    return [fromFile, fromArgs].filter(Boolean).join("\n\n");
  }
  return fromArgs || "";
}

function writeCollaborationBrief(context) {
  const claudePlan = readIfExists(join(context.runDir, "claude-plan.md"));
  const codexPlan = readIfExists(join(context.runDir, "codex-plan.md"));

  const brief = [
    "# Collaboration Brief",
    "",
    "## Task",
    "",
    context.task.trim(),
    "",
    "## Claude Plan",
    "",
    claudePlan || "_No Claude plan available._",
    "",
    "## Codex Plan",
    "",
    codexPlan || "_No Codex plan available._",
    "",
    "## Handoff",
    "",
    "Use the overlapping recommendations as the main path. Treat disagreements as review checkpoints before editing shared modules."
  ].join("\n");

  writeFileSync(context.files.brief, brief, "utf8");
}

function writeSwarmBrief(context) {
  const claudeDecomposition = readIfExists(join(context.runDir, "claude-swarm-decompose.md"));
  const codexDecomposition = readIfExists(join(context.runDir, "codex-swarm-decompose.md"));

  const brief = [
    "# Swarm Decomposition Brief",
    "",
    "## Task",
    "",
    context.task.trim(),
    "",
    "## Claude Decomposition",
    "",
    claudeDecomposition || "_No Claude decomposition available._",
    "",
    "## Codex Decomposition",
    "",
    codexDecomposition || "_No Codex decomposition available._",
    "",
    "## Serialized Execution Rule",
    "",
    "Use the decomposition as a task graph, but keep file writes serialized through the selected lead agent unless a future worktree-isolated mode is enabled."
  ].join("\n");

  writeFileSync(context.files.brief, brief, "utf8");
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

function readLatestMatching(runDir, pattern) {
  const candidates = existsSync(runDir)
    ? readdirSync(runDir)
      .filter((name) => pattern.test(name) && existsSync(join(runDir, name)))
      .sort((a, b) => statSync(join(runDir, a)).mtimeMs - statSync(join(runDir, b)).mtimeMs)
    : [];

  if (candidates.length === 0) return "";
  return readFileSync(join(runDir, candidates[candidates.length - 1]), "utf8").trim();
}

function loadPresets(workspace) {
  const file = getPresetsFile(workspace);
  if (!existsSync(file)) return { presets: [] };

  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const presets = Array.isArray(parsed.presets) ? parsed.presets : [];
    return { presets };
  } catch {
    return { presets: [] };
  }
}

function savePreset(workspace, body) {
  const name = String(body.name || "").trim();
  if (!name) throw new Error("Preset name is required");

  const current = loadPresets(workspace);
  const id = sanitizePresetId(body.id || name);
  const preset = {
    id,
    name,
    updatedAt: new Date().toISOString(),
    config: sanitizePresetConfig(body.config || {})
  };
  const presets = current.presets.filter((item) => item.id !== id);
  presets.unshift(preset);
  writePresetsFile(workspace, { presets });
  return { ok: true, preset, presets };
}

function deletePreset(workspace, rawId) {
  const id = sanitizePresetId(decodeURIComponent(rawId));
  const current = loadPresets(workspace);
  const presets = current.presets.filter((item) => item.id !== id);
  writePresetsFile(workspace, { presets });
  return { ok: true, presets };
}

function sanitizePresetConfig(config) {
  return {
    workflow: String(config.workflow || "pair"),
    lead: String(config.lead || "claude"),
    reviewer: String(config.reviewer || "codex"),
    rounds: Number(config.rounds || 1),
    timeoutMin: Number(config.timeoutMin || DEFAULT_TIMEOUT_MIN),
    claudeModel: String(config.claudeModel || ""),
    codexModel: String(config.codexModel || ""),
    claudeEffort: String(config.claudeEffort || ""),
    codexEffort: String(config.codexEffort || ""),
    task: String(config.task || ""),
    dryRun: Boolean(config.dryRun),
    skipReview: Boolean(config.skipReview)
  };
}

function writePresetsFile(workspace, data) {
  const file = getPresetsFile(workspace);
  mkdirSync(resolve(workspace, ".multi-agent"), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function getPresetsFile(workspace) {
  return resolve(workspace, ".multi-agent", "presets.json");
}

function sanitizePresetId(value) {
  const id = slug(String(value || ""));
  return id || `preset-${Date.now().toString(36)}`;
}

function startUiJob(body, { workspace, script, jobs }) {
  const task = String(body.task || "").trim();
  if (!task) throw new Error("Task is required");

  const workflow = String(body.workflow || "pair");
  const lead = String(body.lead || "claude");
  const reviewer = String(body.reviewer || oppositeAgent(lead));
  const timeoutMin = Number(body.timeoutMin || DEFAULT_TIMEOUT_MIN);
  const rounds = body.rounds ? Number(body.rounds) : undefined;
  const claudeModel = String(body.claudeModel || "").trim();
  const codexModel = String(body.codexModel || "").trim();
  const legacyEffort = String(body.effort || "").trim();
  const claudeEffort = String(body.claudeEffort || (CLAUDE_EFFORTS.has(legacyEffort) ? legacyEffort : "")).trim();
  const codexEffort = String(body.codexEffort || (CODEX_EFFORTS.has(legacyEffort) ? legacyEffort : "")).trim();

  validateWorkflow(workflow);
  validateAgent("lead", lead);
  validateAgent("reviewer", reviewer);
  validateClaudeEffort(claudeEffort);
  validateCodexEffort(codexEffort);

  const args = [
    script,
    "run",
    "--workspace",
    workspace,
    "--workflow",
    workflow,
    "--lead",
    lead,
    "--reviewer",
    reviewer,
    "--timeout-min",
    String(timeoutMin)
  ];

  if (rounds) {
    args.push("--rounds", String(rounds));
  }
  if (claudeModel) {
    args.push("--claude-model", claudeModel);
  }
  if (codexModel) {
    args.push("--codex-model", codexModel);
  }
  if (claudeEffort) {
    args.push("--claude-effort", claudeEffort);
  }
  if (codexEffort) {
    args.push("--codex-effort", codexEffort);
  }
  if (body.dryRun) {
    args.push("--dry-run");
  }
  if (body.skipReview) {
    args.push("--skip-review");
  }

  args.push(task);

  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    id,
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    workflow,
    lead,
    reviewer,
    claudeModel,
    codexModel,
    claudeEffort,
    codexEffort,
    task,
    command: formatCommand(process.execPath, args),
    log: ""
  };

  jobs.set(id, job);

  const child = spawn(process.execPath, args, {
    cwd: workspace,
    windowsHide: true,
    env: process.env
  });

  child.stdout.on("data", (chunk) => {
    job.log += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    job.log += chunk.toString();
  });
  child.on("error", (error) => {
    job.status = "failed";
    job.finishedAt = new Date().toISOString();
    job.log += `\n${error.message}\n`;
  });
  child.on("close", (code) => {
    job.status = code === 0 ? "complete" : "failed";
    job.exitCode = code;
    job.finishedAt = new Date().toISOString();
  });

  return job;
}

function listRuns(workspace, { offset = 0, limit = DEFAULT_RUN_PAGE_SIZE } = {}) {
  const root = getRunsRoot(workspace);
  if (!existsSync(root)) {
    return { runs: [], total: 0, offset: 0, limit, nextOffset: 0, hasMore: false };
  }

  const allRuns = readdirSync(root)
    .map((name) => {
      const runDir = join(root, name);
      if (!statSync(runDir).isDirectory()) return null;

      const manifestPath = join(runDir, "manifest.json");
      const manifest = existsSync(manifestPath)
        ? JSON.parse(readFileSync(manifestPath, "utf8"))
        : {};
      const files = readdirSync(runDir)
        .filter((file) => statSync(join(runDir, file)).isFile())
        .map((file) => ({
          name: file,
          size: statSync(join(runDir, file)).size
        }));

      return {
        name,
        path: runDir,
        modifiedAt: statSync(runDir).mtime.toISOString(),
        workflow: manifest.workflow || inferWorkflowFromRunName(name),
        workflowLabel: manifest.workflowLabel || (WORKFLOWS[manifest.workflow]?.label ?? ""),
        task: manifest.task || "",
        lead: manifest.lead || "",
        reviewer: manifest.reviewer || "",
        claudeModel: manifest.claudeModel || "",
        codexModel: manifest.codexModel || "",
        effort: manifest.effort || "",
        claudeEffort: manifest.claudeEffort || manifest.effort || "",
        codexEffort: manifest.codexEffort || manifest.effort || "",
        dryRun: Boolean(manifest.dryRun),
        files
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));

  const safeOffset = Math.max(0, Number.isFinite(offset) ? offset : 0);
  const safeLimit = Math.min(50, Math.max(1, Number.isFinite(limit) ? limit : DEFAULT_RUN_PAGE_SIZE));
  const runs = allRuns.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + runs.length;

  return {
    runs,
    total: allRuns.length,
    offset: safeOffset,
    limit: safeLimit,
    nextOffset,
    hasMore: nextOffset < allRuns.length
  };
}

function clearRunHistory(workspace) {
  const root = getRunsRoot(workspace);
  assertRunsRootIsSafe(workspace, root);
  const removed = existsSync(root) ? readdirSync(root).length : 0;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  return { ok: true, removed };
}

function getRunsRoot(workspace) {
  return resolve(workspace, ".multi-agent", "runs");
}

function assertRunsRootIsSafe(workspace, root) {
  const safeWorkspace = resolve(workspace);
  const safeRoot = resolve(root);
  const expected = resolve(safeWorkspace, ".multi-agent", "runs");
  if (safeRoot !== expected || !safeRoot.startsWith(`${safeWorkspace}\\`) && !safeRoot.startsWith(`${safeWorkspace}/`)) {
    throw new Error(`Refusing to clear unexpected runs path: ${safeRoot}`);
  }
}

function readRunArtifact(workspace, runName, fileName) {
  const safeRun = decodeURIComponent(runName);
  const safeFile = decodeURIComponent(fileName);
  if (safeRun.includes("/") || safeRun.includes("\\") || safeRun.includes("..")) {
    throw new Error("Invalid run name");
  }
  if (safeFile.includes("/") || safeFile.includes("\\") || safeFile.includes("..")) {
    throw new Error("Invalid file name");
  }

  const file = join(workspace, ".multi-agent", "runs", safeRun, safeFile);
  if (!existsSync(file) || !statSync(file).isFile()) {
    throw new Error("Artifact not found");
  }
  return readFileSync(file, "utf8");
}

function inferWorkflowFromRunName(name) {
  return Object.keys(WORKFLOWS).find((workflow) => name.includes(`-${workflow}-`)) || "pair";
}

function readJsonBody(request) {
  return new Promise((resolveBody, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk.toString();
      if (body.length > 1024 * 1024) {
        reject(new Error("Request body too large"));
      }
    });
    request.on("end", () => {
      try {
        resolveBody(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(new Error(`Invalid JSON: ${error.message}`));
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response, payload, status = 200) {
  const body = JSON.stringify(payload, null, 2);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(body);
}

function sendHtml(response, body) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(body);
}

function sendText(response, body) {
  response.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(body);
}

function renderUiHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Claude + Codex Team</title>
  <style>
    :root {
      --bg: #0d1117;
      --surface: #161b22;
      --surface-2: #1c2230;
      --border: #30363d;
      --border-hover: #484f58;
      --ink: #e6edf3;
      --ink-2: #c9d1d9;
      --muted: #7d8590;
      --accent: #2f81f7;
      --accent-glow: rgba(47,129,247,0.18);
      --accent-2: #58a6ff;
      --good: #3fb950;
      --good-bg: rgba(63,185,80,0.12);
      --bad: #f85149;
      --bad-bg: rgba(248,81,73,0.12);
      --warn: #d29922;
      --warn-bg: rgba(210,153,34,0.12);
      --shadow-lg: 0 8px 32px rgba(0,0,0,0.4);
      --shadow-sm: 0 2px 8px rgba(0,0,0,0.3);
      --radius: 10px;
      --radius-sm: 6px;
      --transition: 150ms ease;
    }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--ink);
      font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
      min-height: 100vh;
    }
    /* ── Header ── */
    header {
      position: sticky;
      top: 0;
      z-index: 50;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 24px;
      height: 60px;
      background: rgba(13,17,23,0.88);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }
    .header-brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .header-logo {
      width: 30px; height: 30px;
      border-radius: 8px;
      background: linear-gradient(135deg, #2f81f7, #7e47e6);
      display: flex; align-items: center; justify-content: center;
      font-size: 15px; font-weight: 800; color: #fff;
      flex-shrink: 0;
    }
    h1 {
      font-size: 16px;
      font-weight: 700;
      background: linear-gradient(90deg, #e6edf3 0%, #a5b4fc 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
    }
    .header-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      color: var(--muted);
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 3px 10px;
    }
    .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--good); flex-shrink: 0; }
    /* ── Layout ── */
    main {
      display: grid;
      grid-template-columns: 420px 1fr;
      gap: 20px;
      padding: 20px 24px;
      max-width: 1440px;
      margin: 0 auto;
    }
    .col-left { display: grid; gap: 20px; align-content: start; }
    .col-right { display: grid; gap: 20px; align-content: start; }
    /* ── Panels ── */
    section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-sm);
      overflow: hidden;
      transition: border-color var(--transition);
    }
    section:hover { border-color: var(--border-hover); }
    .panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    h2 {
      font-size: 13px;
      font-weight: 600;
      color: var(--ink-2);
      display: flex; align-items: center; gap: 7px;
    }
    h2::before {
      content: '';
      display: inline-block;
      width: 3px; height: 14px;
      background: var(--accent);
      border-radius: 2px;
    }
    /* ── Form ── */
    .form { display: grid; gap: 14px; padding: 16px; }
    label {
      display: grid;
      gap: 5px;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    select, input, textarea, button { font: inherit; letter-spacing: 0; }
    select, input, textarea {
      width: 100%;
      background: var(--bg);
      color: var(--ink);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 8px 11px;
      outline: none;
      transition: border-color var(--transition), box-shadow var(--transition);
      color-scheme: dark;
    }
    textarea { min-height: 130px; resize: vertical; line-height: 1.5; }
    select:focus, input:focus, textarea:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-glow);
    }
    select option { background: var(--surface); }
    .grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
    }
    /* ── Checkboxes ── */
    .checks {
      display: flex;
      flex-wrap: wrap;
      gap: 10px 20px;
      padding: 10px 12px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .checks label {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      text-transform: none;
      letter-spacing: 0;
      font-size: 13px;
      font-weight: 500;
      color: var(--ink-2);
      cursor: pointer;
    }
    .checks input { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; }
    /* ── Buttons ── */
    .actions { display: flex; gap: 10px; align-items: center; }
    .panel-actions { display: flex; gap: 8px; align-items: center; }
    button {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      border-radius: var(--radius-sm);
      padding: 9px 16px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
      transition: all var(--transition);
      border: 1px solid transparent;
    }
    button.primary {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
    }
    button.primary:hover { background: #388bfd; box-shadow: 0 0 12px var(--accent-glow); }
    button.secondary {
      background: var(--surface-2);
      color: var(--ink-2);
      border-color: var(--border);
    }
    button.secondary:hover { border-color: var(--border-hover); color: var(--ink); }
    button.danger {
      background: var(--bad-bg);
      color: var(--bad);
      border-color: rgba(248,81,73,0.25);
      padding: 6px 10px;
    }
    button.danger:hover {
      border-color: rgba(248,81,73,0.55);
      background: rgba(248,81,73,0.18);
    }
    button:disabled { opacity: 0.4; cursor: not-allowed; pointer-events: none; }
    /* ── Workflow table ── */
    .mode-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    .mode-table th {
      padding: 9px 14px;
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
    }
    .mode-table td {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
      color: var(--ink-2);
      line-height: 1.5;
    }
    .mode-table tr:last-child td { border-bottom: none; }
    .mode-table tr:hover td { background: var(--surface-2); }
    .mode-table td strong { color: var(--accent-2); font-weight: 600; }
    .mode-source {
      font-size: 11px;
      color: var(--muted);
    }
    /* ── Log ── */
    .log {
      min-height: 220px;
      max-height: 380px;
      overflow: auto;
      padding: 14px 16px;
      white-space: pre-wrap;
      word-break: break-word;
      background: #010409;
      color: #7ee787;
      border-radius: 0 0 var(--radius) var(--radius);
      font: 12px/1.65 ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
      border-top: 1px solid var(--border);
    }
    .log:empty::before {
      content: '$ waiting for job...';
      color: var(--muted);
      font-style: italic;
    }
    /* ── Runs list ── */
    .runs {
      display: grid;
      max-height: min(58vh, 640px);
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .runs-loading {
      padding: 12px 16px;
      color: var(--muted);
      font-size: 12px;
      text-align: center;
      border-top: 1px solid var(--border);
    }
    .run {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 12px;
      padding: 12px 16px;
      border-top: 1px solid var(--border);
      transition: background var(--transition);
    }
    .run:first-child { border-top: none; }
    .run:hover { background: var(--surface-2); }
    .run-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--ink);
      overflow-wrap: anywhere;
      line-height: 1.4;
    }
    .meta {
      color: var(--muted);
      font-size: 11.5px;
      margin-top: 4px;
      display: flex;
      flex-wrap: wrap;
      gap: 4px 10px;
      align-items: center;
    }
    .meta-chip {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 1px 6px;
      font-size: 11px;
      color: var(--muted);
    }
    .files {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 8px;
    }
    .file {
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--accent-2);
      border-radius: 999px;
      padding: 3px 9px;
      font-size: 11px;
      cursor: pointer;
      transition: all var(--transition);
    }
    .file:hover {
      border-color: var(--accent);
      background: var(--accent-glow);
      color: var(--accent-2);
    }
    /* ── Status badges ── */
    .status {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 20px;
      font-size: 11.5px;
      font-weight: 600;
      align-self: start;
      white-space: nowrap;
      border: 1px solid transparent;
    }
    .status::before {
      content: '';
      width: 6px; height: 6px;
      border-radius: 50%;
      background: currentColor;
      flex-shrink: 0;
    }
    .status.idle {
      color: var(--muted);
      background: var(--surface-2);
      border-color: var(--border);
    }
    .status.running {
      color: var(--warn);
      background: var(--warn-bg);
      border-color: rgba(210,153,34,0.3);
      animation: pulse 1.4s ease-in-out infinite;
    }
    .status.complete {
      color: var(--good);
      background: var(--good-bg);
      border-color: rgba(63,185,80,0.3);
    }
    .status.failed {
      color: var(--bad);
      background: var(--bad-bg);
      border-color: rgba(248,81,73,0.3);
    }
    .status.dry-run {
      color: #a5b4fc;
      background: rgba(165,180,252,0.1);
      border-color: rgba(165,180,252,0.25);
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.6; }
    }
    /* ── Artifact viewer ── */
    .artifact {
      display: none;
      border-top: 1px solid var(--border);
    }
    .artifact-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 14px;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
    }
    .artifact-close {
      background: none;
      border: none;
      color: var(--muted);
      cursor: pointer;
      font-size: 16px;
      padding: 0 4px;
      line-height: 1;
    }
    .artifact-close:hover { color: var(--ink); }
    .artifact pre {
      margin: 0;
      padding: 14px 16px;
      max-height: 380px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font: 12px/1.6 ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
      background: #010409;
      color: #c9d1d9;
    }
    /* ── Empty state ── */
    .empty {
      padding: 32px 16px;
      text-align: center;
      color: var(--muted);
      font-size: 13px;
    }
    /* ── Workspace tag in header ── */
    .workspace {
      font-size: 11.5px;
      color: var(--muted);
      word-break: break-all;
    }
    /* ── Responsive ── */
    @media (max-width: 960px) {
      main { grid-template-columns: 1fr; padding: 14px; }
      header { padding: 0 16px; }
    }
    @media (max-width: 480px) {
      .grid { grid-template-columns: 1fr; }
    }
    /* ── Scrollbar ── */
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
    ::-webkit-scrollbar-thumb:hover { background: var(--border-hover); }
  </style>
</head>
<body>
  <header>
    <div class="header-brand">
      <div class="header-logo">C</div>
      <h1>Claude + Codex Team</h1>
    </div>
    <div class="header-badge">
      <span class="dot"></span>
      <span id="workspace">local</span>
    </div>
  </header>
  <main>
    <div class="col-left">
      <section>
        <div class="panel-head">
          <h2>Task</h2>
          <span class="workspace">local orchestrator</span>
        </div>
        <div class="form">
          <label>Preset
            <select id="presetSelect">
              <option value="">Manual config</option>
            </select>
          </label>
          <div class="grid">
            <label>Preset name
              <input id="presetName" placeholder="e.g. Sonnet high review">
            </label>
            <div class="actions" style="align-items:end">
              <button class="secondary" id="savePreset" type="button">Save</button>
              <button class="danger" id="deletePreset" type="button">Delete</button>
            </div>
          </div>
          <label>Workflow
            <select id="workflow"></select>
          </label>
          <div class="grid">
            <label>Lead
              <select id="lead">
                <option value="claude">claude</option>
                <option value="codex">codex</option>
              </select>
            </label>
            <label>Reviewer
              <select id="reviewer">
                <option value="codex">codex</option>
                <option value="claude">claude</option>
              </select>
            </label>
          </div>
          <div class="grid">
            <label>Rounds
              <input id="rounds" type="number" min="1" value="1">
            </label>
            <label>Timeout (min)
              <input id="timeoutMin" type="number" min="1" value="30">
            </label>
          </div>
          <div class="grid">
            <label>Claude model
              <input id="claudeModel" placeholder="default">
            </label>
            <label>Codex model
              <input id="codexModel" placeholder="default">
            </label>
          </div>
          <label>Reasoning effort
            <div class="grid">
              <select id="claudeEffort" title="Claude effort">
                <option value="">Claude default</option>
                <option value="low">Claude low</option>
                <option value="medium">Claude medium</option>
                <option value="high">Claude high</option>
                <option value="xhigh">Claude xhigh</option>
                <option value="max">Claude max</option>
              </select>
              <select id="codexEffort" title="Codex effort">
                <option value="">Codex default</option>
                <option value="minimal">Codex minimal</option>
                <option value="low">Codex low</option>
                <option value="medium">Codex medium</option>
                <option value="high">Codex high</option>
                <option value="xhigh">Codex xhigh</option>
              </select>
            </div>
          </label>
          <label>Prompt
            <textarea id="task" placeholder="描述你要让 Claude + Codex 协作完成的本地项目任务…"></textarea>
          </label>
          <div class="checks">
            <label><input id="dryRun" type="checkbox" checked> Dry run</label>
            <label><input id="skipReview" type="checkbox"> Skip review</label>
          </div>
          <div class="actions">
            <button class="primary" id="start">&#9654; Start</button>
            <button class="secondary" id="refresh" type="button">&#8635; Refresh</button>
          </div>
        </div>
        <table class="mode-table">
          <thead><tr><th>Mode</th><th>Source</th><th>Behavior</th></tr></thead>
          <tbody id="modes"></tbody>
        </table>
      </section>
    </div>
    <div class="col-right">
      <section>
        <div class="panel-head">
          <h2>Job</h2>
          <span class="status idle" id="jobStatus">idle</span>
        </div>
        <pre class="log" id="log"></pre>
      </section>
      <section>
        <div class="panel-head">
          <h2>Run History</h2>
          <div class="panel-actions">
            <span class="workspace">.multi-agent/runs</span>
            <button class="danger" id="clearRuns" type="button">Clear</button>
          </div>
        </div>
        <div class="runs" id="runs"><div class="empty">No runs yet</div></div>
        <div class="artifact" id="artifact">
          <div class="artifact-header">
            <span id="artifactName">artifact</span>
            <button class="artifact-close" id="artifactClose" type="button">&#x2715;</button>
          </div>
          <pre id="artifactText"></pre>
        </div>
      </section>
    </div>
  </main>
  <script>
    var activeJob = null;
    var modes = [];
    var presets = [];
    var runOffset = 0;
    var runsHasMore = true;
    var runsLoading = false;
    var runPageSize = 12;

    function el(id) { return document.getElementById(id); }
    function esc(str) {
      return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    async function loadModes() {
      modes = await fetch("/api/modes").then(function (r) { return r.json(); });
      el("workflow").innerHTML = modes.map(function (mode) {
        return '<option value="' + esc(mode.id) + '">' + esc(mode.id) + ' — ' + esc(mode.label) + '</option>';
      }).join("");
      el("modes").innerHTML = modes.map(function (mode) {
        return '<tr><td><strong>' + esc(mode.id) + '</strong></td>'
          + '<td class="mode-source">' + esc(mode.source) + '</td>'
          + '<td>' + esc(mode.summary) + '</td></tr>';
      }).join("");
      updateRoundsDefault();
    }

    async function loadPresets() {
      var data = await fetch("/api/presets").then(function (r) { return r.json(); });
      presets = data.presets || [];
      el("presetSelect").innerHTML = '<option value="">Manual config</option>' + presets.map(function (preset) {
        return '<option value="' + esc(preset.id) + '">' + esc(preset.name) + '</option>';
      }).join("");
    }

    function currentConfig() {
      return {
        workflow: el("workflow").value,
        lead: el("lead").value,
        reviewer: el("reviewer").value,
        rounds: Number(el("rounds").value || 1),
        timeoutMin: Number(el("timeoutMin").value || 30),
        claudeModel: el("claudeModel").value,
        codexModel: el("codexModel").value,
        claudeEffort: el("claudeEffort").value,
        codexEffort: el("codexEffort").value,
        task: el("task").value,
        dryRun: el("dryRun").checked,
        skipReview: el("skipReview").checked
      };
    }

    function applyConfig(config) {
      if (!config) return;
      el("workflow").value = config.workflow || "pair";
      el("lead").value = config.lead || "claude";
      el("reviewer").value = config.reviewer || "codex";
      el("rounds").value = config.rounds || 1;
      el("timeoutMin").value = config.timeoutMin || 30;
      el("claudeModel").value = config.claudeModel || "";
      el("codexModel").value = config.codexModel || "";
      el("claudeEffort").value = config.claudeEffort || "";
      el("codexEffort").value = config.codexEffort || "";
      el("task").value = config.task || "";
      el("dryRun").checked = Boolean(config.dryRun);
      el("skipReview").checked = Boolean(config.skipReview);
    }

    function applySelectedPreset() {
      var id = el("presetSelect").value;
      var preset = presets.find(function (item) { return item.id === id; });
      if (!preset) {
        el("presetName").value = "";
        return;
      }
      el("presetName").value = preset.name;
      applyConfig(preset.config);
    }

    async function saveCurrentPreset() {
      var name = el("presetName").value.trim();
      if (!name) { el("presetName").focus(); return; }
      var selectedId = el("presetSelect").value;
      var payload = {
        id: selectedId || undefined,
        name: name,
        config: currentConfig()
      };
      var data = await fetch("/api/presets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json(); });
      await loadPresets();
      el("presetSelect").value = data.preset.id;
    }

    async function deleteSelectedPreset() {
      var id = el("presetSelect").value;
      if (!id) return;
      if (!confirm("Delete selected preset?")) return;
      await fetch("/api/presets/" + encodeURIComponent(id), { method: "DELETE" }).then(function (r) { return r.json(); });
      el("presetName").value = "";
      await loadPresets();
    }

    function updateRoundsDefault() {
      var selected = modes.find(function (mode) { return mode.id === el("workflow").value; });
      if (selected) el("rounds").value = selected.defaultRounds || 1;
      if (el("workflow").value === "codex-bridge") {
        el("lead").value = "claude";
        el("reviewer").value = "codex";
      }
    }

    function renderRun(run) {
        var files = run.files.filter(function (file) {
          return /\.(md|txt|json)$/.test(file.name);
        }).slice(0, 10).map(function (file) {
          return '<button class="file" data-run="' + encodeURIComponent(run.name)
            + '" data-file="' + encodeURIComponent(file.name) + '">' + esc(file.name) + '</button>';
        }).join("");
        var statusClass = run.dryRun ? 'dry-run' : 'complete';
        var statusLabel = run.dryRun ? 'dry-run' : 'run';
        var chips = [
          '<span class="meta-chip">' + esc(run.workflow || '-') + '</span>',
          '<span class="meta-chip">lead: ' + esc(run.lead || '-') + '</span>',
          '<span class="meta-chip">reviewer: ' + esc(run.reviewer || '-') + '</span>',
          (run.claudeEffort || run.codexEffort) ? '<span class="meta-chip">effort: ' + esc(run.claudeEffort || 'default') + '/' + esc(run.codexEffort || 'default') + '</span>' : '',
          (run.claudeModel || run.codexModel) ? '<span class="meta-chip">models: ' + esc(run.claudeModel || 'default') + '/' + esc(run.codexModel || 'default') + '</span>' : '',
          run.modifiedAt ? '<span class="meta-chip">' + esc(run.modifiedAt) + '</span>' : ''
        ].join('');
        return '<div class="run">'
          + '<div>'
          +   '<div class="run-title">' + esc(run.task || run.name) + '</div>'
          +   '<div class="meta">' + chips + '</div>'
          +   (files ? '<div class="files">' + files + '</div>' : '')
          + '</div>'
          + '<span class="status ' + statusClass + '">' + statusLabel + '</span>'
          + '</div>';
    }

    async function loadRuns(options) {
      var reset = !options || options.reset !== false;
      if (runsLoading) return;
      runsLoading = true;

      if (reset) {
        runOffset = 0;
        runsHasMore = true;
        el("runs").innerHTML = '<div class="runs-loading">Loading runs...</div>';
      }
      if (!runsHasMore && !reset) {
        runsLoading = false;
        return;
      }

      var data = await fetch("/api/runs?offset=" + runOffset + "&limit=" + runPageSize).then(function (r) { return r.json(); });
      var runs = data.runs || [];
      runsHasMore = Boolean(data.hasMore);
      runOffset = data.nextOffset || runOffset + runs.length;

      if (reset && !runs.length) {
        el("runs").innerHTML = '<div class="empty">No runs yet — start a job above</div>';
        runsLoading = false;
        return;
      }

      var html = runs.map(renderRun).join("");
      if (runsHasMore) {
        html += '<div class="runs-loading">Scroll for more...</div>';
      } else if (runOffset > 0) {
        html += '<div class="runs-loading">End of history</div>';
      }

      if (reset) {
        el("runs").innerHTML = html;
      } else {
        var loader = el("runs").querySelector(".runs-loading");
        if (loader) loader.remove();
        el("runs").insertAdjacentHTML("beforeend", html);
      }
      runsLoading = false;
    }

    async function startJob() {
      var task = el("task").value.trim();
      if (!task) { el("task").focus(); return; }
      var payload = currentConfig();
      payload.task = task;
      el("start").disabled = true;
      el("start").textContent = "Running…";
      el("log").textContent = "";
      el("jobStatus").textContent = "starting";
      el("jobStatus").className = "status running";
      var job = await fetch("/api/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json(); });
      activeJob = job.id;
      pollJob();
    }

    async function pollJob() {
      if (!activeJob) return;
      var job = await fetch("/api/jobs/" + activeJob).then(function (r) { return r.json(); });
      var status = job.status || "unknown";
      el("jobStatus").textContent = status;
      el("jobStatus").className = "status " + status;
      el("log").textContent = job.log || "";
      el("log").scrollTop = el("log").scrollHeight;
      if (job.status === "running") {
        setTimeout(pollJob, 900);
      } else {
        el("start").disabled = false;
        el("start").innerHTML = "&#9654; Start";
        loadRuns();
      }
    }

    async function openArtifact(run, file) {
      var text = await fetch("/api/runs/" + run + "/files/" + file).then(function (r) { return r.text(); });
      el("artifactText").textContent = text;
      el("artifactName").textContent = decodeURIComponent(file);
      el("artifact").style.display = "block";
    }

    function closeArtifact() {
      el("artifact").style.display = "none";
      el("artifactText").textContent = "";
    }

    async function clearRuns() {
      if (!confirm("Clear all run history under .multi-agent/runs?")) return;
      await fetch("/api/runs", { method: "DELETE" }).then(function (r) { return r.json(); });
      closeArtifact();
      loadRuns({ reset: true });
    }

    function maybeLoadMoreRuns() {
      var box = el("runs");
      if (!runsHasMore || runsLoading) return;
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 80) {
        loadRuns({ reset: false });
      }
    }

    document.addEventListener("click", function (event) {
      if (event.target.matches(".file")) {
        openArtifact(event.target.dataset.run, event.target.dataset.file);
      }
    });
    el("start").addEventListener("click", startJob);
    el("refresh").addEventListener("click", function () { loadRuns({ reset: true }); });
    el("clearRuns").addEventListener("click", clearRuns);
    el("runs").addEventListener("scroll", maybeLoadMoreRuns);
    el("presetSelect").addEventListener("change", applySelectedPreset);
    el("savePreset").addEventListener("click", saveCurrentPreset);
    el("deletePreset").addEventListener("click", deleteSelectedPreset);
    el("workflow").addEventListener("change", updateRoundsDefault);
    el("artifactClose").addEventListener("click", closeArtifact);
    el("workspace").textContent = window.location.host;

    loadModes();
    loadPresets();
    loadRuns();
  </script>
</body>
</html>`;
}

function runProcess(command, args, { cwd, input = "", timeoutMs, allowFailure = false }) {
  return new Promise((resolveProcess, reject) => {
    const spawnSpec = resolveSpawnSpec(command, args);
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd,
      shell: spawnSpec.shell,
      windowsHide: true,
      env: process.env
    });

    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      child.kill("SIGTERM");
      reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s: ${formatCommand(command, args)}`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      finished = true;
      if (allowFailure) {
        resolveProcess({ code: 127, stdout, stderr: stderr || error.message });
      } else {
        reject(error);
      }
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      finished = true;
      if (!allowFailure && code !== 0) {
        const message = [
          `Command failed with exit code ${code}: ${formatCommand(command, args)}`,
          stderr.trim() ? `stderr:\n${stderr.trim()}` : "",
          stdout.trim() ? `stdout:\n${stdout.trim()}` : ""
        ].filter(Boolean).join("\n\n");
        reject(new Error(message));
        return;
      }
      resolveProcess({ code, stdout, stderr });
    });

    if (input) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function resolveSpawnSpec(command, args) {
  if (process.platform !== "win32") {
    return { command, args, shell: false };
  }

  if (command === "claude" || command === "codex") {
    const commandLine = [`${command}.cmd`, ...args].map(quoteForCmd).join(" ");
    return { command: commandLine, args: [], shell: true };
  }

  return { command, args, shell: false };
}

function quoteForCmd(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=@\\-]+$/.test(text)) return text;
  return `"${text.replace(/(["^&|<>%])/g, "^$1")}"`;
}

function printRunSummary(context, title) {
  console.log(`\n${title}`);
  console.log(`Run dir: ${context.runDir}`);
  console.log(`Brief:   ${context.files.brief}`);
}

function validateAgent(label, agent) {
  if (!AGENTS.has(agent)) {
    throw new Error(`${label} must be one of: claude, codex`);
  }
}

function validateWorkflow(workflow) {
  if (!WORKFLOWS[workflow]) {
    throw new Error(`workflow must be one of: ${Object.keys(WORKFLOWS).join(", ")}`);
  }
}

function validateClaudeEffort(effort) {
  if (!CLAUDE_EFFORTS.has(effort)) {
    throw new Error("claude effort must be one of: low, medium, high, xhigh, max");
  }
}

function validateCodexEffort(effort) {
  if (!CODEX_EFFORTS.has(effort)) {
    throw new Error("codex effort must be one of: minimal, low, medium, high, xhigh");
  }
}

function getWorkflowList() {
  return Object.entries(WORKFLOWS).map(([id, workflow]) => ({
    id,
    ...workflow
  }));
}

function getReviewer(options) {
  return options.reviewer || oppositeAgent(options.lead || "claude");
}

function oppositeAgent(agent) {
  return agent === "claude" ? "codex" : "claude";
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function slug(text) {
  const value = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return value || "task";
}

function formatCommand(command, args) {
  return [command, ...args].map(quoteArg).join(" ");
}

function quoteArg(value) {
  if (/^[A-Za-z0-9_./:=@-]+$/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

function printHelp() {
  console.log(`
cc-team: Claude CLI + Codex CLI local multi-agent orchestrator

Usage:
  cc-team doctor [--workspace <path>]
  cc-team probe [--workspace <path>] [--claude-model <model>] [--codex-model <model>]
  cc-team modes
  cc-team plan [options] "<task>"
  cc-team implement [options] "<task>"
  cc-team review [options] ["<task>"]
  cc-team run [options] "<task>"
  cc-team ui [--workspace <path>] [--port <n>]

Commands:
  doctor      Check local CLI availability
  probe       Actually call Claude and Codex with tiny read-only prompts
  modes       List available collaboration workflows
  plan        Run Claude and Codex in read-only planning mode
  implement   Plan, then let the lead agent edit the workspace
  review      Ask the reviewer agent to inspect the current diff
  run         Execute the selected workflow
  ui          Start the local web console

Options:
  --workspace <path>       Workspace root, defaults to current directory
  --workflow <name>        pair, codex-bridge, ensemble, swarm, consensus, auto-review
  --lead claude|codex      Implementation lead, defaults to claude
  --reviewer claude|codex  Reviewer, defaults to the other agent
  --rounds <n>             Number of coordination rounds for multi-round workflows
  --claude-model <model>   Claude model override, or CC_TEAM_CLAUDE_MODEL
  --codex-model <model>    Codex model override, or CC_TEAM_CODEX_MODEL
  --claude-effort <level>  Claude effort: low, medium, high, xhigh, max
  --codex-effort <level>   Codex effort: minimal, low, medium, high, xhigh
  --effort <level>         Compatibility alias applied to both agents when valid
  --from <run-dir>         Reuse an existing run directory
  --task-file <file>       Read the task from a file
  --dry-run                Write prompts and command files without invoking agents
  --skip-review            Skip review after implementation
  --timeout-min <n>        Per-agent timeout in minutes, defaults to 30
  --host <host>            UI host, defaults to 127.0.0.1
  --port <n>               UI port, defaults to 4768
`);
}
