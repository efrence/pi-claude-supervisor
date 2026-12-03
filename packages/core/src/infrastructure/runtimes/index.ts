import { RuntimeRegistry } from "../../domain/runtime/types.js";
import { ClaudeCodeRuntime } from "./claude-code-runtime.js";

export * from "./claude-code-runtime.js";

export function createDefaultRuntimeRegistry(): RuntimeRegistry {
  return new RuntimeRegistry([new ClaudeCodeRuntime()]);
}
