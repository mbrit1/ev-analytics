# ADR 014: Affiliation Travels in a Text Wrapper

## Status

Accepted.

## Date

2026-12-25

## Context

The editor and the local database treat tariff affiliation as free text. The
`charging_plans.affiliation` column is `JSONB` and accepts only a JSON object or
null, so the server refused every tariff saved with affiliation text
([issue #395](https://github.com/mbrit1/ev-analytics/issues/395)). The column may
also hold objects written outside the editor.

## Decision

Keep the column and its constraint. Upload typed text as exactly
`{ "$ev_analytics": "affiliation-text", "version": 1, "text": "<text>" }` and
turn only that shape back into text when reading remote rows. Other objects pass
through unchanged in both directions, and the editor shows them as read-only.

A queued change that the constraint already refused is uploaded again, because
its text now satisfies the constraint.

Changing the column to text was rejected. It needs a schema migration on the
hosted project and a rule for converting existing objects.

## Consequences

- Text is not queryable as a plain column on the server.
- An object with exactly the wrapper shape is always read as text.
- App versions without this decision cannot edit a tariff whose affiliation
  arrives as a wrapper. They must update first.
