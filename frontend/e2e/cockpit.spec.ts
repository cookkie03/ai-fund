import { expect, test, type Page } from "@playwright/test"
import { Host } from "./host"

const PASSWORD = "synthetic-password"
const API = "/acct/acc_1/v1"

test.describe.configure({ mode: "serial" })

const host = new Host()
let page: Page

test.beforeAll(async ({ browser }) => {
  test.setTimeout(90_000)
  await host.start()
  page = await browser.newPage({ baseURL: host.url })
})

test.afterAll(async () => {
  await page?.close()
  await host.remove()
})

test("without signing in nothing is readable and no command runs", async ({ playwright }) => {
  const visitor = await playwright.request.newContext({ baseURL: host.url })
  expect((await visitor.get(`${API}/read/portfolio`)).status()).toBe(401)
  expect((await visitor.get(`${API}/events`)).status()).toBe(401)
  const command = await visitor.post(`${API}/commands/halt`, { headers: { "Idempotency-Key": "visitor" }, data: { reason: "no", confirm: true } })
  expect(command.status()).toBe(401)
  await visitor.dispose()
})

test("the first visit creates the password, a wrong one is refused, the right one signs in", async ({ browser }) => {
  await page.goto("/")
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD)
  await page.getByLabel("Confirm password").fill(PASSWORD)
  await page.getByRole("button", { name: "Create password" }).click()
  await expect(page.getByText("Live", { exact: true })).toBeVisible()

  // Another browser, not this one without its cookies: any answer still on its way would set the session again.
  const other = await browser.newPage({ baseURL: host.url })
  await other.goto("/")
  await other.getByLabel("Password").fill("not the password")
  await other.getByRole("button", { name: "Sign in" }).click()
  await expect(other.getByText("Wrong password.")).toBeVisible()
  await other.getByLabel("Password").fill(PASSWORD)
  await other.getByRole("button", { name: "Sign in" }).click()
  await expect(other.getByText("Live", { exact: true })).toBeVisible()
  await other.close()
})

test("an alert rule saved in the cockpit reaches the database and comes back", async () => {
  await page.goto("/settings/alerts")
  const cooldown = page.locator('[id="set-alerts.price.cooldown_hours"]')
  await expect(cooldown).toHaveValue("3")
  await cooldown.fill("7")
  await page.getByRole("button", { name: "Save alert rules" }).click()
  await expect(page.getByText("Alert rules saved")).toBeVisible()

  const [saved] = host.rows("SELECT * FROM settings_versions ORDER BY rowid DESC LIMIT 1")
  expect(JSON.stringify(saved)).toContain("alerts.price.cooldown_hours")
  await page.reload()
  await expect(cooldown).toHaveValue("7")
})

test("no page opens and no command starts before the account is known", async () => {
  const withoutAccount: string[] = []
  /** Notes the addresses the page asks for. */
  const watch = (request: { url: () => string }) => {
    const path = new URL(request.url()).pathname
    if (/^\/v1\/(read|commands|events|health)/.test(path)) withoutAccount.push(path)
  }
  page.on("request", watch)
  let answer = () => {}
  const held = new Promise<void>((resolve) => { answer = resolve })
  await page.route("**/v1/accounts", async (route) => { await held; await route.continue() })

  await page.goto("/agents/portfolio_manager")
  await expect(page.getByText("Loading your accounts")).toBeVisible()
  await expect(page.getByRole("button", { name: "Assign task" })).toHaveCount(0)
  answer()
  await expect(page.getByRole("button", { name: "Assign task" })).toBeVisible()
  expect(withoutAccount).toEqual([])
  await page.unroute("**/v1/accounts")
  page.off("request", watch)
})

test("a task assigned in the cockpit becomes an order, sent only after the approval", async () => {
  await page.goto("/agents/portfolio_manager")
  await page.getByRole("button", { name: "Assign task" }).click()
  await page.getByLabel("What").fill("Check the entry")
  await page.getByLabel("Instrument").fill("AMZN")
  await page.getByRole("button", { name: "Add to queue" }).click()
  await expect(page.getByText("Task added to the agent's queue")).toBeVisible()

  await page.goto("/decisions?tab=needs")
  const order = page.locator("div", { hasText: /Buy .* AMZN/ }).filter({ has: page.getByRole("button", { name: "Approve" }) }).last()
  await expect(order).toBeVisible()
  const newest = "SELECT approval_status, broker_order_id FROM orders WHERE ticker = 'AMZN' ORDER BY id DESC LIMIT 1"
  expect(host.rows(newest)).toEqual([{ approval_status: "pending", broker_order_id: null }])

  await order.getByRole("button", { name: "Approve" }).click()
  await expect(page.getByText("Order approved")).toBeVisible()
  await expect.poll(() => host.rows(newest)[0].approval_status).toBe("approved")
  await expect.poll(() => host.rows(newest)[0].broker_order_id).not.toBeNull()
})

test("after choosing another account the commands reach that one, and it stays chosen when it stops", async () => {
  await page.goto("/markets")
  await page.getByRole("button", { name: /^Synthetic account Running/ }).click()
  await page.getByRole("menuitem", { name: /Second account/ }).click()
  await expect(page.getByRole("button", { name: /^Second account/ })).toBeVisible()
  await expect(page.getByText("Live", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Add to watchlist" }).click()
  await page.getByPlaceholder("e.g. AAPL or BRK.B").fill("GOOGL")
  await page.getByPlaceholder("Required — the agents read it.").fill("Only in the second account")
  await page.getByRole("button", { name: "Add", exact: true }).click()
  const added = "SELECT ticker FROM watchlist WHERE ticker = 'GOOGL'"
  await expect.poll(() => host.rows(added, "acc_2")).toHaveLength(1)
  expect(host.rows(added)).toEqual([])

  // The second account stops while the first one runs: the cockpit must not move to the first by itself.
  await page.route("**/acct/acc_2/**", (route) => route.fulfill({ status: 503, json: { detail: "Runtime not available" } }))
  await page.route("**/v1/accounts", async (route) => {
    const accounts = await (await route.fetch()).json()
    await route.fulfill({ json: accounts.map((a: { id: string }) => (a.id === "acc_2" ? { ...a, status: "stopped" } : a)) })
  })
  await page.getByRole("link", { name: "Portfolio" }).click()
  await expect(page.getByText("Second account is not running")).toBeVisible()
  await expect(page.getByRole("button", { name: /^Second account/ })).toBeVisible()

  await page.unroute("**/acct/acc_2/**")
  await page.unroute("**/v1/accounts")
  await page.getByRole("button", { name: /^Second account/ }).click()
  await page.getByRole("menuitem", { name: /Synthetic account/ }).click()
  await expect(page.getByRole("button", { name: /^Synthetic account Running/ })).toBeVisible()
})

test("when the Runtime stops the cockpit says so, then catches up without a reload", async () => {
  await page.goto("/markets")
  await expect(page.getByText("Live", { exact: true })).toBeVisible()
  await host.stop()
  await expect(page.getByText("Showing the last known values.", { exact: false })).toBeVisible()

  await host.start()
  // Added while the page is still disconnected: it can only arrive through the replay of the events.
  const added = await page.request.post(`${API}/commands/add_watchlist`, { headers: { "Idempotency-Key": "e2e-watch" }, data: { ticker: "TSLA", note: "Added during the disconnection" } })
  expect(added.ok()).toBe(true)
  await expect(page.getByText("Live", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: /^TSLA/ })).toBeVisible()
})
