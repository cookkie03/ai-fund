/** The programs that can run an agent. A new one needs its own file and one line in the table. */

import { createPiHarness } from "./harness.ts";
import { HarnessError } from "./types.ts";
import type { AgentHarness, RuntimeOptions } from "./types.ts";

/** Runtime name, as stored in the settings of an agent, to the function that creates it. */
export const RUNTIMES: Record<string, (options: RuntimeOptions) => AgentHarness> = { pi: createPiHarness };

/** One harness that sends each run to the runtime named in `agent.runtime`. */
export function createAgentRuntimes(options: RuntimeOptions): AgentHarness {
  const harnesses = new Map(Object.entries(RUNTIMES).map(([name, create]) => [name, create(options)]));
  return {
    /** Runs the agent on the harness its `runtime` names; throws HarnessError when that name is unknown. */
    async run(agent, messages, tools, runOptions) {
      const harness = harnesses.get(agent.runtime);
      if (!harness) {
        const known = [...harnesses.keys()].join(", ");
        throw new HarnessError(`Unknown runtime '${agent.runtime}' for ${agent.name}: the available ones are ${known}`);
      }
      return harness.run(agent, messages, tools, runOptions);
    },
    close: () => {
      for (const harness of harnesses.values()) harness.close();
    },
  };
}
