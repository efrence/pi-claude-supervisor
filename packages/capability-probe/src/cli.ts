#!/usr/bin/env node
import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProbeCollector, runLiveScenario } from "./application/scenarios.js";
import { createLiveRuntime } from "./infrastructure/acp-transport.js";
import { SCENARIOS, type ProbeOptions, type ProbeReport } from "./domain/types.js";
import { summarize, writeReport } from "./infrastructure/report-writer.js";

function usage(): string {
  return `Usage: pi-claude-probe [--live|--simulate] [--scenario <name>] [--out-dir <dir>] [--store-dir <dir>] [--cwd <dir>] [--command <cmd>] [--json]\n\nScenarios: ${SCENARIOS.join(", ")}\n\nLive mode requires Anthropic/Claude credentials in the environment or .pi-supervisor/env. No secret values are printed.`;
}

export function parseArgs(argv: string[], cwd = process.cwd()): ProbeOptions {
  const options: ProbeOptions = {
    mode: "simulate",
    scenario: "all",
    outDir: path.join(cwd, ".pi-supervisor", "probe"),
    storeDir: path.join(cwd, ".pi-supervisor"),
    cwd,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--live") options.mode = "live";
    else if (arg === "--simulate") options.mode = "simulate";
    else if (arg === "--scenario") options.scenario = next() ?? options.scenario;
    else if (arg === "--out-dir") options.outDir = path.resolve(cwd, next() ?? options.outDir);
    else if (arg === "--store-dir")
      options.storeDir = path.resolve(cwd, next() ?? options.storeDir);
    else if (arg === "--cwd") options.cwd = path.resolve(cwd, next() ?? options.cwd);
    else if (arg === "--command") options.command = next();
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") throw new Error(usage());
    else throw new Error(`unknown argument: ${arg}\n${usage()}`);
  }
  if (!SCENARIOS.includes(options.scenario as never))
    throw new Error(`unknown scenario: ${options.scenario}`);
  return options;
}

function simulatedReport(options: ProbeOptions): ProbeReport {
  const startedAt = new Date().toISOString();
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    mode: "simulate",
    scenario: options.scenario,
    initialize: {
      protocolVersion: 1,
      agentInfo: { name: "simulated-claude-agent-acp" },
      capabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } },
    },
    session: {
      sessionId: "sim-claude-session-1",
      modes: { availableModes: [{ id: "default" }, { id: "acceptEdits" }, { id: "plan" }] },
      configOptions: [{ id: "mode" }, { id: "model" }],
    },
    checks: [
      { name: "initialize-capabilities", status: "pass", detail: "simulated contract" },
      { name: "session-new-meta", status: "pass", detail: "simulated _meta accepted" },
      { name: "simple-prompt", status: "pass", detail: "simulated end_turn" },
      { name: "permission-request-shape", status: "pass", detail: "simulated permission request" },
      {
        name: "steering-session-prompt",
        status: "pass",
        detail: "simulated additional prompt accepted",
      },
      { name: "cancel-during-bash", status: "pass", detail: "simulated cancellation" },
    ],
    errors: [],
  };
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let options: ProbeOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  mkdirSync(options.outDir, { recursive: true });
  mkdirSync(options.storeDir, { recursive: true });

  if (options.mode === "simulate") {
    const report = simulatedReport(options);
    const file = writeReport(report, options.outDir);
    console.log(
      options.json ? JSON.stringify(report, null, 2) : `${summarize(report)}\nreport: ${file}`,
    );
    return 0;
  }

  const probeCwd = mkdtempSync(path.join(os.tmpdir(), "pi-claude-probe-"));
  const startedAt = new Date().toISOString();
  const report: ProbeReport = {
    startedAt,
    finishedAt: startedAt,
    mode: "live",
    scenario: options.scenario,
    adapterCommand: options.command ?? "claude-agent-acp",
    checks: [],
    errors: [],
  };
  let runtime: Awaited<ReturnType<typeof createLiveRuntime>> | undefined;
  try {
    const collector = createProbeCollector();
    runtime = await createLiveRuntime({ ...options, cwd: probeCwd }, collector.hooks);
    report.initialize = {
      protocolVersion: runtime.initialize.protocolVersion,
      agentInfo: runtime.initialize.agentInfo,
      capabilities: runtime.initialize.agentCapabilities,
      authMethods: runtime.initialize.authMethods,
    };
    await runLiveScenario(runtime, report, options.scenario, probeCwd, collector);
  } catch (error) {
    report.errors.push({
      check: "runtime",
      message: error instanceof Error ? error.message : String(error),
    });
    report.checks.push({
      name: "runtime-start",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await runtime?.close().catch(() => undefined);
    report.finishedAt = new Date().toISOString();
  }
  const file = writeReport(report, options.outDir);
  console.log(
    options.json ? JSON.stringify(report, null, 2) : `${summarize(report)}\nreport: ${file}`,
  );
  return report.checks.some((check) => check.status === "fail") ? 1 : 0;
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry && fileURLToPath(import.meta.url) === entry) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
