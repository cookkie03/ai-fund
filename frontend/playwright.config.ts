import { defineConfig } from "@playwright/test"

/** The browser tests of `e2e/`: real cockpit, API, Runtime and database, fake outside world (docs/frontend.md). */
export default defineConfig({
  testDir: "e2e",
  // One host and one database for the whole suite: the tests are the steps of one visit, in order.
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    // GitHub's machines already have Chrome: downloading Playwright's own browser took minutes there.
    channel: process.env.CI ? "chrome" : undefined,
    viewport: { width: 1400, height: 900 },
    screenshot: "only-on-failure",
  },
})
