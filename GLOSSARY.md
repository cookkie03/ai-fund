# Glossary — AI Fund

Domain language of the project. Extended requirements and decisions live in the repository wiki (`wiki/`).

## Agents

**Agent**:
One of the six autonomous roles of the system: Market Analyst, Sentiment Analyst, Technical Analyst, Fundamental Analyst, Risk Analyst, Portfolio Manager. Agents are peers: they can exchange messages like colleagues in the same office.
_Avoid_: desk, bot

**Analyst**:
One of the five specialist agents (Market, Sentiment, Technical, Fundamental, Risk). Produces an Analysis on its specialty but can express itself on everything. Reasons with an LLM; it gets numbers from deterministic tools.
_Avoid_: desk, desk analyst

**Portfolio Manager (PM)**:
The agent that receives Scheduled tasks on tickers, opens the Analysis cycle, orchestrates the Analysts' work, validates orders and makes the decision.
_Avoid_: CEO, PM reviewer

**Risk Analyst**:
The Analyst who brings the bear thesis and risk doubts before the PM's decision, and chooses the entry coefficient and order risk percentage. It has no veto power and does not validate orders.
_Avoid_: Risk Gate, risk desk

**Risk Gate**:
The deterministic control, not an agent, that after PM validation checks hard limits (exposure, cash, per-trade risk) and has the last word: it can only block, never approve or modify.
_Avoid_: Risk Analyst, risk agent

**Analysis**:
The structured contribution of an Analyst in an analysis process, with an observation instant.
_Avoid_: DeskOpinion, desk opinion

**Evaluator**:
Level between PM and Analyst that coordinates analysis of multiple tickers together (e.g. earnings of many stocks, comparative analyses). Planned after the MVP.

**Subagent**:
A generic helper an agent can invoke with a tool for a circumscribed task. It is not an Agent and has no own chats.

## Work

**Scheduled task**:
The only way an agent is called: the PM on a ticker or the Market Analyst on a topic. It carries only the necessary parameters (agent, chat, when, source, reason, data). It originates from an Alert, from a check an agent scheduled for itself previously, from a Market Analyst to PM message or from a manual request. A deterministic translator, one per source, transforms it into the opening prompt. If the ticker is already in analysis it enters as a message in the open cycle; two Scheduled tasks queued on the same chat merge.
_Avoid_: next check date, controllo programmato, trigger

**Alert**:
Event from an external source (price, market shock, calendar, earnings) that is encapsulated in an immediate Scheduled task.

**Trigger engine**:
The part of the system that creates Scheduled tasks from sources and delivers them when they expire.

**Analysis cycle**:
All the work from a PM Scheduled task to a PM decision. Only the PM closes it, when the picture suffices or when the cycle cap is reached; the auto-deferral is a valid decision.
_Avoid_: research cycle, run

**Chat**:
The conversation of an agent on a topic: a ticker, or for the Market Analyst a news genre. Each agent has its own chats; messages sent by another agent appear in the recipient's chat. At each new Analysis cycle the history is compacted and the chat restarts from the previous cycle's end timestamp to the current timestamp.
_Avoid_: thread, channel

**Opening message**:
The message the PM sends to each Analyst when opening an Analysis cycle.

**Auto-deferral**:
PM's decision not to decide and re-analyze at a future Scheduled task. It is also the deterministic outcome when the Analysis cycle exhausts the cycle Budget, when the Risk Gate blocks the order or when the user rejects it.
_Avoid_: skip, pending (as outcome)

**Cycle budget**:
Maximum generous number of messages and subagent calls of all agents in an Analysis cycle. It only serves to stop loops: if reached, the auto-deferral fires, with a warning.

## Orders

**Bracket order**:
Structured order with limit entry, take profit and stop loss. It expires at the next Scheduled task on the ticker if not executed.
_Avoid_: market order (not used)

**Order draft**:
The complete Bracket order calculated deterministically as soon as the state has the minimum inputs (ticker, direction, conviction, current price, ATR, capital and positions). The responsible Analysts modify it only via the Coefficients; every change recalculates it. The PM accepts or defers it.

**Order coefficients**:
The parameters in ATR units from which prices are derived: `k_entry` and risk percentage (Risk Analyst responsibility), `k_stop` and `k_tp` (Technical Analyst responsibility). Agents choose coefficients, never prices.
_Avoid_: price decided by the LLM

**Approval queue**:
Where orders that passed the Risk Gate wait. An order goes to the broker only after user approval; if the Draft changes, approval lapses. A setting allows skipping approval and sending immediately.

**Trailing stop**:
Automatic and deterministic stop loss movement when price exceeds a formula-calculated gain threshold. No LLM intervenes.

**Trade**:
The life of a position from entry to exit, with every event recorded: execution, stop moves, exit for take profit, stop loss, PM sale or expiry.

**Halt**:
User emergency switch: stops the Trigger engine and blocks new order sending until resumed.
_Avoid_: pause

**Global timeframe**:
The operating bar duration of the whole project (`bar_timeframe`, default 1h, configurable). Governs bars read by agents and tools, order and trailing ATR, and the cadence at which the Runtime evaluates trailing stop and price alerts at each bar close.
_Avoid_: interval, granularity

## Information

**Catalyst**:
News or macro/sector event that can move the context (e.g. rate cut). Market Analyst competence.

**Sentiment**:
Mood and positioning of operators on a stock, from as many sources as possible (news, social, analyst ratings, insider). Sentiment Analyst competence. News on a single company is Sentiment or Fundamental, never Market, unless it moves the whole sector.

**Event risk**:
Known dated event on a single stock (e.g. earnings) that can cause a gap. Fundamental Analyst competence.

## Runtime

**Runtime**:
The part of the one program that works for one account. It owns the writable DB, the Trigger engine, the Analysis cycles, the order flow and the broker connection. One Runtime per broker account, all in the same process. Decisions in `docs/adr/0003-single-writer-event-driven-runtime.md` and `0007`.
_Avoid_: engine, core service, cache, engine (for the process)

**Client**:
Any interface that talks to the Runtime without owning state: command line, frontend (cockpit). It does not open the DB and has no broker credentials.

**Command**:
Typed Client request to change state (e.g. approve an order, Halt, `Say`). The Runtime validates it, executes it once per `command_id` and registers it in the Event log. Commands touching capital require explicit confirmation.
_Avoid_: action, API call

**Read**:
Read-only request to a Runtime read model (portfolio, orders, cycles, inbox, health). It never modifies state.
_Avoid_: query (in domain language)

**Event**:
Domain fact already committed (e.g. `order.submitted`, `cycle.closed`). The Runtime writes it in the Event log and publishes it to Clients after commit.
_Avoid_: notification, alert (an Alert is an external input, not an Event)

**Event log**:
Append-only `events` table of the DB: audit of Commands and Events, and replay source for Clients that reconnect. It does not replace state tables, which remain the truth.
