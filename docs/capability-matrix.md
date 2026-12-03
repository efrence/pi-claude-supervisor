# Capability matrix

| Capability                                              | Implementation                                      | Live evidence                                                              |
| ------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------- |
| spawn/queue/status/result                               | implemented                                         | simulator tests pass                                                       |
| ACP initialize + session/new `_meta.claudeCode.options` | implemented                                         | initialize probe observed config options; prompt requires valid auth       |
| permission arbitration                                  | implemented                                         | simulator pass; live probe required                                        |
| elicitation arbitration                                 | implemented                                         | type/simulator support; live behavior unknown                              |
| steering with `session/prompt`                          | implemented                                         | simulator pass; live interrupt/queue semantics unknown                     |
| `session/cancel`                                        | implemented                                         | simulator pass; shell/process-group behavior probe required                |
| mode via control plane                                  | implemented (`set_mode` preferred, config fallback) | adapter advertises `mode`; transport probe required                        |
| model via config options                                | implemented as opaque pass-through                  | CLIProxy/model pass-through probe required                                 |
| restart reconciliation                                  | implemented                                         | journal tests pass                                                         |
| cross-process resume                                    | interface present                                   | unverified                                                                 |
| nested subagents                                        | permission/activity marked and collapsed            | runtime behavior unverified; can disallow with `disallowedTools:["Agent"]` |
| usage/cost reporting                                    | journal/capability inference implemented            | accuracy unverified                                                        |
| Langfuse export                                         | implemented, opt-in                                 | requires user endpoint validation                                          |

The adapter is exact-pinned to `@agentclientprotocol/claude-agent-acp` `0.113.0` and ACP protocol `v1`. An unauthenticated smoke probe in this workspace already reached the adapter and observed protocol `1`, `loadSession`, config options `[model,effort,fast,ultracode,mode]`, and modes `[default,acceptEdits,plan,auto]`; it did not validate model behavior.
