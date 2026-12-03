import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProbeReport } from "../domain/types.js";

export function redact(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted-anthropic-key]")
      .replace(/sk-[A-Za-z0-9_-]{20,}/g, "[redacted-api-key]");
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = /secret|token|password|authorization|api.?key/i.test(key)
        ? "[redacted]"
        : redact(entry);
    }
    return out;
  }
  return value;
}

export function writeReport(report: ProbeReport, outDir: string): string {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(outDir, 0o700);
  } catch {}
  const file = path.join(
    outDir,
    `probe-${report.mode}-${report.startedAt.replaceAll(":", "-")}.json`,
  );
  writeFileSync(file, `${JSON.stringify(redact(report), null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
  return file;
}

export function summarize(report: ProbeReport): string {
  const counts = { pass: 0, fail: 0, skip: 0, unknown: 0 };
  for (const check of report.checks) counts[check.status] += 1;
  const lines = [
    `probe ${report.mode}/${report.scenario}: ${counts.pass} pass, ${counts.fail} fail, ${counts.skip} skip, ${counts.unknown} unknown`,
    ...report.checks.map(
      (check) =>
        `  ${check.status.padEnd(7)} ${check.name}${check.detail ? ` — ${check.detail}` : ""}`,
    ),
  ];
  if (report.errors.length)
    lines.push(
      `errors: ${report.errors.map((error) => `${error.check}: ${error.message}`).join("; ")}`,
    );
  return lines.join("\n");
}
