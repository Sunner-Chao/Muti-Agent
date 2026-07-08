#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";

class NamespacedLruCache {
  constructor(namespace, { capacity = 128, ttlMs = 0 } = {}) {
    this.namespace = String(namespace || "").trim().replace(/:+$/g, "");
    this.capacity = Math.max(1, Number(capacity) || 1);
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.items = new Map();
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      deletes: 0,
      evictions: 0
    };
  }

  fullKey(key) {
    const text = String(key || "").trim();
    if (!text) return "";
    if (!this.namespace) return text.replace(/^:+/g, "");
    const prefix = `${this.namespace}:`;
    if (text.startsWith(prefix)) return text;
    return `${prefix}${text.replace(/^:+/g, "")}`;
  }

  get(key, version = "") {
    const fullKey = this.fullKey(key);
    if (!fullKey) {
      this.stats.misses += 1;
      return undefined;
    }
    const entry = this.items.get(fullKey);
    if (!entry || this.isExpired(entry) || entry.version !== String(version || "")) {
      if (entry) this.items.delete(fullKey);
      this.stats.misses += 1;
      return undefined;
    }
    this.items.delete(fullKey);
    entry.touchedAt = Date.now();
    this.items.set(fullKey, entry);
    this.stats.hits += 1;
    return entry.value;
  }

  set(key, value, { version = "", ttlMs = this.ttlMs } = {}) {
    const fullKey = this.fullKey(key);
    if (!fullKey) return;
    if (this.items.has(fullKey)) this.items.delete(fullKey);
    this.items.set(fullKey, {
      value,
      version: String(version || ""),
      expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0,
      createdAt: Date.now(),
      touchedAt: Date.now()
    });
    this.stats.sets += 1;
    this.prune();
  }

  delete(key) {
    const fullKey = this.fullKey(key);
    if (fullKey && this.items.delete(fullKey)) {
      this.stats.deletes += 1;
      return true;
    }
    return false;
  }

  deleteByPrefix(prefix) {
    const fullPrefix = this.fullKey(prefix);
    if (!fullPrefix) return 0;
    const prefixVariants = [
      `${fullPrefix}:`,
      `${fullPrefix}/`,
      `${fullPrefix}\\`
    ];
    let deleted = 0;
    for (const key of this.items.keys()) {
      if (key === fullPrefix || prefixVariants.some((variant) => key.startsWith(variant))) {
        this.items.delete(key);
        deleted += 1;
      }
    }
    this.stats.deletes += deleted;
    return deleted;
  }

  clear() {
    const deleted = this.items.size;
    this.items.clear();
    this.stats.deletes += deleted;
    return deleted;
  }

  isExpired(entry) {
    return entry.expiresAt > 0 && entry.expiresAt <= Date.now();
  }

  prune() {
    for (const [key, entry] of this.items) {
      if (this.isExpired(entry)) {
        this.items.delete(key);
        this.stats.evictions += 1;
      }
    }
    while (this.items.size > this.capacity) {
      const oldestKey = this.items.keys().next().value;
      this.items.delete(oldestKey);
      this.stats.evictions += 1;
    }
  }

  snapshot() {
    this.prune();
    const totalLookups = this.stats.hits + this.stats.misses;
    return {
      namespace: this.namespace,
      total: this.items.size,
      capacity: this.capacity,
      ttlMs: this.ttlMs,
      algo: "lru",
      hits: this.stats.hits,
      misses: this.stats.misses,
      sets: this.stats.sets,
      deletes: this.stats.deletes,
      evictions: this.stats.evictions,
      hitRate: totalLookups > 0 ? this.stats.hits / totalLookups : 0
    };
  }
}

const AGENTS = new Set(["claude", "codex"]);
const CLAUDE_PERMISSION_MODES = new Set(["", "acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan"]);
const CLAUDE_EFFORTS = new Set(["", "low", "medium", "high", "xhigh", "max"]);
const CODEX_EFFORTS = new Set(["", "minimal", "low", "medium", "high", "xhigh"]);
const CODEX_SANDBOXES = new Set(["", "read-only", "workspace-write", "danger-full-access"]);
const CODEX_APPROVAL_POLICIES = new Set(["", "untrusted", "on-failure", "on-request", "never"]);
const COMPACT_STRATEGIES = new Set(["auto", "none", "artifact", "agent-native", "split-stage"]);
const DEFAULT_CLAUDE_PERMISSION_MODE = "bypassPermissions";
const DEFAULT_CODEX_SANDBOX = "danger-full-access";
const DEFAULT_CODEX_APPROVAL_POLICY = "never";
const DEFAULT_TIMEOUT_MIN = 30;
const DEFAULT_RUN_PAGE_SIZE = 12;
const DEFAULT_UI_PORT = 4768;
const DEFAULT_HEARTBEAT_MS = 15_000;
const CACHE_VERSION = "cc-team-cache-v2";
const AGENT_ARTIFACT_MIN_CHARS = {
  implement: 120,
  review: 250,
  plan: 300,
  default: 200
};
const SUBSTANTIAL_STAGE_MIN_CHARS = 500;
const STATUS_ONLY_MAX_CHARS = 1200;
const STATUS_ONLY_PATTERNS = [
  /^\s*(正在|已|已经|我将|我会|开始|准备|现在|好的).{0,120}(整合|收集|汇总|写入|生成|创建|保存|计划文件|文档|artifact|产物).{0,80}[。.!！]*\s*$/iu,
  /正在.{0,60}(整合|收集|写入|生成)/iu,
  /已.{0,60}(收集|整合).{0,60}(信息|上下文)/iu,
  /写入计划文件/iu,
  /I(?:'m| am)\s+(?:now\s+)?(?:writing|creating|preparing|saving)\s+(?:the\s+)?(?:plan|artifact|file)/iu,
  /I have (?:now )?(?:collected|gathered) enough information/iu,
  /writing (?:the\s+)?plan file/iu
];
const READ_CACHE = {
  uiHtml: new NamespacedLruCache("cc-team:ui:v1", { capacity: 1 }),
  presets: new NamespacedLruCache("cc-team:presets:v1", { capacity: 64, ttlMs: 10 * 60 * 1000 }),
  runPages: new NamespacedLruCache("cc-team:runs:pages:v1", { capacity: 128, ttlMs: 3000 }),
  runMeta: new NamespacedLruCache("cc-team:runs:meta:v1", { capacity: 1024, ttlMs: 5 * 60 * 1000 }),
  artifacts: new NamespacedLruCache("cc-team:runs:artifacts:v1", { capacity: 256, ttlMs: 10 * 60 * 1000 })
};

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

const ROOT_COMMAND = process.argv[2] || "help";

main().then(() => {
  if (ROOT_COMMAND !== "ui") {
    process.exit(process.exitCode || 0);
  }
}).catch((error) => {
  console.error(`\ncc-team failed: ${error.message}`);
  if (process.env.DEBUG) {
    console.error(error.stack);
  }
  process.exitCode = 1;
  if (ROOT_COMMAND !== "ui") {
    process.exit(1);
  }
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
    analysisOnly: process.env.CC_TEAM_ANALYSIS_ONLY === "1",
    qualityGate: process.env.CC_TEAM_QUALITY_GATE !== "0",
    json: false,
    skipReview: false,
    skipCodex: process.env.CC_TEAM_SKIP_CODEX === "1",
    skipPlanning: false,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    workspace: process.cwd(),
    lead: "claude",
    workflow: "pair",
    rounds: undefined,
    agentFallback: process.env.CC_TEAM_AGENT_FALLBACK === "1",
    claudeModel: process.env.CC_TEAM_CLAUDE_MODEL || "",
    claudePermissionMode: process.env.CC_TEAM_CLAUDE_PERMISSION_MODE || DEFAULT_CLAUDE_PERMISSION_MODE,
    claudeBypassPermissions: process.env.CC_TEAM_CLAUDE_BYPASS_PERMISSIONS === "1",
    codexModel: process.env.CC_TEAM_CODEX_MODEL || "",
    codexProvider: process.env.CC_TEAM_CODEX_PROVIDER || "",
    codexSandbox: process.env.CC_TEAM_CODEX_SANDBOX || DEFAULT_CODEX_SANDBOX,
    codexApprovalPolicy: process.env.CC_TEAM_CODEX_APPROVAL_POLICY || DEFAULT_CODEX_APPROVAL_POLICY,
    effort: process.env.CC_TEAM_EFFORT || "",
    claudeEffort: process.env.CC_TEAM_CLAUDE_EFFORT || "",
    codexEffort: process.env.CC_TEAM_CODEX_EFFORT || "",
    compactStrategy: process.env.CC_TEAM_COMPACT_STRATEGY || "auto",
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
      case "claude-permission-mode":
      case "claude-permissions":
        options.claudePermissionMode = nextValue();
        break;
      case "claude-bypass-permissions":
      case "dangerously-skip-claude-permissions":
        options.claudeBypassPermissions = true;
        break;
      case "no-claude-bypass-permissions":
        options.claudeBypassPermissions = false;
        break;
      case "codex-model":
        options.codexModel = nextValue();
        break;
      case "codex-provider":
        options.codexProvider = nextValue();
        break;
      case "codex-sandbox":
        options.codexSandbox = nextValue();
        break;
      case "codex-approval-policy":
      case "codex-approval":
      case "codex-ask-for-approval":
        options.codexApprovalPolicy = nextValue();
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
      case "compact-strategy":
      case "compact":
        options.compactStrategy = nextValue();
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
      case "analysis-only":
      case "read-only-stage":
        options.analysisOnly = true;
        break;
      case "quality-gate":
        options.qualityGate = true;
        break;
      case "no-quality-gate":
        options.qualityGate = false;
        break;
      case "json":
        options.json = true;
        break;
      case "skip-review":
        options.skipReview = true;
        break;
      case "skip-planning":
        options.skipPlanning = true;
        break;
      case "skip-codex":
        options.skipCodex = true;
        break;
      case "agent-fallback":
        options.agentFallback = true;
        break;
      case "no-agent-fallback":
      case "strict-agents":
        options.agentFallback = false;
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
  validateClaudePermissionMode(options.claudePermissionMode);
  validateClaudeEffort(options.claudeEffort);
  validateCodexEffort(options.codexEffort);
  validateCodexSandbox(options.codexSandbox);
  validateCodexApprovalPolicy(options.codexApprovalPolicy);
  validateCompactStrategy(options.compactStrategy);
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
    qualityGate: false,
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
  recordRunEvent(context.runDir, {
    phase: "workflow-start",
    workflow: options.workflow,
    label: "workflow",
    agent: "orchestrator"
  });
  try {
    await runWorkflow(context, options);
    recordRunEvent(context.runDir, {
      phase: "workflow-exit",
      workflow: options.workflow,
      label: "workflow",
      agent: "orchestrator",
      code: 0
    });
    printRunSummary(context, `${WORKFLOWS[options.workflow].label} workflow complete`);
  } catch (error) {
    recordRunEvent(context.runDir, {
      phase: "workflow-exit",
      workflow: options.workflow,
      label: "workflow",
      agent: "orchestrator",
      code: 1,
      error: error.message
    });
    throw error;
  }
}

async function commandUi(options) {
  const jobs = new Map();
  const workspace = resolve(options.workspace || process.cwd());

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, `http://${options.host}:${options.port}`);

      if (request.method === "GET" && url.pathname === "/") {
        sendHtml(response, renderUiHtml(workspace), request);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/cache") {
        sendJson(response, getReadCacheStats(), 200, "private, max-age=2", request);
        return;
      }

      if (request.method === "DELETE" && url.pathname === "/api/cache") {
        sendJson(response, clearReadCache());
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/modes") {
        sendJson(response, getWorkflowList(), 200, "private, max-age=3600", request);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/presets") {
        sendJson(response, loadPresets(workspace), 200, "private, max-age=5, stale-while-revalidate=30", request);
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
        sendJson(response, listRuns(workspace, { offset, limit }), 200, "private, max-age=2, stale-while-revalidate=10", request);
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
        sendText(response, content, 200, "private, max-age=300", request);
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
  if (options.analysisOnly) {
    await runAnalysisOnlyWorkflow(context, options);
    return;
  }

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
  await maybeRunPlanningRound(context, options);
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

  await maybeRunPlanningRound(context, bridgeOptions);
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
  await maybeRunPlanningRound(context, options);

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
  const rounds = options.rounds || WORKFLOWS.swarm.defaultRounds;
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

  for (let round = 1; round <= rounds; round += 1) {
    const suffix = rounds > 1 ? `-r${round}` : "";
    await runImplementation(context, options, {
      label: `${options.lead}-swarm-implement${suffix}`,
      extra: [
        "Use the swarm decomposition brief as the execution plan. Keep writes serialized in this workspace.",
        rounds > 1 ? `This is execution round ${round} of ${rounds}; use prior reviews in this run directory as coordination messages.` : ""
      ].filter(Boolean).join("\n")
    });

    if (!options.skipReview) {
      await runReview(context, options, {
        label: `${getReviewer(options)}-swarm-review${suffix}`,
        extra: "Check whether the implementation covered the decomposed subtasks and whether any dependency was skipped."
      });
    }
  }
}

async function maybeRunPlanningRound(context, options) {
  if (!options.skipPlanning) {
    await runPlanningRound(context, options);
    return;
  }
  const skippedBrief = [
    "# Planning skipped",
    "",
    "Planning was skipped by `--skip-planning`.",
    "",
    "Use the task text and any referenced prior-stage artifacts as the coordination brief.",
    "",
    "Task:",
    "",
    context.task.trim(),
    ""
  ].join("\n");
  writeFileSync(context.files.brief, skippedBrief, "utf8");
  console.log("skipped planning (using task as collaboration brief)");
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
  const executionPrompt = buildAgentExecutionPrompt(prompt, { agent, mode, label, options });

  writeFileSync(promptFile, executionPrompt, "utf8");

  const invocation = buildInvocation(agent, mode, context.workspace, resultFile, options);
  writeFileSync(commandFile, `${formatCommand(invocation.command, invocation.args)}\n`, "utf8");

  if (agent === "codex" && options.skipCodex) {
    const skippedText = [
      `# ${label}`,
      "",
      "Codex was skipped for this run because `--skip-codex` or `CC_TEAM_SKIP_CODEX=1` was enabled.",
      "",
      "Reason:",
      "- The local Codex CLI provider/auth check failed before this workflow started.",
      "- This artifact is intentionally present so downstream stages can see that the Codex branch was unavailable.",
      ""
    ].join("\n");
    writeFileSync(resultFile, skippedText, "utf8");
    writeFileSync(stdoutFile, skippedText, "utf8");
    writeFileSync(stderrFile, "", "utf8");
    console.log(`skipped ${label} (codex disabled)`);
    return;
  }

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
    input: executionPrompt,
    timeoutMs: options.timeoutMin * 60_000,
    allowFailure: true,
    completionFile: agent === "codex" ? resultFile : "",
    label,
    agent,
    runDir: context.runDir,
    heartbeatMs: DEFAULT_HEARTBEAT_MS
  });

  writeFileSync(stdoutFile, result.stdout, "utf8");
  writeFileSync(stderrFile, result.stderr, "utf8");

  if (result.code !== 0) {
    const failure = formatProcessFailure(invocation.command, invocation.args, result);
    if (canUseExistingAgentArtifact(agent, resultFile, result)) {
      const qualityFailure = validateAgentArtifact({
        agent,
        mode,
        label,
        context,
        options,
        resultFile,
        stdout: result.stdout,
        stderr: result.stderr
      });
      if (qualityFailure) {
        await handleAgentQualityFailure({
          agent,
          mode,
          prompt,
          context,
          options,
          label,
          resultFile,
          qualityFailure
        });
        return;
      }
      appendArtifactWarning(resultFile, [
        `Codex process exited with code ${result.code} after writing this artifact.`,
        "The artifact is preserved because it is non-empty; review it before using for high-stakes work."
      ].join(" "));
      console.log(`done    ${label} (artifact preserved after process warning)`);
      return;
    }
    if (isContextOverflowFailure(failure)) {
      const compactResult = await runAgentCompactRetry({
        agent,
        mode,
        prompt,
        context,
        options,
        label,
        resultFile,
        failure
      });
      if (compactResult.ok) return;
      const skippedFallbackFile = join(context.runDir, `${label}.fallback-skipped.md`);
      writeFileSync(skippedFallbackFile, buildFallbackSkippedMarkdown({
        label,
        originalAgent: agent,
        failure: compactResult.failure || failure,
        reason: compactResult.skipped
          ? "context-overflow-compact-disabled"
          : "context-overflow-compact-retry-failed"
      }), "utf8");
      throw new Error([
        compactResult.failure || failure,
        "",
        "Fallback skipped: the failed agent exhausted its context window. Retrying with another agent would likely waste tokens; use compact retry or split the stage first."
      ].join("\n"));
    }
    if (!options.agentFallback) {
      throw new Error(failure);
    }
    await runAgentFallback({
      originalAgent: agent,
      mode,
      prompt,
      context,
      options,
      label,
      resultFile,
      failure
    });
    return;
  }

  if (agent === "claude" || !existsSync(resultFile)) {
    const output = result.stdout.trim() || result.stderr.trim();
    writeFileSync(resultFile, `${output}\n`, "utf8");
  }

  const qualityFailure = validateAgentArtifact({
    agent,
    mode,
    label,
    context,
    options,
    resultFile,
    stdout: result.stdout,
    stderr: result.stderr
  });
  if (qualityFailure) {
    await handleAgentQualityFailure({
      agent,
      mode,
      prompt,
      context,
      options,
      label,
      resultFile,
      qualityFailure
    });
    return;
  }

  console.log(`done    ${label}`);
}

