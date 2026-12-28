# Example: a user acceptance testing (UAT) skill

[`user-acceptance-testing/SKILL.md`](user-acceptance-testing/SKILL.md) is an example skill you can import into Studio. It teaches the UI Test Expert to run UAT the way a business owner would: one scenario per acceptance criterion, run on a test environment, with an accept or reject recommendation backed by evidence.

It is an example, not a built-in skill: adapt the rules and the output format to your own team before you rely on it.

## Use it

1. **Import** — In Studio open **Skills → Import** and choose the `user-acceptance-testing` folder (or the `SKILL.md` file). Studio validates it and shows the result.
2. **Bind it to an agent** — Open **Agents → UI Test Expert → Skills** and tick *User Acceptance Testing*. A built-in agent becomes your own copy when you change it.
3. **Run UAT from the chat** — For example:

   > Run UAT for the new checkout coupon field on the "staging shop" environment. AC-1: a valid coupon lowers the total. AC-2: an expired coupon shows a clear error. AC-3: the coupon is kept when the user goes back to the cart.

The orchestrator plans one scenario per criterion, the UI Test Expert runs them in a real browser, and the server decides each result from the evidence. The report ends with the UAT summary and the recommendation.

The skill's format is described in [`docs/SKILLS.md`](../../SKILLS.md).
