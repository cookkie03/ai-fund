# ADR 0011: one contract per data feature, one parser per vendor, one merged answer

Note: the rule about OpenBB is superseded by [ADR 0012](0012-one-language-typescript.md).

Status: direction given by Luca on 2026-12-23 (issue #164): "this is how the whole project must work". The economic calendar is the first feature built this way.

## Context

The macro calendar came from one vendor. When Nasdaq refused the requests there was no calendar, and the code that knew the vendor's fields was mixed with the code that joined the answers.

## Decision

A data feature (calendar, prices, news, statements, ...) has four parts:

1. **Contract**: a small dataclass of ours, for example `EconomicEvent`. A value the vendor does not give is `None`, times are UTC.
2. **Parsers**: one function per vendor, from its answer to the contract. Nothing outside the parser knows the vendor's field names.
3. **Registry**: a dictionary from vendor name to parser. The settings choose which names to ask.
4. **Merge**: one function that joins the answers, removes duplicates and says which vendor each row comes from.

The database, the alerts, the agents and the cockpit read only the merged result.

OpenBB stays the way to every vendor it covers. A source OpenBB does not cover (BEA, the Federal Reserve calendar) gets a direct parser. A source that forbids automated programs, such as the BLS calendar, is not used.

## Consequences

- Adding a vendor is one parser, one registry line and one test with an example of its answer.
- One vendor down no longer empties the feature. Every failure is logged; if nothing is left, the read fails.
- Merging depends on the feature and is decided each time: calendar events can be joined, but price bars of two vendors must not be mixed in the same series, because they are adjusted differently. There a second vendor is a replacement, not an addition.
- The other features move to this shape one at a time, when a second vendor is useful. No framework is built in advance.