async function runAgentCompactRetry({ agent, mode, prompt, context, options, label, resultFile, failure }) {
  const strategy = options.compactStrategy || "auto";
  if (strategy === "none" || strategy === "split-stage") {
    return {
      ok: false,
      skipped: true,
      failure: [
        failure,
        "",
        `Compact retry skipped by strategy: ${strategy}.`
      ].join("\n")
    };
  }

  const retryLabel = `${label}.compact-retry`;
  const retryPrompt = buildAgentExecutionPrompt(
    buildAgentCompactRetryPrompt({ agent, mode, prompt, context, label, failure, strategy }),
    { agent, mode, label: retryLabel, options }
  );
  const retryPromptFile = join(context.runDir, `${retryLabel}.prompt.md`);
  const retryCommandFile = join(context.runDir, `${retryLabel}.command.txt`);
  const retryStdoutFile = join(context.runDir, `${retryLabel}.stdout.txt`);
  const retryStderrFile = join(context.runDir, `${retryLabel}.stderr.txt`);
  const invocation = buildInvocation(agent, mode, context.workspace, resultFile, options);

  console.log(`compact ${label}: retrying ${agent} with ${strategy} strategy`);
  writeFileSync(retryPromptFile, retryPrompt, "utf8");
  writeFileSync(retryCommandFile, `${formatCommand(invocation.command, invocation.args)}\n`, "utf8");
  if (existsSync(resultFile)) rmSync(resultFile, { force: true });

  const result = await runProcess(invocation.command, invocation.args, {
    cwd: context.workspace,
    input: retryPrompt,
    timeoutMs: options.timeoutMin * 60_000,
    allowFailure: true,
    completionFile: agent === "codex" ? resultFile : "",
    label: retryLabel,
    agent,
    runDir: context.runDir,
    heartbeatMs: DEFAULT_HEARTBEAT_MS
  });

  writeFileSync(retryStdoutFile, result.stdout, "utf8");
  writeFileSync(retryStderrFile, result.stderr, "utf8");
  if (result.code !== 0) {
    return {
      ok: false,
      failure: [
        failure,
        "",
        `Compact retry also failed:`,
        formatProcessFailure(invocation.command, invocation.args, result)
      ].join("\n")
    };
  }

  if (agent === "claude" || !existsSync(resultFile)) {
    const output = result.stdout.trim() || result.stderr.trim();
    writeFileSync(resultFile, `${output}\n`, "utf8");
  }

  const qualityFailure = validateAgentArtifact({
    agent,
    mode,
    label: retryLabel,
    context,
    options,
    resultFile,
    stdout: result.stdout,
    stderr: result.stderr
  });
  if (qualityFailure) {
    return {
      ok: false,
      failure: buildArtifactQualityError(agent, retryLabel, qualityFailure)
    };
  }

  prependCompactNotice(resultFile, agent, strategy, failure);
  console.log(`done    ${label} (${agent} compact retry)`);
  return { ok: true };
}

function buildAgentCompactRetryPrompt({ agent, mode, prompt, context, label, failure, strategy }) {
  return [
    `You are ${agent} recovering a failed ${mode} artifact for cc-team.`,
    "",
    `Compact strategy: ${strategy}`,
    `Workspace: ${context.workspace}`,
    `Run directory: ${context.runDir}`,
    `Original artifact label: ${label}`,
    "",
    "The previous attempt failed because the context window was exhausted.",
    "Recover by using the agent/framework's compact pattern where available:",
    "- Prefer existing run artifacts and summaries over broad source reads.",
    "- Read task.md, collaboration-brief.md, and prior *.md artifacts in this run directory first.",
    "- If source verification is required, use targeted rg/Select-String for exact symbols only.",
    "- Do not redo broad web search or recursive repository scans.",
    "- If the task is still too large, produce a split-stage recovery plan instead of consuming more context.",
    "",
    "Primary failure:",
    "",
    "```text",
    compactFailureForPrompt(failure),
    "```",
    "",
    "Original request, compacted:",
    "",
    "```text",
    String(prompt || "").slice(0, 8000),
    "```",
    "",
    "Return the complete requested Markdown artifact."
  ].join("\n");
}

function prependCompactNotice(file, agent, strategy, failure) {
  const body = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  const notice = [
    `> Compact retry notice: ${agent} regenerated this artifact after a context-window failure using strategy \`${strategy}\`.`,
    `> Primary failure: ${compactFailureForPrompt(failure).split("\n")[0]}`,
    ""
  ].join("\n");
  writeFileSync(file, `${notice}${body}\n`, "utf8");
}

function canUseExistingAgentArtifact(agent, resultFile, result) {
  if (agent !== "codex" || result.code !== 124) return false;
  if (!existsSync(resultFile)) return false;
  try {
    return statSync(resultFile).isFile() && statSync(resultFile).size > 0;
  } catch {
    return false;
  }
}

function isContextOverflowFailure(text) {
  return /context (?:window|length)|ran out of room|maximum context|too many tokens|token limit/i.test(String(text || ""));
}

function buildFallbackSkippedMarkdown({ label, originalAgent, failure, reason }) {
  return [
    `# ${label} fallback skipped`,
    "",
    `Fallback from ${originalAgent} was skipped.`,
    "",
    `Reason: ${reason}`,
    "",
    "Primary failure:",
    "",
    "```text",
    compactFailureForPrompt(failure),
    "```",
    "",
    "Recommended recovery:",
    "- Compact the prompt.",
    "- Reuse prior artifacts instead of re-reading the full repository.",
    "- Split official-document research from project-source analysis.",
    ""
  ].join("\n");
}

function appendArtifactWarning(file, warning) {
  const body = readFileSync(file, "utf8").trim();
  const note = [
    "",
    "> Process warning: " + warning,
    ""
  ].join("\n");
  writeFileSync(file, `${body}${note}`, "utf8");
}

async function runAgentFallback({ originalAgent, mode, prompt, context, options, label, resultFile, failure }) {
  const fallbackAgent = oppositeAgent(originalAgent);
  if (fallbackAgent === "codex" && options.skipCodex) {
    const skippedFallbackFile = join(context.runDir, `${label}.fallback-codex.skipped.md`);
    const skippedText = [
      `# ${label} fallback skipped`,
      "",
      `Fallback from ${originalAgent} to Codex was requested, but Codex is disabled by \`--skip-codex\` or \`CC_TEAM_SKIP_CODEX=1\`.`,
      "",
      "Primary failure:",
      "",
      "```text",
      compactFailureForPrompt(failure),
      "```",
      ""
    ].join("\n");
    writeFileSync(skippedFallbackFile, skippedText, "utf8");
    throw new Error([
      failure,
      "",
      "Fallback Codex is disabled by --skip-codex; no Codex fallback was invoked."
    ].join("\n"));
  }
  const rawFallbackPrompt = buildAgentFallbackPrompt(originalAgent, fallbackAgent, prompt, failure);
  const fallbackPrompt = buildAgentExecutionPrompt(
    rawFallbackPrompt,
    { agent: fallbackAgent, mode, label: `${label}-fallback`, options }
  );
  const fallbackCommandFile = join(context.runDir, `${label}.fallback-${fallbackAgent}.command.txt`);
  const fallbackPromptFile = join(context.runDir, `${label}.fallback-${fallbackAgent}.prompt.md`);
  const fallbackStdoutFile = join(context.runDir, `${label}.fallback-${fallbackAgent}.stdout.txt`);
  const fallbackStderrFile = join(context.runDir, `${label}.fallback-${fallbackAgent}.stderr.txt`);
  const fallbackFailureFile = join(context.runDir, `${label}.failure.md`);
  const fallbackInvocation = buildInvocation(fallbackAgent, mode, context.workspace, resultFile, options);

  console.log(`fallback ${label}: ${originalAgent} -> ${fallbackAgent}`);
  writeFileSync(fallbackFailureFile, buildAgentFailureMarkdown(originalAgent, failure), "utf8");
  writeFileSync(fallbackPromptFile, fallbackPrompt, "utf8");
  writeFileSync(fallbackCommandFile, `${formatCommand(fallbackInvocation.command, fallbackInvocation.args)}\n`, "utf8");
  if (existsSync(resultFile)) rmSync(resultFile, { force: true });

  const fallbackResult = await runProcess(fallbackInvocation.command, fallbackInvocation.args, {
    cwd: context.workspace,
    input: fallbackPrompt,
    timeoutMs: options.timeoutMin * 60_000,
    allowFailure: true,
    completionFile: fallbackAgent === "codex" ? resultFile : "",
    label: `${label}.fallback-${fallbackAgent}`,
    agent: fallbackAgent,
    runDir: context.runDir,
    heartbeatMs: DEFAULT_HEARTBEAT_MS
  });

  writeFileSync(fallbackStdoutFile, fallbackResult.stdout, "utf8");
  writeFileSync(fallbackStderrFile, fallbackResult.stderr, "utf8");

  if (fallbackResult.code !== 0) {
    if (canUseExistingAgentArtifact(fallbackAgent, resultFile, fallbackResult)) {
      const qualityFailure = validateAgentArtifact({
        agent: fallbackAgent,
        mode,
        label,
        context,
        options,
        resultFile,
        stdout: fallbackResult.stdout,
        stderr: fallbackResult.stderr
      });
      if (qualityFailure) {
        const fallbackFailure = buildArtifactQualityError(fallbackAgent, label, qualityFailure);
        writeFileSync(
          join(context.runDir, `${label}.fallback-${fallbackAgent}.quality-failure.md`),
          buildArtifactQualityFailureMarkdown({
            agent: fallbackAgent,
            label,
            mode,
            resultFile,
            failure: qualityFailure
          }),
          "utf8"
        );
        throw new Error([
          failure,
          "",
          `Fallback ${fallbackAgent} wrote an unusable artifact after timeout:`,
          fallbackFailure
        ].join("\n"));
      }
      appendArtifactWarning(resultFile, [
        `${fallbackAgent} fallback process exited with code ${fallbackResult.code} after writing this artifact.`,
        "The artifact is preserved because it is non-empty; review it before using for high-stakes work."
      ].join(" "));
      prependFallbackNotice(resultFile, originalAgent, fallbackAgent, failure);
      console.log(`done    ${label} (${fallbackAgent} fallback artifact preserved)`);
      return;
    }
    const fallbackFailure = formatProcessFailure(fallbackInvocation.command, fallbackInvocation.args, fallbackResult);
    throw new Error([
      failure,
      "",
      `Fallback ${fallbackAgent} also failed:`,
      fallbackFailure
    ].join("\n"));
  }

  if (fallbackAgent === "claude" || !existsSync(resultFile)) {
    const output = fallbackResult.stdout.trim() || fallbackResult.stderr.trim();
    writeFileSync(resultFile, `${output}\n`, "utf8");
  }

  const qualityFailure = validateAgentArtifact({
    agent: fallbackAgent,
    mode,
    label,
    context,
    options,
    resultFile,
    stdout: fallbackResult.stdout,
    stderr: fallbackResult.stderr
  });
  if (qualityFailure) {
    writeFileSync(
      join(context.runDir, `${label}.fallback-${fallbackAgent}.quality-failure.md`),
      buildArtifactQualityFailureMarkdown({
        agent: fallbackAgent,
        label,
        mode,
        resultFile,
        failure: qualityFailure
      }),
      "utf8"
    );
    if (fallbackAgent === "claude") {
      const retry = await runClaudeDirectRetry({
        mode,
        prompt: rawFallbackPrompt,
        context,
        options,
        label: `${label}.fallback-${fallbackAgent}`,
        resultFile,
        qualityFailure
      });
      if (retry.ok) {
        prependFallbackNotice(resultFile, originalAgent, fallbackAgent, failure);
        console.log(`done    ${label} (${fallbackAgent} fallback, stdout retry)`);
        return;
      }
      writeFileSync(
        join(context.runDir, `${label}.fallback-${fallbackAgent}.retry-quality-failure.md`),
        buildArtifactQualityFailureMarkdown({
          agent: fallbackAgent,
          label,
          mode,
          resultFile,
          failure: retry.qualityFailure || qualityFailure
        }),
        "utf8"
      );
    }
    const fallbackFailure = buildArtifactQualityError(fallbackAgent, label, qualityFailure);
    throw new Error([
      failure,
      "",
      `Fallback ${fallbackAgent} produced an unusable artifact:`,
      fallbackFailure
    ].join("\n"));
  }

  prependFallbackNotice(resultFile, originalAgent, fallbackAgent, failure);
  console.log(`done    ${label} (${fallbackAgent} fallback)`);
}

