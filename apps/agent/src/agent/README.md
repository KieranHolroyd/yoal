# Node agent process layout

`src/main.ts` is the `yoal-agent` entry point: subcommand dispatch and `main()`. The long-running
agent is `AgentRuntime` in `agent-runtime.ts`. Its fields are the state every part of the agent
shares, and its constructor wires up the runners. The methods live in one file per concern
(`lifecycle.ts`, `desired-state.ts`, `converge.ts`, `heartbeat.ts`, `edge.ts`, `workloads.ts`,
`data-path.ts`, `databases.ts`, `storage-loops.ts`, `node-ops.ts`, `telemetry-loops.ts`,
`metrics.ts`). Each is a plain object of methods typed `this: AgentRuntime`, copied onto the
prototype at the bottom of `agent-runtime.ts`. To add a method, put it in the right object; the type
comes with it through declaration merging. These files import `AgentRuntime` with `import type`
only, so there are no runtime import cycles.
