# Risk: Risk Analyst peer, PM validates, deterministic Risk Gate

Risk is distributed as follows: the **Risk Analyst** (LLM) works on par with the other Analysts, brings the opposing thesis and chooses the entry coefficient (`k_entry`) and the risk percentage; a deterministic Order Draft translates the coefficients into entry, size, take profit and stop loss; the **PM validates** the order; finally the deterministic **Risk Gate**, which is not an agent, checks hard limits and can only block. We discarded Risk only as analyst (no reliable veto, an LLM could get limits wrong) and Risk only as final gate (the contradictory discussion during analysis is lost). No order price is produced by an LLM, only coefficients, and the veto stays outside the LLM because no execution must depend on non-deterministic reasoning.

Decision by Luca, 2026-11-18 (revised in the same session: order validation moved from Risk Analyst to PM). Wiki: `wiki/system/foundation/decision-log.md`.