function buildAgentFallbackPrompt(originalAgent, fallbackAgent, prompt, failure) {
  return [
    `You are ${fallbackAgent} acting as an emergency fallback for the unavailable ${originalAgent} agent.`,
    "",
    "The multi-agent workflow must keep moving, but you must be transparent:",
    `- Produce the artifact originally requested from ${originalAgent}.`,
    `- Clearly state that this artifact was generated by ${fallbackAgent} as a fallback.`,
    "- Preserve the original role's perspective as much as possible.",
    "- Do not edit files unless the original prompt explicitly allowed it.",
    "",
    "Original agent failure:",
    "",
    "```text",
    compactFailureForPrompt(failure),
    "```",
    "",
    "Original prompt:",
    "",
    prompt
  ].join("\n");
}

function buildAgentFailureMarkdown(agent, failure) {
  return [
    `# ${agent} agent failure`,
    "",
    "The primary agent could not complete this artifact. The workflow may continue through a fallback agent if enabled.",
    "",
    "```text",
    failure.trim(),
    "```",
    ""
  ].join("\n");
}

function prependFallbackNotice(file, originalAgent, fallbackAgent, failure) {
  const body = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  const notice = [
    `> Fallback notice: ${originalAgent} failed, so ${fallbackAgent} generated this artifact to keep the staged workflow moving.`,
    `> Primary failure: ${compactFailureForPrompt(failure).split("\n")[0]}`,
    ""
  ].join("\n");
  writeFileSync(file, `${notice}${body}\n`, "utf8");
}

function compactFailureForPrompt(failure) {
  return String(failure || "").trim().slice(0, 2000);
}

function buildAgentExecutionPrompt(prompt, { agent, mode, label, options = {} }) {
  if (options.qualityGate === false) return prompt;
  const outputChannel = agent === "claude"
    ? "directly to stdout"
    : "through the final CLI response captured by the configured output artifact";
  return [
    prompt,
    "",
    "Output contract for cc-team:",
    `- You are producing the final artifact for ${label} (${agent}/${mode}).`,
    "- You may use Skills, subagents, planning tools, scratch files, or internal notes if your CLI supports them.",
    `- Regardless of any internal delegation, the final answer must be emitted ${outputChannel} as complete Markdown.`,
    "- Do not finish with only a progress/status sentence such as 'writing the plan file' or 'collected enough information'.",
    "- If you create or update a separate plan/artifact file, include its path and the full useful content or a faithful detailed summary in the final artifact.",
    "- The orchestrator will treat status-only output as a failed artifact and may retry or hand off to the other agent."
  ].join("\n");
}

function validateAgentArtifact({ agent, mode, label, context, options, resultFile, stdout = "", stderr = "" }) {
  if (options.qualityGate === false || options.dryRun) return null;
  if (agent === "codex" && options.skipCodex) return null;

  const text = readIfExists(resultFile).trim();
  const combinedOutput = [text, stdout, stderr].filter(Boolean).join("\n").trim();
  if (!text) {
    return {
      reason: "empty-artifact",
      detail: `No Markdown artifact was written to ${resultFile}.`,
      chars: 0,
      excerpt: combinedOutput.slice(0, 1000)
    };
  }

  const statusPattern = text.length <= STATUS_ONLY_MAX_CHARS
    ? STATUS_ONLY_PATTERNS.find((pattern) => pattern.test(text))
    : null;
  if (statusPattern) {
    return {
      reason: "status-only-output",
      detail: `Artifact looks like a progress/status sentence instead of the requested ${mode} output.`,
      chars: text.length,
      excerpt: text.slice(0, 1000)
    };
  }

  const minChars = getMinArtifactChars(mode, label, context);
  const hasMarkdownStructure = /(^|\n)\s{0,3}#{1,6}\s+\S/.test(text)
    || /(^|\n)\s*[-*]\s+\S/.test(text)
    || /(^|\n)\s*\d+\.\s+\S/.test(text);
  if (text.length < minChars && !hasMarkdownStructure) {
    return {
      reason: "too-short-artifact",
      detail: `Artifact is ${text.length} characters; expected at least ${minChars} or visible Markdown structure.`,
      chars: text.length,
      excerpt: text.slice(0, 1000)
    };
  }

  if (isSubstantialStage(label, context) && text.length < SUBSTANTIAL_STAGE_MIN_CHARS) {
    return {
      reason: "short-stage-artifact",
      detail: `This staged workflow artifact is ${text.length} characters; expected at least ${SUBSTANTIAL_STAGE_MIN_CHARS}.`,
      chars: text.length,
      excerpt: text.slice(0, 1000)
    };
  }

  return null;
}

function getMinArtifactChars(mode, label, context) {
  if (isSubstantialStage(label, context)) return SUBSTANTIAL_STAGE_MIN_CHARS;
  return AGENT_ARTIFACT_MIN_CHARS[mode] || AGENT_ARTIFACT_MIN_CHARS.default;
}

function isSubstantialStage(label, context) {
  const task = String(context?.task || "");
  return context?.workflow === "consensus"
    || String(label || "").includes("analysis")
    || /阶段\s*[1-7]|项目体检|能力矩阵|链路测试|测试闭环|功能组|成熟化|最终复审/u.test(task);
}

async function handleAgentQualityFailure({ agent, mode, prompt, context, options, label, resultFile, qualityFailure }) {
  const failureMarkdown = buildArtifactQualityFailureMarkdown({
    agent,
    label,
    mode,
    resultFile,
    failure: qualityFailure
  });
  writeFileSync(join(context.runDir, `${label}.quality-failure.md`), failureMarkdown, "utf8");
  if (existsSync(resultFile)) {
    writeFileSync(join(context.runDir, `${label}.invalid-before-quality-recovery.md`), readFileSync(resultFile, "utf8"), "utf8");
  }

  if (agent === "claude") {
    console.log(`retry   ${label}: claude stdout artifact was incomplete`);
    const retry = await runClaudeDirectRetry({
      mode,
      prompt,
      context,
      options,
      label,
      resultFile,
      qualityFailure
    });
    if (retry.ok) {
      console.log(`done    ${label} (claude stdout retry)`);
      return;
    }
    writeFileSync(
      join(context.runDir, `${label}.retry-quality-failure.md`),
      buildArtifactQualityFailureMarkdown({
        agent,
        label,
        mode,
        resultFile,
        failure: retry.qualityFailure || qualityFailure
      }),
      "utf8"
    );
  }

  const failure = buildArtifactQualityError(agent, label, qualityFailure);
  if (!options.agentFallback) {
    throw new Error(failure);
  }
  await runAgentFallback({
    originalAgent: agent,
    mode,
    prompt,
    context,
    options,
    label,
    resultFile,
    failure
  });
}

async function runClaudeDirectRetry({ mode, prompt, context, options, label, resultFile, qualityFailure }) {
  const retryPrompt = buildClaudeDirectRetryPrompt(prompt, qualityFailure);
  const retryLabel = `${label}.claude-stdout-retry`;
  const retryPromptFile = join(context.runDir, `${retryLabel}.prompt.md`);
  const retryCommandFile = join(context.runDir, `${retryLabel}.command.txt`);
  const retryStdoutFile = join(context.runDir, `${retryLabel}.stdout.txt`);
  const retryStderrFile = join(context.runDir, `${retryLabel}.stderr.txt`);
  const invocation = buildInvocation("claude", mode, context.workspace, resultFile, options);

  writeFileSync(retryPromptFile, retryPrompt, "utf8");
  writeFileSync(retryCommandFile, `${formatCommand(invocation.command, invocation.args)}\n`, "utf8");
  if (existsSync(resultFile)) rmSync(resultFile, { force: true });

  const result = await runProcess(invocation.command, invocation.args, {
    cwd: context.workspace,
    input: retryPrompt,
    timeoutMs: options.timeoutMin * 60_000,
    allowFailure: true,
    label: retryLabel,
    agent: "claude",
    runDir: context.runDir,
    heartbeatMs: DEFAULT_HEARTBEAT_MS
  });

  writeFileSync(retryStdoutFile, result.stdout, "utf8");
  writeFileSync(retryStderrFile, result.stderr, "utf8");
  if (result.code !== 0) {
    return {
      ok: false,
      qualityFailure: {
        reason: "retry-process-failed",
        detail: formatProcessFailure(invocation.command, invocation.args, result),
        chars: 0,
        excerpt: result.stderr.trim() || result.stdout.trim()
      }
    };
  }

  const output = result.stdout.trim() || result.stderr.trim();
  writeFileSync(resultFile, `${output}\n`, "utf8");
  const retryFailure = validateAgentArtifact({
    agent: "claude",
    mode,
    label,
    context,
    options,
    resultFile,
    stdout: result.stdout,
    stderr: result.stderr
  });
  return retryFailure ? { ok: false, qualityFailure: retryFailure } : { ok: true };
}

function buildClaudeDirectRetryPrompt(prompt, qualityFailure) {
  return [
    "Your previous Claude CLI response was not accepted by the local cc-team orchestrator.",
    "",
    "Quality failure:",
    "",
    "```text",
    formatQualityFailureForPrompt(qualityFailure),
    "```",
    "",
    "Repair instruction:",
    "- Do not call subagents, Skills, planning workflows, or write plan files in this retry.",
    "- Re-read only what is necessary.",
    "- Emit the complete requested Markdown artifact directly to stdout.",
    "- Do not output a status sentence. Start with a Markdown heading.",
    "",
    "Original prompt:",
    "",
    prompt
  ].join("\n");
}

function buildArtifactQualityError(agent, label, failure) {
  return [
    `${agent} produced an unusable artifact for ${label}.`,
    `Reason: ${failure.reason}`,
    failure.detail,
    failure.excerpt ? `Excerpt:\n${failure.excerpt}` : ""
  ].filter(Boolean).join("\n\n");
}

function buildArtifactQualityFailureMarkdown({ agent, label, mode, resultFile, failure }) {
  return [
    `# Artifact quality failure: ${label}`,
    "",
    `Agent: ${agent}`,
    `Mode: ${mode}`,
    `Result file: ${resultFile}`,
    `Reason: ${failure.reason}`,
    "",
    "Detail:",
    "",
    failure.detail || "(none)",
    "",
    "Excerpt:",
    "",
    "```text",
    failure.excerpt || "",
    "```",
    ""
  ].join("\n");
}

function formatQualityFailureForPrompt(failure) {
  return [
    `Reason: ${failure.reason}`,
    failure.detail || "",
    failure.excerpt ? `Excerpt:\n${failure.excerpt}` : ""
  ].filter(Boolean).join("\n").slice(0, 2000);
}

