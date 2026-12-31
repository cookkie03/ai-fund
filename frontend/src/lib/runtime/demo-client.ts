/** The program of the public demo: invented data in memory, no network. */
import {
  RuntimeClient, RuntimeError, type CommandAnswer, type CommandInput, type CommandName, type ReadAnswer, type ReadName,
  type ReadQuery,
} from "./client"
import { demoCommands, demoReads, NotFound } from "./demo/index.ts"

/** Answers like the real client, from the demo data. */
export class DemoRuntimeClient extends RuntimeClient {
  constructor() {
    super("")
  }

  /** The invented answer of a read. */
  override async read<N extends ReadName>(name: N, query?: ReadQuery<N>): Promise<ReadAnswer<N>> {
    // The compiler cannot tie the looked-up function to `N`; `DemoReads` has already checked each one.
    const answer = demoReads[name] as ((query: ReadQuery<N>) => ReadAnswer<N>) | undefined
    if (!answer) throw new Error(`The demo has no data for the read "${name}"`)
    try {
      return answer(query ?? ({} as ReadQuery<N>))
    } catch (error) {
      if (error instanceof NotFound) throw new RuntimeError(error.message, 404)
      throw error
    }
  }

  /** Changes the demo data; the pages read it again as after a real command. */
  override async command<N extends CommandName>(name: N, input: CommandInput<N>): Promise<CommandAnswer<N>> {
    const run = (demoCommands as Record<string, unknown>)[name] as
      | ((input: CommandInput<N>) => CommandAnswer<N>)
      | undefined
    // A demo never claims to have done something it does not simulate.
    if (!run) return { ok: false, data: {}, reasons: ["The demo does not carry out this command"] } as CommandAnswer<N>
    return run(input)
  }
}
