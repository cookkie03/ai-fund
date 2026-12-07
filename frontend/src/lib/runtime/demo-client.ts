import { RuntimeClient, RuntimeError } from "./client";
import { demoCommand, demoRead } from "./demo-data";

/**
 * Answers the Runtime's `/v1` surface from the in-memory demo dataset. It never opens a socket:
 * no fetch, no EventSource, no broker. Selected only when VITE_DEMO is set.
 */
export class DemoRuntimeClient extends RuntimeClient {
  /** Called after a demo command so pages refresh from the in-memory dataset (there is no SSE). */
  constructor(private readonly afterCommand?: () => void) {
    super("");
  }

  protected override async request<T>(path: string, init?: RequestInit): Promise<T> {
    const url = new URL(path, "https://demo.invalid");

    if (url.pathname === "/v1/health") return demoRead("health", {}) as T;

    const read = /^\/v1\/read\/([a-z_]+)$/.exec(url.pathname);
    if (read) {
      const params: Record<string, unknown> = {};
      url.searchParams.forEach((value, key) => {
        params[key] = value;
      });
      return demoRead(read[1], params) as T;
    }

    const command = /^\/v1\/commands\/([a-z_]+)$/.exec(url.pathname);
    if (command) {
      let payload: Record<string, unknown> = {};
      if (typeof init?.body === "string") {
        try {
          payload = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          payload = {};
        }
      }
      const result = demoCommand(command[1], payload) as T;
      this.afterCommand?.();
      return result;
    }

    throw new RuntimeError(`The demo does not answer ${url.pathname}`, 404);
  }

  override eventsUrl(): string {
    return "#demo";
  }
}
