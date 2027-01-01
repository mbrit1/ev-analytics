---
name: enyaq-review
description: Guide independent Standards and Spec reviews of EV Analytics changes, including follow-up on behavioral fixes before handoff. Use for code reviews and implementation reviews in this repository.
---

# Review EV Analytics changes

Apply this guidance alongside the requested review workflow. Reuse its two
reviewers. For a standalone substantial review, request independent Standards
and Spec passes in fresh contexts. Keep small mechanical changes focused.

## Brief both reviewers

The coordinator supplies the same base, candidate revision, worktree and
diff scope to both reviewers, including relevant uncommitted and new files.
Give each reviewer the path to this file and name the section it applies in
addition to the common instructions below.
Keep their findings independent until both report. Reviewers assess the
change without editing it, publishing or starting another review.

- Follow the changed behavior through its callers. Use targeted, non-mutating
  checks when permitted. State what was observed and what remains unverified.
- For each finding give the location, triggering conditions, consequence
  and supporting rule or requirement. Compare with the base to distinguish
  introduced defects from pre-existing risks. Flag adjacent work separately
  without extending implementation scope.
- If a suspected defect could block the change, try a focused reproduction
  with the available tools. If the evidence remains inconclusive, record an
  **unverified concern** under evidence gaps. Describe the potential harm and
  the missing evidence. Reassess when that evidence becomes available.
- Choose a check that can expose the failure. For example, a test that
  resolves every request immediately cannot rule out a session change
  during a wait. State which conditions the check actually exercised.
- For established findings, first decide **blocker** or **follow-up**. A
  blocker is an unmet requirement or a defect introduced since the pull
  request base with a reproducible trigger and a real consequence. Other
  findings are optional follow-ups.
- Rarity and available workarounds may affect severity, never blocker status.
  The effort to fix a problem affects neither decision.
- Rate the **severity** of each finding by its worst credible outcome.
  - **High**: lost or exposed data, wrong costs, or an action the current
    session did not request.
  - **Medium**: a workflow fails or misleads, but data and session survive.
  - **Low**: anything else.
- Only the maintainer can accept a blocker. Record the reason in the pull
  request.
- If a trigger depends on a file layout or caller absent from the candidate,
  treat it as a follow-up unless the agreed contract explicitly requires that
  future case. State the assumption instead of expanding the implementation
  to cover it.

## Standards brief

Read [project standards](../../../CODING_STANDARDS.md), the relevant
[contribution rules](../../../CONTRIBUTING.md) and applicable decisions from
the [architecture map](../../../docs/architecture.md#where-to-start).
Separate documented violations from engineering judgement. Check whether
the change respects runtime boundaries and preserves guarantees shared with
other features. Explain the trade-off behind each recommendation.

## Spec brief

Supply the issue or agreed request, linked spec and relevant ADRs. If no
spec is available, mark this pass unverified. For each acceptance criterion,
identify the affected paths, evidence and any gap. A compact table helps
when callers differ.

- Compare the same input across callers and phases, including what each
  stores, reports and logs. Identify intended differences in policy.
- Challenge broad claims with a counterexample outside the examples in the
  tests. Try alternate representations, boundary values and missing data.
- For asynchronous changes distinguish returned errors, thrown failures,
  cancellations and changed identity. Trace each to its user-visible outcome.
- Report missing or incorrect behavior and changes beyond the request.

## Close the review

Before fixing a parser or validator, list the kinds of input it receives. Test
each kind, not only the reported example. If a fix to the same code produces a
second blocker, question the design before patching it again.

Report the two verdicts separately, with blockers, follow-ups, their severity
and evidence gaps. After a behavioral fix, give independent reviewers the
previous reviewed revision, the new diff, the original requirement and affected
callers. Recheck the failure class with a different example and check for
regressions. A focused follow-up suffices when the original scope still holds.

Repeat for subsequent behavioral fixes. The review ends once the blockers are
fixed and checked or accepted by the maintainer, even if optional follow-ups
remain. Before handoff, compare the reviewed revision and working tree with the
delivery candidate. Report the reviewed commit and any remaining differences or
unresolved findings. If independent review is unavailable, state that gap
explicitly.
