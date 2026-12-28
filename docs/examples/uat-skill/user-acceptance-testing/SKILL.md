---
name: user-acceptance-testing
description: Runs user acceptance testing (UAT) of a feature on a test environment the way its business owner would use it, one scenario per acceptance criterion, and ends with an accept or reject recommendation backed by evidence. Use when a feature is "done" by development and a business owner, product manager or QA wants to know whether it can be accepted.
license: MIT
metadata:
  studio-title: User Acceptance Testing
  studio-version: 1.0.0
  studio-author: Example Author
  studio-domain: qa-general
  studio-tags: "uat, acceptance, business owner, sign-off"
  studio-task-types: "ui_test, test_scenario_generation"
  studio-supported-agents: "ui-test-expert"
  studio-required-capabilities: "ui_testing, test_design"
---

# User Acceptance Testing

## Purpose

Decide, with evidence, whether a feature can be accepted by its business owner. The test follows the user's real path through the product (not the developer's), checks every acceptance criterion, and ends with a recommendation the owner can sign off: accept, accept with notes, or reject.

## When to use

- A feature is ready on a test environment and someone asks "can we accept this?", "run UAT", "check it like the business owner would".
- The acceptance criteria are written down (an issue, a spec, or the message itself).
- Do not use for exploratory bug hunting, load testing or anything on production.

## Inputs

- The feature description and its acceptance criteria.
- The test environment to use, and the role or account a real user would have (accounts come from the vault, never from the message).
- Optional: the business owner's own words about what "done" means.

## Preconditions

- The target is a registered test environment. If it is not clear which one, or the feature needs a sign-in and no account is given, ask; do not guess.
- Every acceptance criterion is testable. If one is vague ("should be fast", "looks nice"), ask the owner for a measurable version before running.

## Workflow

1. **Restate the criteria** (required) — List each acceptance criterion in plain words with a stable id (AC-1, AC-2 …). Note any criterion you had to clarify and how.
2. **One scenario per criterion** — For each AC write one main scenario from the user's point of view: starting page, the user's goal, the steps a real user takes, and the expected result they would notice.
   - Add a negative or edge scenario only where the criterion implies one (a required field, a limit, a permission).
3. **Run on the test environment** — Execute each scenario in the browser as the given role. Take a screenshot at the moment the expected result should be visible, and keep the network calls that prove it.
4. **Check the result against the criterion** — Record expected and actual for every check. A scenario that could not reach its expected state is blocked, not failed; say what blocked it.
5. **Write the UAT summary** — A table of AC → scenario → result → evidence, then the recommendation and the open points.

## Decision points

- If an AC passes in the UI but the data behind it is wrong (for example a total that does not match the items), mark it failed and show both.
- If the environment is down or test data is missing, mark the affected ACs blocked and continue with the rest.
- If a criterion turns out to be ambiguous during the run, record both readings and which one you tested.

## Rules

- Test as the user, not as the developer: use the UI the user would use; do not call internal endpoints to "skip ahead" unless the criterion is about an API.
- Never write to production. Only use the accounts the environment provides.
- No verdict without evidence: every pass or fail points to a screenshot, a request or a log line.
- The recommendation is advice to the owner; the owner signs off.

## Outputs

- UAT summary: criteria table (AC, scenario, result, evidence), recommendation (accept · accept with notes · reject) and open points.
- One defect draft per failed criterion: title, steps, expected, actual, evidence.

## Examples

- "Run UAT for the new checkout coupon field on the staging shop. AC-1: a valid coupon lowers the total. AC-2: an expired coupon shows a clear error. AC-3: the coupon is kept when the user goes back to the cart."
