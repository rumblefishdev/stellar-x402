---
id: "0209"
title: "Professional user testing for Tranche #3"
type: RESEARCH
status: backlog
milestone: 3
related_adr: []
related_tasks: ["0075", "0163", "0187", "0196", "0210"]
tags: [user-testing, docs, sdk, priority-medium, effort-medium]
links:
  - ../../../../docs/rfp/07-x402-facilitator-bazaar.md
  - ../../../../docs/developer-guide/seller.md
history:
  - date: "2026-12-22"
    status: backlog
    who: karolkow
    note: >
      Created from a check of Tranche #3 against the open tasks: the tranche's heading names
      professional user testing, and no task held it.
---

# Professional user testing for Tranche #3

## Summary

As the team that ships the facilitator, the Bazaar and the SDK, we want developers from outside the
team to use them and tell us where they stop, so that we fix it before the Tranche #3 sign-off.

## Context

- The approved plan's heading for Tranche #3 reads "40% + professional user testing". None of its line
  items describes the testing: who runs it, with how many people, or what SCF expects to receive.
- The RFP gives one goal to measure: "UX enabling developers to deploy discoverable endpoints in under
  an hour" (`docs/rfp/07-x402-facilitator-bazaar.md`, Non-functional Requirements).
- Published packages (0163, 0187) make the test closer to what a developer will meet.

## Implementation

- Ask SCF what Tranche #3's user testing requires: whether SCF provides it, who pays, and what report
  it expects. Everything below depends on the answer.
- Write the scenarios. Candidates: a seller goes from nothing to a listed, paid route with the seller
  guide; a buyer or an agent finds a service in the Bazaar and pays for it.
- Run the sessions, measure the time to a listed endpoint, and note each place where someone stops.
- Fix what blocks people, or give it a task.

## Acceptance Criteria

- [ ] SCF's requirements for the testing are recorded in `notes/`, with their source
- [ ] The sessions they ask for ran with people from outside the team, and `notes/` holds the results
      without personal data
- [ ] The time from start to a listed, paid endpoint is measured against the RFP's one hour
- [ ] Every blocking problem is fixed or has a task