function buildInvocation(agent, mode, workspace, outputFile, options = {}) {
  if (agent === "codex") {
    const sandbox = options.codexSandbox || DEFAULT_CODEX_SANDBOX;
    const approvalPolicy = options.codexApprovalPolicy || DEFAULT_CODEX_APPROVAL_POLICY;
    const modelArgs = options.codexModel ? ["-m", options.codexModel] : [];
    const providerArgs = options.codexProvider ? ["-c", `model_provider=${options.codexProvider}`] : [];
    const effortArgs = options.codexEffort ? ["-c", `model_reasoning_effort=${options.codexEffort}`] : [];
    return {
      command: "codex",
      args: [
        "-a",
        approvalPolicy,
        "exec",
        ...modelArgs,
        ...providerArgs,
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

  const permissionMode = options.claudePermissionMode || DEFAULT_CLAUDE_PERMISSION_MODE;
  const modelArgs = options.claudeModel ? ["--model", options.claudeModel] : [];
  const effortArgs = options.claudeEffort ? ["--effort", options.claudeEffort] : [];
  const bypassArgs = options.claudeBypassPermissions ? ["--dangerously-skip-permissions"] : [];
  return {
    command: "claude",
    args: [
      "-p",
      ...modelArgs,
      ...effortArgs,
      ...bypassArgs,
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

function buildAnalysisSynthesisPrompt(agent, context) {
  const brief = readIfExists(context.files.brief);
  const reviewer = getReviewer({ lead: agent });
  const analysisReview = readIfExists(join(context.runDir, `${reviewer}-analysis-review.md`));
  return [
    `You are the ${agent} read-only stage synthesizer for a Claude + Codex local coding team.`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Collaboration brief:",
    brief || "(No collaboration brief was found.)",
    "",
    "Peer read-only review:",
    analysisReview || "(No peer review was found.)",
    "",
    "Rules:",
    "- Do not edit files.",
    "- Produce the requested stage artifact, not an implementation patch.",
    "- Include concrete file paths, functions, modules, test targets, and verification commands when applicable.",
    "- Separate findings, risks, recommendations, test backlog, and input for the next stage."
  ].join("\n");
}

function buildAnalysisDraftPrompt(agent, context) {
  return [
    `You are the ${agent} lead read-only analyst for a Claude + Codex local coding team.`,
    "",
    `Workspace: ${context.workspace}`,
    "",
    "Task:",
    context.task.trim(),
    "",
    "Rules:",
    "- Do not edit files.",
    "- Produce a concrete draft of the requested stage artifact.",
    "- Prefer prior stage artifacts and targeted file reads over broad repository scans.",
    "- Include concrete file paths, functions, modules, test targets, and verification commands when applicable.",
    "- Separate findings, risks, recommendations, test backlog, and input for the next stage."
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
    claudePermissionMode: options.claudePermissionMode || "",
    claudeBypassPermissions: Boolean(options.claudeBypassPermissions),
    codexModel: options.codexModel || "",
    codexProvider: options.codexProvider || "",
    codexSandbox: options.codexSandbox || "",
    codexApprovalPolicy: options.codexApprovalPolicy || "",
    effort: options.effort || "",
    claudeEffort: options.claudeEffort || "",
    codexEffort: options.codexEffort || "",
    compactStrategy: options.compactStrategy || "auto",
    dryRun: Boolean(options.dryRun),
    qualityGate: options.qualityGate !== false,
    analysisOnly: Boolean(options.analysisOnly),
    skipPlanning: Boolean(options.skipPlanning),
    skipReview: Boolean(options.skipReview),
    skipCodex: Boolean(options.skipCodex),
    timeoutMin: options.timeoutMin,
    rounds: options.rounds || workflow.defaultRounds
  };

  writeFileSync(join(context.runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(context.files.task, `${context.task.trim()}\n`, "utf8");
}

function recordRunEvent(runDir, event) {
  if (!runDir) return;
  const payload = {
    ts: new Date().toISOString(),
    ...event
  };
  try {
    appendFileSync(join(runDir, "events.ndjson"), `${JSON.stringify(payload)}\n`, "utf8");
    updateRunStatus(runDir, payload);
  } catch (error) {
    if (process.env.DEBUG) {
      console.error(`Failed to record run event: ${error.message}`);
    }
  }
}

function updateRunStatus(runDir, event) {
  const statusPath = join(runDir, "status.json");
  let status = {};
  if (existsSync(statusPath)) {
    try {
      status = JSON.parse(readFileSync(statusPath, "utf8"));
    } catch {
      status = {};
    }
  }

  const steps = Array.isArray(status.steps) ? status.steps : [];
  if (event.label) {
    const index = steps.findIndex((step) => step.label === event.label);
    const previous = index >= 0 ? steps[index] : {
      label: event.label,
      agent: event.agent || "",
      startedAt: event.ts
    };
    const next = {
      ...previous,
      agent: event.agent || previous.agent || "",
      pid: event.pid || previous.pid || "",
      state: event.phase === "exit"
        ? (event.code === 0 ? "complete" : "failed")
        : "running",
      updatedAt: event.ts,
      elapsed: event.elapsed || previous.elapsed || "",
      stdout: event.stdout || previous.stdout || "",
      stderr: event.stderr || previous.stderr || "",
      lastOutputAge: event.lastOutputAge || previous.lastOutputAge || "",
      artifact: event.artifact || previous.artifact || "",
      error: event.error || previous.error || ""
    };
    if (event.phase === "exit") {
      next.finishedAt = event.ts;
      next.exitCode = event.code;
    }
    if (index >= 0) {
      steps[index] = next;
    } else {
      steps.push(next);
    }
  }

  const workflowExit = event.phase === "workflow-exit";
  const workflowFailed = workflowExit && event.code !== 0;
  const workflowComplete = workflowExit && event.code === 0;
  const hasRunningStep = steps.some((step) => step.state === "running");
  const hasFailedStep = steps.some((step) => step.state === "failed");
  const allKnownStepsFinished = steps.length > 0 && !hasRunningStep;
  const inferredComplete = !workflowExit && event.phase === "exit" && allKnownStepsFinished && !hasFailedStep;
  const inferredFailed = !workflowExit && event.phase === "exit" && allKnownStepsFinished && hasFailedStep;
  const nextStatus = {
    runDir,
    startedAt: status.startedAt || event.ts,
    updatedAt: event.ts,
    state: workflowComplete || inferredComplete
      ? "complete"
      : workflowFailed || inferredFailed
        ? "failed"
        : "running",
    workflow: event.workflow || status.workflow || "",
    lastEvent: event,
    steps: steps.slice(-80)
  };
  writeFileSync(statusPath, `${JSON.stringify(nextStatus, null, 2)}\n`, "utf8");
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
  const version = getFileVersion(file);
  const cached = READ_CACHE.presets.get(file, version);
  if (cached) return cloneJson(cached);

  if (!existsSync(file)) {
    const empty = { presets: [] };
    READ_CACHE.presets.set(file, empty, { version });
    return cloneJson(empty);
  }

  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const presets = Array.isArray(parsed.presets) ? parsed.presets : [];
    const value = { presets };
    READ_CACHE.presets.set(file, value, { version });
    return cloneJson(value);
  } catch {
    const empty = { presets: [] };
    READ_CACHE.presets.set(file, empty, { version });
    return cloneJson(empty);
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
  READ_CACHE.presets.delete(getPresetsFile(workspace));
  return { ok: true, preset, presets };
}

function deletePreset(workspace, rawId) {
  const id = sanitizePresetId(decodeURIComponent(rawId));
  const current = loadPresets(workspace);
  const presets = current.presets.filter((item) => item.id !== id);
  writePresetsFile(workspace, { presets });
  READ_CACHE.presets.delete(getPresetsFile(workspace));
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
    claudePermissionMode: String(config.claudePermissionMode || ""),
    claudeBypassPermissions: Boolean(config.claudeBypassPermissions),
    codexModel: String(config.codexModel || ""),
    codexProvider: String(config.codexProvider || ""),
    codexSandbox: String(config.codexSandbox || ""),
    codexApprovalPolicy: String(config.codexApprovalPolicy || ""),
    claudeEffort: String(config.claudeEffort || ""),
    codexEffort: String(config.codexEffort || ""),
    compactStrategy: String(config.compactStrategy || "auto"),
    task: String(config.task || ""),
    dryRun: Boolean(config.dryRun),
    qualityGate: config.qualityGate !== false,
    analysisOnly: Boolean(config.analysisOnly),
    skipPlanning: Boolean(config.skipPlanning),
    skipReview: Boolean(config.skipReview),
    skipCodex: Boolean(config.skipCodex),
    agentFallback: config.agentFallback !== false
  };
}

async function runAnalysisOnlyWorkflow(context, options) {
  if (options.workflow === "consensus") {
    await runConsensusWorkflow(context, options);
    return;
  }

  if (options.workflow === "swarm") {
    console.log(`\nDecomposing task with Claude and Codex in read-only mode...`);
    await Promise.all([
      runAgent({
        agent: "claude",
        mode: "plan",
        prompt: buildDecompositionPrompt("claude", context),
        context,
        options,
        label: "claude-analysis-decompose"
      }),
      runAgent({
        agent: "codex",
        mode: "plan",
        prompt: buildDecompositionPrompt("codex", context),
        context,
        options,
        label: "codex-analysis-decompose"
      })
    ]);
    writeSwarmBrief(context);
    await runAgent({
      agent: options.lead,
      mode: "plan",
      prompt: buildAnalysisSynthesisPrompt(options.lead, context),
      context,
      options,
      label: `${options.lead}-analysis-synthesis`
    });
    return;
  }

  if (options.workflow === "pair" || options.workflow === "codex-bridge") {
    await runPairAnalysisOnlyWorkflow(context, options);
    return;
  }

  await runPlanningRound(context, options);
  if (!options.skipReview) {
    await runSpecialistReview(context, options, {
      agent: getReviewer(options),
      label: `${getReviewer(options)}-analysis-review`,
      title: `${getReviewer(options)} read-only review`,
      focus: "Review the stage artifact plan and identify gaps. Do not edit files."
    });
  }
  await runAgent({
    agent: options.lead,
    mode: "plan",
    prompt: buildAnalysisSynthesisPrompt(options.lead, context),
    context,
    options,
    label: `${options.lead}-analysis-synthesis`
  });
}

async function runPairAnalysisOnlyWorkflow(context, options) {
  const lead = options.lead || "codex";
  const reviewer = getReviewer(options);
  console.log(`\nDrafting read-only stage artifact with ${lead}...`);
  await runAgent({
    agent: lead,
    mode: "plan",
    prompt: buildAnalysisDraftPrompt(lead, context),
    context,
    options,
    label: `${lead}-analysis-draft`
  });

  const draft = readIfExists(join(context.runDir, `${lead}-analysis-draft.md`));
  if (draft) {
    writeFileSync(context.files.brief, draft, "utf8");
  }

  if (!options.skipReview) {
    await runSpecialistReview(context, options, {
      agent: reviewer,
      label: `${reviewer}-analysis-review`,
      title: `${reviewer} read-only review`,
      focus: "Review the lead draft for missing coverage, vague tests, incorrect file references, and risky assumptions. Do not edit files."
    });
  }

  console.log(`\nSynthesizing read-only stage artifact with ${lead}...`);
  await runAgent({
    agent: lead,
    mode: "plan",
    prompt: buildAnalysisSynthesisPrompt(lead, context),
    context,
    options,
    label: `${lead}-analysis-synthesis`
  });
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
  const claudePermissionMode = String(body.claudePermissionMode || "").trim();
  const claudeBypassPermissions = Boolean(body.claudeBypassPermissions);
  const codexModel = String(body.codexModel || "").trim();
  const codexProvider = String(body.codexProvider || "").trim();
  const codexSandbox = String(body.codexSandbox || "").trim();
  const codexApprovalPolicy = String(body.codexApprovalPolicy || "").trim();
  const qualityGate = body.qualityGate !== false;
  const analysisOnly = Boolean(body.analysisOnly);
  const skipPlanning = Boolean(body.skipPlanning);
  const skipCodex = Boolean(body.skipCodex);
  const legacyEffort = String(body.effort || "").trim();
  const claudeEffort = String(body.claudeEffort || (CLAUDE_EFFORTS.has(legacyEffort) ? legacyEffort : "")).trim();
  const codexEffort = String(body.codexEffort || (CODEX_EFFORTS.has(legacyEffort) ? legacyEffort : "")).trim();
  const compactStrategy = String(body.compactStrategy || "auto").trim();

  validateWorkflow(workflow);
  validateAgent("lead", lead);
  validateAgent("reviewer", reviewer);
  validateClaudePermissionMode(claudePermissionMode);
  validateClaudeEffort(claudeEffort);
  validateCodexEffort(codexEffort);
  validateCodexSandbox(codexSandbox);
  validateCodexApprovalPolicy(codexApprovalPolicy);
  validateCompactStrategy(compactStrategy);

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
  if (claudePermissionMode) {
    args.push("--claude-permission-mode", claudePermissionMode);
  }
  if (claudeBypassPermissions) {
    args.push("--claude-bypass-permissions");
  }
  if (codexModel) {
    args.push("--codex-model", codexModel);
  }
  if (codexProvider) {
    args.push("--codex-provider", codexProvider);
  }
  if (codexSandbox) {
    args.push("--codex-sandbox", codexSandbox);
  }
  if (codexApprovalPolicy) {
    args.push("--codex-approval-policy", codexApprovalPolicy);
  }
  if (claudeEffort) {
    args.push("--claude-effort", claudeEffort);
  }
  if (codexEffort) {
    args.push("--codex-effort", codexEffort);
  }
  if (compactStrategy) {
    args.push("--compact-strategy", compactStrategy);
  }
  if (body.dryRun) {
    args.push("--dry-run");
  }
  if (!qualityGate) {
    args.push("--no-quality-gate");
  }
  if (analysisOnly) {
    args.push("--analysis-only");
  }
  if (skipPlanning) {
    args.push("--skip-planning");
  }
  if (body.skipReview) {
    args.push("--skip-review");
  }
  if (skipCodex) {
    args.push("--skip-codex");
  }
  if (body.agentFallback !== false) {
    args.push("--agent-fallback");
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
    claudePermissionMode,
    claudeBypassPermissions,
    codexModel,
    codexProvider,
    codexSandbox,
    codexApprovalPolicy,
    claudeEffort,
    codexEffort,
    compactStrategy,
    task,
    qualityGate,
    analysisOnly,
    skipPlanning,
    skipCodex,
    agentFallback: body.agentFallback !== false,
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
  const safeOffset = Math.max(0, Number.isFinite(offset) ? offset : 0);
  const safeLimit = Math.min(50, Math.max(1, Number.isFinite(limit) ? limit : DEFAULT_RUN_PAGE_SIZE));
  const rootVersion = getRunsRootVersion(root);
  const pageKey = `${root}:${safeOffset}:${safeLimit}`;
  const cached = READ_CACHE.runPages.get(pageKey, rootVersion);
  if (cached) return cloneJson(cached);

  if (!existsSync(root)) {
    const empty = { runs: [], total: 0, offset: safeOffset, limit: safeLimit, nextOffset: 0, hasMore: false };
    READ_CACHE.runPages.set(pageKey, empty, { version: rootVersion });
    return cloneJson(empty);
  }

  const allRuns = readdirSync(root)
    .map((name) => {
      const runDir = join(root, name);
      const runStats = statSync(runDir);
      if (!runStats.isDirectory()) return null;
      return readRunMetaCached(runDir, name, runStats);
    })
    .filter(Boolean)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));

  const runs = allRuns.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + runs.length;

  const result = {
    runs,
    total: allRuns.length,
    offset: safeOffset,
    limit: safeLimit,
    nextOffset,
    hasMore: nextOffset < allRuns.length
  };
  READ_CACHE.runPages.set(pageKey, result, { version: rootVersion });
  return cloneJson(result);
}

function readRunMetaCached(runDir, name, runStats) {
  const filesWithMeta = readdirSync(runDir)
    .map((file) => {
      const filePath = join(runDir, file);
      const stats = statSync(filePath);
      if (!stats.isFile()) return null;
      return {
        name: file,
        size: stats.size,
        mtimeMs: stats.mtimeMs
      };
    })
    .filter(Boolean);
  const version = [
    runStats.mtimeMs,
    ...filesWithMeta.map((file) => `${file.name}:${file.size}:${file.mtimeMs}`)
  ].join("|");
  const cached = READ_CACHE.runMeta.get(runDir, version);
  if (cached) return cloneJson(cached);

  const manifestPath = join(runDir, "manifest.json");
  let manifest = {};
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      manifest = {};
    }
  }
  const statusPath = join(runDir, "status.json");
  let runStatus = {};
  if (existsSync(statusPath)) {
    try {
      runStatus = JSON.parse(readFileSync(statusPath, "utf8"));
    } catch {
      runStatus = {};
    }
  }

  const modifiedAtMs = Math.max(runStats.mtimeMs, ...filesWithMeta.map((file) => file.mtimeMs));
  const value = {
    name,
    path: runDir,
    modifiedAt: new Date(modifiedAtMs).toISOString(),
    workflow: manifest.workflow || inferWorkflowFromRunName(name),
    workflowLabel: manifest.workflowLabel || (WORKFLOWS[manifest.workflow]?.label ?? ""),
    task: manifest.task || "",
    lead: manifest.lead || "",
    reviewer: manifest.reviewer || "",
    claudeModel: manifest.claudeModel || "",
    claudePermissionMode: manifest.claudePermissionMode || "",
    claudeBypassPermissions: Boolean(manifest.claudeBypassPermissions),
    codexModel: manifest.codexModel || "",
    codexProvider: manifest.codexProvider || "",
    codexSandbox: manifest.codexSandbox || "",
    codexApprovalPolicy: manifest.codexApprovalPolicy || "",
    effort: manifest.effort || "",
    claudeEffort: manifest.claudeEffort || manifest.effort || "",
    codexEffort: manifest.codexEffort || manifest.effort || "",
    compactStrategy: manifest.compactStrategy || "auto",
    dryRun: Boolean(manifest.dryRun),
    qualityGate: manifest.qualityGate !== false,
    analysisOnly: Boolean(manifest.analysisOnly),
    skipPlanning: Boolean(manifest.skipPlanning),
    skipCodex: Boolean(manifest.skipCodex),
    state: runStatus.state || "",
    files: filesWithMeta.map((file) => ({ name: file.name, size: file.size }))
  };
  READ_CACHE.runMeta.set(runDir, value, { version });
  return cloneJson(value);
}

function clearRunHistory(workspace) {
  const root = getRunsRoot(workspace);
  assertRunsRootIsSafe(workspace, root);
  const removed = existsSync(root) ? readdirSync(root).length : 0;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  clearRunReadCaches(root);
  return { ok: true, removed };
}

function getRunsRoot(workspace) {
  return resolve(workspace, ".multi-agent", "runs");
}

function getRunsRootVersion(root) {
  if (!existsSync(root)) return "missing";
  const rootStats = statSync(root);
  const entries = readdirSync(root)
    .map((name) => {
      const path = join(root, name);
      try {
        const stats = statSync(path);
        return stats.isDirectory() ? `${name}:${stats.mtimeMs}:${stats.size}` : "";
      } catch {
        return "";
      }
    })
    .filter(Boolean)
    .sort()
    .join("|");
  return `${rootStats.mtimeMs}:${entries}`;
}

function clearRunReadCaches(root) {
  const safeRoot = resolve(root);
  return READ_CACHE.runPages.deleteByPrefix(safeRoot)
    + READ_CACHE.runMeta.deleteByPrefix(safeRoot)
    + READ_CACHE.artifacts.deleteByPrefix(safeRoot);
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
  const version = getFileVersion(file);
  const cached = READ_CACHE.artifacts.get(file, version);
  if (cached !== undefined) return cached;

  const content = readFileSync(file, "utf8");
  READ_CACHE.artifacts.set(file, content, { version });
  return content;
}

function inferWorkflowFromRunName(name) {
  return Object.keys(WORKFLOWS).find((workflow) => name.includes(`-${workflow}-`)) || "pair";
}

function getFileVersion(file) {
  if (!existsSync(file)) return "missing";
  const stats = statSync(file);
  return `${stats.mtimeMs}:${stats.size}`;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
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

function getReadCacheStats() {
  const caches = Object.fromEntries(
    Object.entries(READ_CACHE).map(([name, cache]) => [name, cache.snapshot()])
  );
  const totals = Object.values(caches).reduce((memo, item) => {
    memo.total += item.total;
    memo.capacity += item.capacity;
    memo.hits += item.hits;
    memo.misses += item.misses;
    memo.sets += item.sets;
    memo.deletes += item.deletes;
    memo.evictions += item.evictions;
    return memo;
  }, { total: 0, capacity: 0, hits: 0, misses: 0, sets: 0, deletes: 0, evictions: 0 });
  const totalLookups = totals.hits + totals.misses;
  totals.hitRate = totalLookups > 0 ? totals.hits / totalLookups : 0;
  return {
    cacheVersion: CACHE_VERSION,
    generatedAt: new Date().toISOString(),
    caches,
    totals
  };
}

function clearReadCache() {
  const removed = Object.fromEntries(
    Object.entries(READ_CACHE).map(([name, cache]) => [name, cache.clear()])
  );
  return {
    ok: true,
    cacheVersion: CACHE_VERSION,
    removed
  };
}

function sendJson(response, payload, status = 200, cacheControl = "no-store", request = null) {
  const body = JSON.stringify(payload, null, 2);
  sendBody(response, request, body, status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": cacheControl
  });
}

function sendHtml(response, body, request = null) {
  sendBody(response, request, body, 200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache"
  });
}

function sendText(response, body, status = 200, cacheControl = "private, max-age=300", request = null) {
  sendBody(response, request, body, status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": cacheControl
  });
}

function sendBody(response, request, body, status, headers) {
  const etag = responseEtag(body);
  const responseHeaders = {
    ...headers,
    "cache-version": CACHE_VERSION,
    etag
  };
  if (status === 200 && etagMatches(request?.headers?.["if-none-match"], etag)) {
    response.writeHead(304, responseHeaders);
    response.end();
    return;
  }
  response.writeHead(status, responseHeaders);
  response.end(body);
}

function responseEtag(body) {
  return `"${createHash("sha1").update(String(body)).digest("hex").slice(0, 16)}"`;
}

function etagMatches(header, etag) {
  if (!header) return false;
  const expected = normalizeEtag(etag);
  return String(header).split(",").some((item) => {
    return normalizeEtag(item.trim()) === expected;
  });
}

function normalizeEtag(value) {
  return String(value || "").trim().replace(/^W\//, "").replace(/^"|"$/g, "");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderUiHtml(workspace = process.cwd()) {
  const uiWorkspace = resolve(workspace || process.cwd());
  const uiProjectName = uiWorkspace.split(/[\\/]+/).filter(Boolean).pop() || uiWorkspace;
  const uiRunsRoot = resolve(uiWorkspace, ".multi-agent", "runs");
  const uiCacheVersion = `${CACHE_VERSION}:${uiWorkspace}`;
  const cached = READ_CACHE.uiHtml.get(uiWorkspace, uiCacheVersion);
  if (cached) return cached;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Claude + Codex 协作台</title>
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
      letter-spacing: 0;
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
      letter-spacing: 0;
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
    /* ── Recommendations ── */
    .recommendations {
      display: grid;
    }
    .recommendation {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 12px;
      align-items: center;
      padding: 12px 16px;
      border-top: 1px solid var(--border);
    }
    .recommendation:first-child { border-top: none; }
    .recommendation:hover { background: var(--surface-2); }
    .recommendation-title {
      color: var(--ink);
      font-weight: 700;
      font-size: 13px;
    }
    .recommendation-desc {
      margin-top: 3px;
      color: var(--muted);
      font-size: 12.5px;
      line-height: 1.45;
    }
    .recommendation button {
      padding: 6px 10px;
      white-space: nowrap;
    }
    /* ── Cache stats ── */
    .cache-stats {
      display: grid;
      gap: 0;
    }
    .cache-summary {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
    }
    .cache-pill {
      display: inline-flex;
      gap: 5px;
      align-items: baseline;
      padding: 3px 8px;
      border: 1px solid var(--border);
      border-radius: 999px;
      color: var(--muted);
      font-size: 11.5px;
      background: var(--bg);
    }
    .cache-pill strong {
      color: var(--ink-2);
      font-size: 12px;
    }
    .cache-row {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 12px;
      padding: 10px 16px;
      border-top: 1px solid var(--border);
      align-items: center;
    }
    .cache-row:first-child { border-top: none; }
    .cache-name {
      color: var(--ink-2);
      font-weight: 700;
      font-size: 12.5px;
    }
    .cache-detail {
      margin-top: 3px;
      color: var(--muted);
      font-size: 11.5px;
    }
    .cache-rate {
      color: var(--accent-2);
      font: 700 12px/1 ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
      white-space: nowrap;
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
      content: '$ 等待任务...';
      color: var(--muted);
      font-style: italic;
    }
    .live-steps {
      display: grid;
      gap: 8px;
      padding: 12px 16px;
      border-top: 1px solid var(--border);
      background: var(--surface);
    }
    .live-steps:empty::before {
      content: '等待子进程心跳...';
      color: var(--muted);
      font-size: 12px;
    }
    .step-row {
      display: grid;
      grid-template-columns: minmax(110px, 1fr) auto;
      gap: 8px;
      align-items: start;
      padding: 8px 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .step-title {
      color: var(--ink);
      font-size: 12.5px;
      font-weight: 700;
      word-break: break-word;
    }
    .step-meta {
      margin-top: 4px;
      color: var(--muted);
      font: 11px/1.45 ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
      word-break: break-word;
    }
    .step-state {
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 11px;
      color: var(--muted);
      background: var(--bg);
      white-space: nowrap;
    }
    .step-state.running { color: var(--warn); border-color: rgba(210,153,34,0.3); }
    .step-state.complete { color: var(--good); border-color: rgba(63,185,80,0.3); }
    .step-state.failed { color: var(--bad); border-color: rgba(248,81,73,0.3); }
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
      <h1>Claude + Codex 协作台</h1>
    </div>
    <div class="header-badge">
      <span class="dot"></span>
      <span id="workspace">本地</span>
    </div>
  </header>
  <main>
    <div class="col-left">
      <section>
        <div class="panel-head">
          <h2>任务</h2>
          <span class="workspace">${escapeHtml(uiProjectName)}</span>
        </div>
        <div class="form">
          <label>预设
            <select id="presetSelect">
              <option value="">手动配置</option>
            </select>
          </label>
          <div class="grid">
            <label>预设名称
              <input id="presetName" placeholder="例如：桌面应用多轮修复">
            </label>
            <div class="actions" style="align-items:end">
              <button class="secondary" id="savePreset" type="button">保存</button>
              <button class="danger" id="deletePreset" type="button">删除</button>
            </div>
          </div>
          <label>协作模式
            <select id="workflow"></select>
          </label>
          <div class="grid">
            <label>主实现
              <select id="lead">
                <option value="claude">claude</option>
                <option value="codex">codex</option>
              </select>
            </label>
            <label>复审
              <select id="reviewer">
                <option value="codex">codex</option>
                <option value="claude">claude</option>
              </select>
            </label>
          </div>
          <div class="grid">
            <label>轮数
              <input id="rounds" type="number" min="1" value="1">
            </label>
            <label>超时（分钟）
              <input id="timeoutMin" type="number" min="1" value="30">
            </label>
          </div>
          <div class="grid">
            <label>Claude 模型
              <input id="claudeModel" placeholder="默认">
            </label>
            <label>Codex 模型
              <input id="codexModel" placeholder="默认">
            </label>
          </div>
          <label>Codex Provider
            <input id="codexProvider" placeholder="默认或 model_provider 名称">
          </label>
          <div class="grid">
            <label>Claude 权限
              <select id="claudePermissionMode" title="Claude permission-mode">
                <option value="bypassPermissions">bypassPermissions（默认）</option>
                <option value="acceptEdits">acceptEdits</option>
                <option value="auto">auto</option>
                <option value="dontAsk">dontAsk</option>
                <option value="default">default</option>
                <option value="plan">plan</option>
              </select>
            </label>
            <label>Codex 沙盒
              <select id="codexSandbox" title="Codex sandbox">
                <option value="danger-full-access">danger-full-access</option>
                <option value="workspace-write">workspace-write</option>
                <option value="read-only">read-only</option>
                <option value="">按模式默认</option>
              </select>
            </label>
          </div>
          <label>Codex 审批
            <select id="codexApprovalPolicy" title="Codex ask-for-approval">
              <option value="never">never（默认）</option>
              <option value="on-request">on-request</option>
              <option value="untrusted">untrusted</option>
              <option value="on-failure">on-failure</option>
              <option value="">按编排器默认</option>
            </select>
          </label>
          <label>推理强度
            <div class="grid">
              <select id="claudeEffort" title="Claude 推理强度">
                <option value="">Claude 默认</option>
                <option value="low">Claude 低</option>
                <option value="medium">Claude 中</option>
                <option value="high">Claude 高</option>
                <option value="xhigh">Claude 极高</option>
                <option value="max">Claude 最高</option>
              </select>
              <select id="codexEffort" title="Codex 推理强度">
                <option value="">Codex 默认</option>
                <option value="minimal">Codex 最小</option>
                <option value="low">Codex 低</option>
                <option value="medium">Codex 中</option>
                <option value="high">Codex 高</option>
                <option value="xhigh">Codex 极高</option>
              </select>
            </div>
          </label>
          <label>压缩策略
            <select id="compactStrategy" title="上下文溢出时如何恢复">
              <option value="auto">自动：同 agent 压缩重试</option>
              <option value="artifact">产物摘要：基于已有 artifact 重试</option>
              <option value="agent-native">Agent 原生 compact 优先</option>
              <option value="split-stage">拆阶段：建议拆成更小任务</option>
              <option value="none">关闭：失败即停止</option>
            </select>
          </label>
          <label>任务描述
            <textarea id="task" placeholder="描述你要让 Claude + Codex 协作完成的本地项目任务…"></textarea>
          </label>
          <div class="checks">
            <label><input id="dryRun" type="checkbox" checked> 只生成提示词</label>
            <label><input id="analysisOnly" type="checkbox"> 只读阶段</label>
            <label><input id="skipPlanning" type="checkbox"> 跳过规划</label>
            <label><input id="skipReview" type="checkbox"> 跳过复审</label>
            <label><input id="skipCodex" type="checkbox"> 跳过 Codex</label>
            <label><input id="claudeBypassPermissions" type="checkbox"> Claude 跳过权限</label>
            <label><input id="qualityGate" type="checkbox" checked> 产物质量门禁</label>
            <label><input id="agentFallback" type="checkbox" checked> 网关失败时接力</label>
          </div>
          <div class="actions">
            <button class="primary" id="start">&#9654; 开始</button>
            <button class="secondary" id="refresh" type="button">&#8635; 刷新</button>
          </div>
        </div>
        <table class="mode-table">
          <thead><tr><th>模式</th><th>来源</th><th>适用方式</th></tr></thead>
          <tbody id="modes"></tbody>
        </table>
      </section>
      <section>
        <div class="panel-head">
          <h2>阶段预设</h2>
          <span class="workspace">${escapeHtml(uiProjectName)} 成熟化流程</span>
        </div>
        <div class="recommendations" id="recommendations"></div>
      </section>
    </div>
    <div class="col-right">
      <section>
        <div class="panel-head">
          <h2>运行任务</h2>
          <span class="status idle" id="jobStatus">空闲</span>
        </div>
        <div class="live-steps" id="liveSteps"></div>
        <pre class="log" id="log"></pre>
      </section>
      <section>
        <div class="panel-head">
          <h2>读取缓存</h2>
          <div class="panel-actions">
            <span class="workspace" id="cacheVersion">未加载</span>
            <button class="secondary" id="refreshCache" type="button">刷新</button>
          </div>
        </div>
        <div class="cache-stats" id="cacheStats"><div class="empty">正在读取缓存统计...</div></div>
      </section>
      <section>
        <div class="panel-head">
          <h2>运行历史</h2>
          <div class="panel-actions">
            <span class="workspace">${escapeHtml(uiRunsRoot)}</span>
            <button class="danger" id="clearRuns" type="button">清空</button>
          </div>
        </div>
        <div class="runs" id="runs"><div class="empty">暂无运行记录</div></div>
        <div class="artifact" id="artifact">
          <div class="artifact-header">
            <span id="artifactName">产物</span>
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
    var apiCache = new Map();
    var artifactCache = new Map();
    var cacheStatsTimer = null;
    var projectRoot = ${JSON.stringify(uiWorkspace)};
    var projectName = ${JSON.stringify(uiProjectName)};
    var runsRoot = ${JSON.stringify(uiRunsRoot)};
    var workflowText = {
      "pair": {
        label: "日常协作",
        source: "claude-consensus + 本地交接",
        summary: "适合小修小改：双方独立规划，单个主实现写入，另一方复审。"
      },
      "codex-bridge": {
        label: "Codex 桥接",
        source: "codex-plugin-cc",
        summary: "适合 Claude 主导时让 Codex 做外部专家、救援顾问和复审。"
      },
      "ensemble": {
        label: "多轮推进",
        source: "ensemble",
        summary: "适合桌面级智能体应用的修复、完善、优化、重构和升级，推荐 2 轮。"
      },
      "swarm": {
        label: "任务拆解",
        source: "claude-swarm + Ruflo",
        summary: "适合大任务先拆依赖、风险和阶段，再由一个主实现串行落地。"
      },
      "consensus": {
        label: "共识评审",
        source: "claude-consensus",
        summary: "适合架构评估、升级路线和方案评审；默认只读，不改文件。"
      },
      "auto-review": {
        label: "双重复审",
        source: "Every Code",
        summary: "适合发版前质量门：一个主实现完成后，Claude 与 Codex 并行检查 diff。"
      }
    };
    function stageTask(stageTitle, stageGoal, deliverables, extra) {
      var requiredFiles = [
        "package.json / README.md",
        "src/App.tsx",
        "src/panels/ChatExperience.tsx",
        "src/lib/**",
        "src-tauri/src/agent.rs",
        "src-tauri/src/agent/**",
        "src-tauri/src/llm/**",
        "src-tauri/src/mcp.rs",
        "src-tauri/src/skills.rs",
        "src-tauri/docs/hermes-agent-capability-audit.md",
        "src/lib/__tests__/**"
      ].map(function (item) {
        return "- " + projectRoot + "\\\\" + item;
      });
      return [
        "你们正在协作完善 " + projectRoot + "，这是一个 Tauri + React + Rust 的桌面 agent 应用。",
        "",
        "当前阶段：" + stageTitle,
        "",
        "阶段目标：",
        stageGoal,
        "",
        "阶段衔接要求：",
        "- 先读取 " + runsRoot + " 中最近相关阶段产物，吸收上一阶段结论。",
        "- 如果上一阶段产物缺失，先基于当前代码库自洽推进，并明确缺失信息。",
        "- 不要重复已经完成的分析；本阶段输出要能作为下一阶段输入。",
        "",
        "必须先读：",
        requiredFiles.join("\\n"),
        "",
        "工作要求：",
        "- 先只读分析，再提出计划；除非本阶段明确要求实现或修复。",
        "- 不做大范围重写。",
        "- 每次修改都必须有可运行验证。",
        "- 对话链路优先于边缘功能：用户消息 → agent 选择 → LLM/工具调用 → 流式事件 → UI 展示 → 持久化 → 错误恢复。",
        "- 输出必须包含：发现、风险、建议、待测清单、下一阶段输入。",
        "",
        "本阶段交付物：",
        deliverables,
        extra || ""
      ].filter(Boolean).join("\\n");
    }
    var recommendations = [
      {
        id: "phase-1-audit",
        title: "项目体检",
        desc: "全量理解 " + projectName + " 架构、对话链路、agent 能力、测试覆盖和高风险断点。",
        workflow: "consensus",
        rounds: 1,
        lead: "codex",
        reviewer: "claude",
        agentFallback: true,
        dryRun: false,
        analysisOnly: true,
        skipReview: false,
        task: stageTask(
          "阶段 1：全量理解项目",
          "全面理解 " + projectName + " 的架构，不要改代码。",
          "1. 项目架构图：前端、Tauri bridge、Rust agent runtime、LLM transport、MCP、skills、store、chat UI。\\n2. 对话链路时序图：用户输入到 assistant 消息落 UI 的全过程。\\n3. agent 能力地图：模型、工具、记忆、审批、队列、运行记录、MCP、技能、插件、浏览器/终端/文件能力。\\n4. 当前测试覆盖地图。\\n5. 最大 20 个高风险断点。",
          "验收：必须引用具体文件路径和函数/模块，不得提出泛泛建议。"
        )
      },
      {
        id: "phase-2-matrix",
        title: "主流能力矩阵",
        desc: "借鉴 Claude Code、Codex、Windsurf、LangGraph、AutoGen、CrewAI、OpenHands 的关键机制。",
        workflow: "consensus",
        rounds: 1,
        lead: "codex",
        reviewer: "claude",
        agentFallback: true,
        dryRun: false,
        analysisOnly: true,
        skipReview: false,
        task: stageTask(
          "阶段 2：主流 agent 能力借鉴",
          "基于官方文档和 " + projectName + " 现状，产出可吸收能力矩阵；不要照搬实现。",
          "每行包含：参考对象、核心机制、" + projectName + " 当前是否已有类似实现、应该借鉴的最小功能、不应现阶段实现的复杂功能、对话链路收益、测试方式。\\n优先级：P0 = 直接影响对话链路成功率；P1 = 影响成熟桌面体验；P2 = 长期增强。",
          "重点对象：Claude Code subagents/hooks/memory/MCP/permissions/sessions；Codex sandbox/approval/review/AGENTS.md；Windsurf memories/rules/skills/workflows/MCP；LangGraph durable execution/streaming/HITL/checkpoint；AutoGen/CrewAI 多 agent 编排；OpenHands runtime/sandbox/tools。"
        )
      },
      {
        id: "phase-3-test-design",
        title: "链路测试设计",
        desc: "设计真实可执行的 agent 对话链路测试方案，先不修 bug。",
        workflow: "pair",
        rounds: 1,
        lead: "codex",
        reviewer: "claude",
        agentFallback: true,
        dryRun: false,
        analysisOnly: true,
        skipReview: false,
        task: stageTask(
          "阶段 3：对话链路测试设计",
          "为 " + projectName + " 设计真实可执行的 agent 对话链路测试方案，先不要修 bug。",
          "测试必须覆盖：普通聊天、流式输出、thinking/tool 展示、agent 选择、mock 文件/记忆/MCP 工具、审批/拒绝/取消、provider/tool/stream 错误恢复、刷新后持久化、agent queue、MessageList/ToolMessage/ThinkingCards/ManagedProcessMessage UI 可见性。",
          "产物：测试用例清单；哪些用 Vitest；哪些用 Rust cargo test；哪些需要 Tauri/mock harness；最小可先通过的 MVP 测试集。"
        )
      },
      {
        id: "phase-4-test-harness",
        title: "测试闭环实现",
        desc: "实现最小测试闭环，让对话链路可被自动验证。",
        workflow: "ensemble",
        rounds: 2,
        lead: "codex",
        reviewer: "claude",
        agentFallback: true,
        dryRun: false,
        analysisOnly: false,
        skipReview: false,
        task: stageTask(
          "阶段 4：先建可测闭环",
          "实现最小测试闭环，目标不是功能大改，而是让对话链路可被自动验证。",
          "优先做：deterministic mock LLM/provider；mock tool event 输入；conversation/message merge 测试；agent run event 到 UI store 的测试；失败/取消/重试测试；保持现有 UI 行为不破坏。",
          "验证命令：npm test；npm run build；在 src-tauri 下 cargo fmt --all；在 src-tauri 下 cargo check；必要时只跑 focused cargo test。"
        )
      },
      {
        id: "phase-5-feature-sim",
        title: "功能组修复",
        desc: "每次只拿一组 agent 功能，先复现再最小修复并补回归。",
        workflow: "ensemble",
        rounds: 2,
        lead: "codex",
        reviewer: "claude",
        agentFallback: true,
        dryRun: false,
        analysisOnly: false,
        skipReview: false,
        task: stageTask(
          "阶段 5：真实模拟所有 agent 功能",
          "基于阶段 4 的测试 harness，真实模拟 " + projectName + " 的 agent 功能链路。本轮先选择最高风险的一组功能处理。",
          "能力组：A 记忆与 persona；B MCP 与 tool search；C 文件/终端/浏览器工具；D approval/abort/safety；E agent queue/run management；F provider transport/fallback；G UI streaming/tool cards/error display。",
          "要求：先写失败测试或复现脚本；再做最小修复；不允许为了过测试删除真实逻辑；修复后补充回归用例。"
        )
      },
      {
        id: "phase-6-hardening",
        title: "成熟化升级",
        desc: "从功能能跑升级到成熟桌面 agent 应用，输出 P0/P1/P2 路线图并执行 P0。",
        workflow: "swarm",
        rounds: 2,
        lead: "codex",
        reviewer: "claude",
        agentFallback: true,
        dryRun: false,
        analysisOnly: false,
        skipReview: false,
        task: stageTask(
          "阶段 6：成熟桌面 agent 应用优化",
          "把 " + projectName + " 从功能能跑升级到成熟桌面 agent 应用。",
          "按这些维度给升级计划并优先执行 P0：稳定性、安全性、可观测性、用户体验、记忆系统、扩展性、测试成熟度、打包发布。",
          "输出 P0/P1/P2 路线图，每个 P0 必须可测试。执行时先拆解，再用多轮推进落地。"
        )
      },
      {
        id: "phase-7-release-review",
        title: "最终复审",
        desc: "发版前双重复审，判断是否达到成熟桌面 agent MVP。",
        workflow: "auto-review",
        rounds: 1,
        lead: "codex",
        reviewer: "claude",
        agentFallback: true,
        dryRun: false,
        analysisOnly: true,
        skipReview: false,
        task: stageTask(
          "阶段 7：最终验收",
          "进行发版前双重复审，检查是否达到成熟桌面 agent MVP。",
          "重点检查：对话链路是否真的从输入到 UI 完成；agent 功能是否只是 mock 通过，还是真实 runtime 可达；测试是否覆盖成功、失败、取消、重试；是否有敏感路径/密钥/危险命令风险；是否有 UI 状态错乱、重复消息、流式残留；是否有 Windows 桌面/Tauri 特有问题。",
          "输出：阻断问题、非阻断问题、建议补测、是否达到成熟桌面 agent MVP。"
        )
      }
    ];
    var cacheLabels = {
      uiHtml: "界面模板",
      presets: "预设列表",
      runPages: "历史分页",
      runMeta: "运行元信息",
      artifacts: "运行产物"
    };

    function el(id) { return document.getElementById(id); }
    function esc(str) {
      return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }
    async function cachedJson(url, ttlMs, force) {
      var cached = apiCache.get(url);
      if (!force && cached && Date.now() - cached.time < ttlMs) return cached.data;
      var data = await fetch(url).then(function (r) { return r.json(); });
      apiCache.set(url, { time: Date.now(), data: data });
      if (url !== "/api/cache") scheduleCacheStatsRefresh();
      return data;
    }
    function clearApiCache(prefix) {
      apiCache.forEach(function (_, key) {
        if (key.indexOf(prefix) === 0) apiCache.delete(key);
      });
    }
    function pct(value) {
      return Math.round(Number(value || 0) * 100) + "%";
    }
    function cacheSizeText(item) {
      return (item.total || 0) + "/" + (item.capacity || 0) + " 项";
    }
    function scheduleCacheStatsRefresh() {
      if (cacheStatsTimer) clearTimeout(cacheStatsTimer);
      cacheStatsTimer = setTimeout(loadCacheStats, 180);
    }
    async function loadCacheStats() {
      cacheStatsTimer = null;
      try {
        var data = await fetch("/api/cache", { cache: "no-store" }).then(function (r) { return r.json(); });
        renderCacheStats(data);
      } catch {
        el("cacheStats").innerHTML = '<div class="empty">缓存统计暂时不可用</div>';
      }
    }
    function renderCacheStats(data) {
      var caches = data.caches || {};
      var totals = data.totals || {};
      el("cacheVersion").textContent = data.cacheVersion || "当前版本";
      var summary = '<div class="cache-summary">'
        + '<span class="cache-pill">总命中率 <strong>' + pct(totals.hitRate) + '</strong></span>'
        + '<span class="cache-pill">命中 <strong>' + (totals.hits || 0) + '</strong></span>'
        + '<span class="cache-pill">未命中 <strong>' + (totals.misses || 0) + '</strong></span>'
        + '<span class="cache-pill">容量 <strong>' + (totals.total || 0) + '/' + (totals.capacity || 0) + '</strong></span>'
        + '</div>';
      var rows = Object.keys(cacheLabels).map(function (name) {
        var item = caches[name] || {};
        return '<div class="cache-row">'
          + '<div><div class="cache-name">' + esc(cacheLabels[name]) + '</div>'
          + '<div class="cache-detail">' + cacheSizeText(item) + ' · 命中 ' + (item.hits || 0)
          + ' · 未命中 ' + (item.misses || 0) + ' · TTL ' + Math.round((item.ttlMs || 0) / 1000) + ' 秒</div></div>'
          + '<div class="cache-rate">' + pct(item.hitRate) + '</div>'
          + '</div>';
      }).join("");
      el("cacheStats").innerHTML = summary + rows;
    }
    function workflowLabel(mode) {
      return (workflowText[mode.id] && workflowText[mode.id].label) || mode.label || mode.id;
    }
    function workflowSummary(mode) {
      return (workflowText[mode.id] && workflowText[mode.id].summary) || mode.summary || "";
    }
    function workflowSource(mode) {
      return (workflowText[mode.id] && workflowText[mode.id].source) || mode.source || "";
    }
    function statusText(status) {
      return {
        idle: "空闲",
        starting: "启动中",
        running: "运行中",
        complete: "完成",
        failed: "失败",
        "dry-run": "演练",
        run: "运行"
      }[status] || status || "未知";
    }
    function statusClass(status) {
      if (status === "starting") return "running";
      return status || "idle";
    }

    async function loadModes() {
      modes = await cachedJson("/api/modes", 60 * 60 * 1000);
      el("workflow").innerHTML = modes.map(function (mode) {
        return '<option value="' + esc(mode.id) + '">' + esc(workflowLabel(mode)) + '</option>';
      }).join("");
      el("modes").innerHTML = modes.map(function (mode) {
        return '<tr><td><strong>' + esc(workflowLabel(mode)) + '</strong></td>'
          + '<td class="mode-source">' + esc(workflowSource(mode)) + '</td>'
          + '<td>' + esc(workflowSummary(mode)) + '</td></tr>';
      }).join("");
      updateRoundsDefault();
    }

    async function loadPresets() {
      var data = await cachedJson("/api/presets", 10 * 60 * 1000);
      presets = data.presets || [];
      el("presetSelect").innerHTML = '<option value="">手动配置</option>' + presets.map(function (preset) {
        return '<option value="' + esc(preset.id) + '">' + esc(preset.name) + '</option>';
      }).join("");
    }

    function renderRecommendations() {
      el("recommendations").innerHTML = recommendations.map(function (item) {
        return '<div class="recommendation">'
          + '<div><div class="recommendation-title">' + esc(item.title) + '</div>'
          + '<div class="recommendation-desc">' + esc(item.desc) + '</div></div>'
          + '<button class="secondary apply-recommendation" type="button" data-id="' + esc(item.id) + '">套用</button>'
          + '</div>';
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
        claudePermissionMode: el("claudePermissionMode").value,
        claudeBypassPermissions: el("claudeBypassPermissions").checked,
        codexModel: el("codexModel").value,
        codexProvider: el("codexProvider").value,
        codexSandbox: el("codexSandbox").value,
        codexApprovalPolicy: el("codexApprovalPolicy").value,
        claudeEffort: el("claudeEffort").value,
        codexEffort: el("codexEffort").value,
        compactStrategy: el("compactStrategy").value,
        task: el("task").value,
        dryRun: el("dryRun").checked,
        qualityGate: el("qualityGate").checked,
        analysisOnly: el("analysisOnly").checked,
        skipPlanning: el("skipPlanning").checked,
        skipReview: el("skipReview").checked,
        skipCodex: el("skipCodex").checked,
        agentFallback: el("agentFallback").checked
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
      el("claudePermissionMode").value = config.claudePermissionMode || "bypassPermissions";
      el("claudeBypassPermissions").checked = Boolean(config.claudeBypassPermissions);
      el("codexModel").value = config.codexModel || "";
      el("codexProvider").value = config.codexProvider || "";
      el("codexSandbox").value = config.codexSandbox || "danger-full-access";
      el("codexApprovalPolicy").value = config.codexApprovalPolicy || "never";
      el("claudeEffort").value = config.claudeEffort || "";
      el("codexEffort").value = config.codexEffort || "";
      el("compactStrategy").value = config.compactStrategy || "auto";
      el("task").value = config.task || "";
      el("dryRun").checked = Boolean(config.dryRun);
      el("qualityGate").checked = config.qualityGate !== false;
      el("analysisOnly").checked = Boolean(config.analysisOnly);
      el("skipPlanning").checked = Boolean(config.skipPlanning);
      el("skipReview").checked = Boolean(config.skipReview);
      el("skipCodex").checked = Boolean(config.skipCodex);
      el("agentFallback").checked = config.agentFallback !== false;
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
      clearApiCache("/api/presets");
      await loadPresets();
      el("presetSelect").value = data.preset.id;
    }

    async function deleteSelectedPreset() {
      var id = el("presetSelect").value;
      if (!id) return;
      if (!confirm("删除选中的预设？")) return;
      await fetch("/api/presets/" + encodeURIComponent(id), { method: "DELETE" }).then(function (r) { return r.json(); });
      clearApiCache("/api/presets");
      el("presetName").value = "";
      await loadPresets();
    }

    function applyRecommendation(id) {
      var item = recommendations.find(function (entry) { return entry.id === id; });
      if (!item) return;
      el("workflow").value = item.workflow;
      el("lead").value = item.lead;
      el("reviewer").value = item.reviewer;
      el("rounds").value = item.rounds;
      if (item.task) el("task").value = item.task;
      if (item.title) el("presetName").value = item.title;
      if ("dryRun" in item) el("dryRun").checked = Boolean(item.dryRun);
      el("qualityGate").checked = item.qualityGate !== false;
      if ("analysisOnly" in item) el("analysisOnly").checked = Boolean(item.analysisOnly);
      if ("skipReview" in item) el("skipReview").checked = Boolean(item.skipReview);
      el("skipCodex").checked = Boolean(item.skipCodex);
      el("agentFallback").checked = item.agentFallback !== false;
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
        var state = run.state || (run.dryRun ? 'dry-run' : 'complete');
        var badgeClass = run.dryRun ? 'dry-run' : statusClass(state);
        var statusLabel = run.dryRun ? statusText('dry-run') : statusText(state);
        var chips = [
          '<span class="meta-chip">' + esc(run.workflow || '-') + '</span>',
          '<span class="meta-chip">主实现: ' + esc(run.lead || '-') + '</span>',
          '<span class="meta-chip">复审: ' + esc(run.reviewer || '-') + '</span>',
          (run.claudeEffort || run.codexEffort) ? '<span class="meta-chip">强度: ' + esc(run.claudeEffort || '默认') + '/' + esc(run.codexEffort || '默认') + '</span>' : '',
          run.compactStrategy ? '<span class="meta-chip">压缩: ' + esc(run.compactStrategy) + '</span>' : '',
          run.claudePermissionMode ? '<span class="meta-chip">Claude 权限: ' + esc(run.claudePermissionMode) + '</span>' : '',
          run.claudeBypassPermissions ? '<span class="meta-chip">Claude bypass</span>' : '',
          run.codexSandbox ? '<span class="meta-chip">Codex 沙盒: ' + esc(run.codexSandbox) + '</span>' : '',
          run.codexApprovalPolicy ? '<span class="meta-chip">Codex 审批: ' + esc(run.codexApprovalPolicy) + '</span>' : '',
          (run.claudeModel || run.codexModel) ? '<span class="meta-chip">模型: ' + esc(run.claudeModel || '默认') + '/' + esc(run.codexModel || '默认') + '</span>' : '',
          run.codexProvider ? '<span class="meta-chip">Provider: ' + esc(run.codexProvider) + '</span>' : '',
          run.analysisOnly ? '<span class="meta-chip">只读阶段</span>' : '',
          run.skipPlanning ? '<span class="meta-chip">跳过规划</span>' : '',
          run.qualityGate === false ? '<span class="meta-chip">门禁: 关闭</span>' : '',
          run.skipCodex ? '<span class="meta-chip">Codex: 跳过</span>' : '',
          run.modifiedAt ? '<span class="meta-chip">' + esc(run.modifiedAt) + '</span>' : ''
        ].join('');
        return '<div class="run">'
          + '<div>'
          +   '<div class="run-title">' + esc(run.task || run.name) + '</div>'
          +   '<div class="meta">' + chips + '</div>'
          +   (files ? '<div class="files">' + files + '</div>' : '')
          + '</div>'
          + '<span class="status ' + badgeClass + '">' + statusLabel + '</span>'
          + '</div>';
    }

    function parseKeyValues(text) {
      var data = {};
      String(text || "").trim().split(/\s+/).forEach(function (part) {
        var index = part.indexOf("=");
        if (index <= 0) return;
        data[part.slice(0, index)] = part.slice(index + 1);
      });
      return data;
    }

    function stepStateText(state) {
      return {
        running: "执行中",
        complete: "完成",
        failed: "失败"
      }[state] || "等待";
    }

    function renderLiveSteps(log) {
      var steps = [];
      var byLabel = {};
      String(log || "").split(/\r?\n/).forEach(function (line) {
        var match = line.match(/^(start|running|exit)\s+(\S+)\s*(.*)$/);
        if (!match) return;
        var phase = match[1];
        var label = match[2];
        var data = parseKeyValues(match[3]);
        var step = byLabel[label];
        if (!step) {
          step = {
            label: label,
            state: "running",
            agent: data.agent || "",
            pid: data.pid || "",
            elapsed: "",
            stdout: "",
            stderr: "",
            lastOutput: "",
            artifact: ""
          };
          byLabel[label] = step;
          steps.push(step);
        }
        step.state = phase === "exit" ? (data.code === "0" ? "complete" : "failed") : "running";
        step.agent = data.agent || step.agent || "";
        step.pid = data.pid || step.pid || "";
        step.elapsed = data.elapsed || step.elapsed || "";
        step.stdout = data.stdout || step.stdout || "";
        step.stderr = data.stderr || step.stderr || "";
        step.lastOutput = data.lastOutput || step.lastOutput || "";
        step.artifact = data.artifact || step.artifact || "";
      });
      el("liveSteps").innerHTML = steps.map(function (step) {
        var meta = [
          step.agent ? "agent=" + step.agent : "",
          step.pid ? "pid=" + step.pid : "",
          step.elapsed ? "elapsed=" + step.elapsed : "",
          step.stdout ? "stdout=" + step.stdout : "",
          step.stderr ? "stderr=" + step.stderr : "",
          step.lastOutput ? "lastOutput=" + step.lastOutput : "",
          step.artifact ? "artifact=" + step.artifact : ""
        ].filter(Boolean).join(" · ");
        return '<div class="step-row">'
          + '<div><div class="step-title">' + esc(step.label) + '</div>'
          + '<div class="step-meta">' + esc(meta || "等待首次心跳") + '</div></div>'
          + '<span class="step-state ' + esc(step.state) + '">' + esc(stepStateText(step.state)) + '</span>'
          + '</div>';
      }).join("");
    }

    async function loadRuns(options) {
      var reset = !options || options.reset !== false;
      var force = Boolean(options && options.force);
      if (runsLoading) return;
      runsLoading = true;

      if (reset) {
        runOffset = 0;
        runsHasMore = true;
        el("runs").innerHTML = '<div class="runs-loading">正在读取运行记录...</div>';
      }
      if (!runsHasMore && !reset) {
        runsLoading = false;
        return;
      }

      var url = "/api/runs?offset=" + runOffset + "&limit=" + runPageSize;
      var data = await cachedJson(url, 5000, force);
      var runs = data.runs || [];
      runsHasMore = Boolean(data.hasMore);
      runOffset = data.nextOffset || runOffset + runs.length;

      if (reset && !runs.length) {
        el("runs").innerHTML = '<div class="empty">暂无运行记录，开始任务后会显示在这里</div>';
        runsLoading = false;
        return;
      }

      var html = runs.map(renderRun).join("");
      if (runsHasMore) {
        html += '<div class="runs-loading">继续滚动加载更多...</div>';
      } else if (runOffset > 0) {
        html += '<div class="runs-loading">已到历史末尾</div>';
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
      el("start").textContent = "运行中...";
      el("log").textContent = "";
      renderLiveSteps("");
      el("jobStatus").textContent = statusText("starting");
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
      el("jobStatus").textContent = statusText(status);
      el("jobStatus").className = "status " + statusClass(status);
      el("log").textContent = job.log || "";
      renderLiveSteps(job.log || "");
      el("log").scrollTop = el("log").scrollHeight;
      if (job.status === "running") {
        setTimeout(pollJob, 900);
      } else {
        el("start").disabled = false;
        el("start").innerHTML = "&#9654; 开始";
        clearApiCache("/api/runs");
        loadRuns({ reset: true, force: true });
      }
    }

    async function openArtifact(run, file) {
      var key = run + "/" + file;
      var text = artifactCache.get(key);
      if (!text) {
        text = await fetch("/api/runs/" + run + "/files/" + file).then(function (r) { return r.text(); });
        artifactCache.set(key, text);
        scheduleCacheStatsRefresh();
      }
      el("artifactText").textContent = text;
      el("artifactName").textContent = decodeURIComponent(file);
      el("artifact").style.display = "block";
    }

    function closeArtifact() {
      el("artifact").style.display = "none";
      el("artifactText").textContent = "";
    }

    async function clearRuns() {
      if (!confirm("清空 .multi-agent/runs 下的运行历史？")) return;
      await fetch("/api/runs", { method: "DELETE" }).then(function (r) { return r.json(); });
      clearApiCache("/api/runs");
      artifactCache.clear();
      closeArtifact();
      loadRuns({ reset: true, force: true });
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
      if (event.target.matches(".apply-recommendation")) {
        applyRecommendation(event.target.dataset.id);
      }
    });
    el("start").addEventListener("click", startJob);
    el("refresh").addEventListener("click", function () {
      clearApiCache("/api/runs");
      loadRuns({ reset: true, force: true });
    });
    el("refreshCache").addEventListener("click", loadCacheStats);
    el("clearRuns").addEventListener("click", clearRuns);
    el("runs").addEventListener("scroll", maybeLoadMoreRuns);
    el("presetSelect").addEventListener("change", applySelectedPreset);
    el("savePreset").addEventListener("click", saveCurrentPreset);
    el("deletePreset").addEventListener("click", deleteSelectedPreset);
    el("workflow").addEventListener("change", updateRoundsDefault);
    el("artifactClose").addEventListener("click", closeArtifact);
    el("workspace").textContent = window.location.host;

    renderRecommendations();
    loadModes();
    loadPresets();
    loadRuns();
    loadCacheStats();
  </script>
</body>
</html>`;
  READ_CACHE.uiHtml.set(uiWorkspace, html, { version: uiCacheVersion });
  return html;
}

function runProcess(command, args, {
  cwd,
  input = "",
  timeoutMs,
  allowFailure = false,
  completionFile = "",
  label = "",
  agent = "",
  runDir = "",
  heartbeatMs = DEFAULT_HEARTBEAT_MS
}) {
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
    const startedAt = Date.now();
    const progressLabel = label || "";
    let artifactSize = -1;
    let artifactMtimeMs = -1;
    let artifactChangedAt = 0;
    let stdoutChangedAt = 0;
    let stderrChangedAt = 0;

    if (progressLabel) {
      console.log(`start   ${progressLabel} agent=${agent || command} pid=${child.pid || "-"} timeout=${formatDuration(timeoutMs)}`);
      recordRunEvent(runDir, {
        phase: "start",
        label: progressLabel,
        agent: agent || command,
        pid: child.pid || "",
        timeout: formatDuration(timeoutMs),
        command: formatCommand(command, args),
        artifact: completionFile ? formatArtifactProgress(completionFile) : ""
      });
    }

    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (artifactTimer) clearInterval(artifactTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (progressLabel) {
        const exitEvent = {
          phase: "exit",
          label: progressLabel,
          agent: agent || command,
          pid: child.pid || "",
          code: result.code,
          elapsed: formatDuration(Date.now() - startedAt),
          stdout: formatBytes(stdout),
          stderr: formatBytes(stderr),
          lastOutputAge: formatLastOutputAge(stdoutChangedAt, stderrChangedAt),
          artifact: completionFile ? formatArtifactProgress(completionFile) : ""
        };
        console.log([
          `exit    ${progressLabel}`,
          `code=${result.code}`,
          `elapsed=${exitEvent.elapsed}`,
          `stdout=${exitEvent.stdout}`,
          `stderr=${exitEvent.stderr}`,
          `lastOutput=${exitEvent.lastOutputAge}`,
          completionFile ? `artifact=${exitEvent.artifact}` : ""
        ].filter(Boolean).join(" "));
        recordRunEvent(runDir, exitEvent);
      }
      resolveProcess(result);
    };

    const fail = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (artifactTimer) clearInterval(artifactTimer);
      if (progressTimer) clearInterval(progressTimer);
      reject(error);
    };

    const timer = setTimeout(() => {
      if (finished) return;
      child.kill("SIGTERM");
      const timeoutMessage = `Command timed out after ${Math.round(timeoutMs / 1000)}s: ${formatCommand(command, args)}`;
      if (allowFailure) {
        finish({
          code: 124,
          stdout,
          stderr: [stderr.trim(), timeoutMessage].filter(Boolean).join("\n")
        });
        return;
      }
      fail(new Error(timeoutMessage));
    }, timeoutMs);

    const artifactTimer = completionFile
      ? setInterval(() => {
        if (finished || !existsSync(completionFile)) return;
        let stats;
        try {
          stats = statSync(completionFile);
        } catch {
          return;
        }
        if (!stats.isFile() || stats.size <= 0) return;
        const changed = stats.size !== artifactSize || stats.mtimeMs !== artifactMtimeMs;
        if (changed) {
          artifactSize = stats.size;
          artifactMtimeMs = stats.mtimeMs;
          artifactChangedAt = Date.now();
          return;
        }
        if (artifactChangedAt > 0 && Date.now() - artifactChangedAt >= 5000) {
          child.kill("SIGTERM");
          finish({
            code: 0,
            stdout,
            stderr: [
              stderr.trim(),
              `Process completed after stable artifact was written: ${completionFile}`
            ].filter(Boolean).join("\n")
          });
        }
      }, 1000)
      : null;

    const progressTimer = progressLabel
      ? setInterval(() => {
        if (finished) return;
        const progressEvent = {
          phase: "running",
          label: progressLabel,
          agent: agent || command,
          pid: child.pid || "",
          elapsed: formatDuration(Date.now() - startedAt),
          stdout: formatBytes(stdout),
          stderr: formatBytes(stderr),
          lastOutputAge: formatLastOutputAge(stdoutChangedAt, stderrChangedAt),
          artifact: completionFile ? formatArtifactProgress(completionFile) : ""
        };
        console.log([
          `running ${progressLabel}`,
          `pid=${progressEvent.pid || "-"}`,
          `elapsed=${progressEvent.elapsed}`,
          `stdout=${progressEvent.stdout}`,
          `stderr=${progressEvent.stderr}`,
          `lastOutput=${progressEvent.lastOutputAge}`,
          completionFile ? `artifact=${progressEvent.artifact}` : ""
        ].filter(Boolean).join(" "));
        recordRunEvent(runDir, progressEvent);
      }, heartbeatMs)
      : null;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      stdoutChangedAt = Date.now();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      stderrChangedAt = Date.now();
    });

    child.on("error", (error) => {
      if (finished) return;
      if (allowFailure) {
        finish({ code: 127, stdout, stderr: stderr || error.message });
      } else {
        fail(error);
      }
    });

    child.on("close", (code) => {
      if (finished) return;
      if (!allowFailure && code !== 0) {
        fail(new Error(formatProcessFailure(command, args, { code, stdout, stderr })));
        return;
      }
      finish({ code, stdout, stderr });
    });

    if (input) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function formatDuration(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const totalSeconds = Math.round(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes <= 0) return `${seconds}s`;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function formatLastOutputAge(stdoutChangedAt, stderrChangedAt) {
  const last = Math.max(Number(stdoutChangedAt) || 0, Number(stderrChangedAt) || 0);
  if (!last) return "none";
  return `${formatDuration(Date.now() - last)}ago`;
}

function formatBytes(text) {
  const bytes = Buffer.byteLength(String(text || ""), "utf8");
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function formatArtifactProgress(file) {
  if (!file || !existsSync(file)) return "pending";
  try {
    const stats = statSync(file);
    if (!stats.isFile()) return "not-file";
    const ageMs = Date.now() - stats.mtimeMs;
    return `${stats.size}B,updated=${formatDuration(ageMs)}ago`;
  } catch {
    return "unreadable";
  }
}

function formatProcessFailure(command, args, result) {
  return [
    `Command failed with exit code ${result.code}: ${formatCommand(command, args)}`,
    result.stderr?.trim() ? `stderr:\n${result.stderr.trim()}` : "",
    result.stdout?.trim() ? `stdout:\n${result.stdout.trim()}` : ""
  ].filter(Boolean).join("\n\n");
}

function resolveSpawnSpec(command, args) {
  if (process.platform !== "win32") {
    return { command, args, shell: false };
  }

  if (command === "codex") {
    const codexExecutable = resolveWindowsCodexExecutable();
    if (codexExecutable) {
      return { command: codexExecutable, args, shell: false };
    }
    const commandLine = [command, ...args].map(quoteForCmd).join(" ");
    return { command: commandLine, args: [], shell: true };
  }

  if (command === "claude") {
    const commandLine = [command, ...args].map(quoteForCmd).join(" ");
    return { command: commandLine, args: [], shell: true };
  }

  return { command, args, shell: false };
}

function resolveWindowsCodexExecutable() {
  const override = resolveWindowsExecutableOverride("CC_TEAM_CODEX_BIN")
    || resolveWindowsExecutableOverride("CODEX_BIN")
    || resolveWindowsExecutableOverride("CODEX_PATH");
  if (override) return override;

  const localAppData = process.env.LOCALAPPDATA || "";
  const root = localAppData ? join(localAppData, "OpenAI", "Codex", "bin") : "";
  if (!root || !existsSync(root)) return "";

  const candidates = readdirSync(root)
    .map((name) => join(root, name, "codex.exe"))
    .filter((file) => {
      try {
        return existsSync(file) && statSync(file).isFile();
      } catch {
        return false;
      }
    })
    .map((file) => ({ file, mtimeMs: statSync(file).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.file || "";
}

function resolveWindowsExecutableOverride(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) return "";
  const candidate = resolve(value);
  if (!existsSync(candidate)) return "";
  const stats = statSync(candidate);
  if (stats.isFile()) return candidate;
  if (stats.isDirectory()) {
    const nested = join(candidate, "codex.exe");
    if (existsSync(nested) && statSync(nested).isFile()) return nested;
  }
  return "";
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

function validateClaudePermissionMode(mode) {
  if (!CLAUDE_PERMISSION_MODES.has(mode)) {
    throw new Error("claude permission mode must be one of: acceptEdits, auto, bypassPermissions, default, dontAsk, plan");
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

function validateCodexSandbox(sandbox) {
  if (!CODEX_SANDBOXES.has(sandbox)) {
    throw new Error("codex sandbox must be one of: read-only, workspace-write, danger-full-access");
  }
}

function validateCodexApprovalPolicy(policy) {
  if (!CODEX_APPROVAL_POLICIES.has(policy)) {
    throw new Error("codex approval policy must be one of: untrusted, on-failure, on-request, never");
  }
}

function validateCompactStrategy(strategy) {
  if (!COMPACT_STRATEGIES.has(strategy)) {
    throw new Error("compact strategy must be one of: auto, none, artifact, agent-native, split-stage");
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
  cc-team probe [--workspace <path>] [--claude-model <model>] [--codex-model <model>] [--codex-provider <name>]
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
  --codex-provider <name>  Codex model_provider override, or CC_TEAM_CODEX_PROVIDER
  --claude-permission-mode <mode>
                            Claude permission mode, defaults to bypassPermissions
  --claude-bypass-permissions
                            Add Claude --dangerously-skip-permissions
  --codex-sandbox <mode>    Codex sandbox: read-only, workspace-write, danger-full-access; default danger-full-access
  --codex-approval-policy <policy>
                            Codex approval: untrusted, on-failure, on-request, never; default never
  --claude-effort <level>  Claude effort: low, medium, high, xhigh, max
  --codex-effort <level>   Codex effort: minimal, low, medium, high, xhigh
  --effort <level>         Compatibility alias applied to both agents when valid
  --compact-strategy <s>   auto, none, artifact, agent-native, split-stage
  --from <run-dir>         Reuse an existing run directory
  --task-file <file>       Read the task from a file
  --dry-run                Write prompts and command files without invoking agents
  --analysis-only          Run the selected workflow as a read-only stage artifact
  --no-quality-gate        Disable artifact quality checks and Claude stdout retry
  --skip-planning          Skip initial dual planning and use task text as the brief
  --skip-review            Skip review after implementation
  --skip-codex             Skip Codex branches and write trace artifacts
  --timeout-min <n>        Per-agent timeout in minutes, defaults to 30
  --host <host>            UI host, defaults to 127.0.0.1
  --port <n>               UI port, defaults to 4768
`);
}
