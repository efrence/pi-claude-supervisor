import { describe, expect, it } from "vite-plus/test";
import { parseArgs } from "./cli.js";

describe("parseArgs", () => {
  it("defaults to a safe simulated run", () => {
    const options = parseArgs([], "/tmp/project");
    expect(options.mode).toBe("simulate");
    expect(options.scenario).toBe("all");
    expect(options.outDir).toBe("/tmp/project/.pi-supervisor/probe");
  });

  it("parses live scenario arguments", () => {
    const options = parseArgs(
      ["--live", "--scenario", "permissions", "--cwd", "x"],
      "/tmp/project",
    );
    expect(options.mode).toBe("live");
    expect(options.scenario).toBe("permissions");
    expect(options.cwd).toBe("/tmp/project/x");
  });
});
