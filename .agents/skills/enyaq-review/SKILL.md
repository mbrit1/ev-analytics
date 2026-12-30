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
Give each reviewer the common instructions below and its own section.
Keep their findings independent until both report. Reviewers assess the
change without editing it, publishing or starting another review.

- Follow the changed behavior through its callers. Use targeted, non-mutating
  checks when permitted. State what was observed and what remains unverified.
- For each finding give the location, triggering conditions, consequence
  and supporting rule or requirement. Compare with the base to distinguish
  introduced defects from pre-existing risks. Flag adjacent work separately
  without extending implementation scope.
- A blocker is an unmet requirement, or a defect this change introduced with
  a reproducible trigger and a real consequence. Report everything else as an
  optional follow-up.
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

Report the two verdicts separately, with blockers, follow-ups and evidence
gaps. After a behavioral fix, give independent reviewers the previous
reviewed revision, the new diff, the original requirement and affected
callers. Recheck the failure class with a different example and check for
regressions. A focused follow-up suffices when the original scope still holds.

Repeat for subsequent behavioral fixes. The review ends once the blockers are
fixed and checked, even if optional follow-ups remain. Before handoff, compare the reviewed
revision and working tree with the delivery candidate. Report the reviewed
commit and any remaining differences or unresolved findings. If independent
review is unavailable, state that gap explicitly.
