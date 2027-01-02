# ADR 016: Offline access after the sign-in expires

## Status

Accepted direction, not implemented. [Issue #510](https://github.com/mbrit1/ev-analytics/issues/510)
tracks delivery. Until it ships, the
[authentication guide](../architecture/authentication.md) describes what the app
does. Three [open points](#open-points) need an owner decision before or during
[#514](https://github.com/mbrit1/ev-analytics/issues/514).

This revisits [ADR 004](./004-supabase-auth-and-rls.md) for access to data
already on the phone. Its rules for Supabase Auth and row-level security are
unchanged. [ADR 013](./013-local-data-ownership-and-safe-sign-out.md) stays in
force.

## Date

2027-01-02

## Context

The driver often charges without reception. If the app is opened there after the
sign-in has expired, it shows a sign-in screen that cannot work offline, so the
charging session cannot be recorded. This was observed once on the installed
iPhone app ([test sheet](../experiments/auth-expiry-device-checks.md#live-app-run)).

The app treats the driver as signed in or signed out. A renewal that could not
reach the server therefore looks the same as one the server refused. The owner
decided in [#426](https://github.com/mbrit1/ev-analytics/issues/426) that being
locked out offline is not acceptable.

## Decision

An earlier sign-in on this phone is enough to keep using the app offline for 30
days after the last successful server check, without an extra unlock step.

### Terms

- A **successful server check** is a password sign-in or a token renewal that
  the server accepted.
- A **failed check** got no usable answer, because the server was unreachable or
  returned a server error. An error page from something in between, such as a
  public Wi-Fi login, is also a failed check. It says nothing about the sign-in.
- A **refused sign-in** is an answer from the server that the stored sign-in is
  no longer valid. It never leads to offline access.

### States

| State | Meaning | On screen | Uploads |
| --- | --- | --- | --- |
| Verified | The stored sign-in has not expired, or the server has just accepted it. Includes an app that was already open at expiry | Full app | Yes |
| Offline access | The sign-in has expired and the check failed, within the limits below | Data entry and limited history | No |
| Finishing a form after a refusal | The server refused the sign-in while a session form was open | That form only | No |
| Signed out | No usable sign-in and no offline access | Sign-in screen, with the reason if offline access ended | No |

The app still checks the sign-in before it opens, and says why that takes time.

```mermaid
stateDiagram-v2
  state "Offline access" as Offline
  state "Finishing a form" as Finishing
  state "Signed out" as Out
  [*] --> Verified: Opened, sign-in valid (see open point 2) or renewed
  [*] --> Offline: Opened, check failed, within limits
  [*] --> Out: Opened, otherwise
  Offline --> Verified: Server accepts the sign-in
  Offline --> Out: Limit passed (see open point 3)
  Verified --> Finishing: Refused, session form open
  Offline --> Finishing: Refused, session form open
  Verified --> Out: Refused, no session form open
  Offline --> Out: Refused, no session form open
  Finishing --> Out: Form saved or cancelled, or app reopened
  Verified --> Out: Sign Out
  Out --> Verified: Password accepted or sign-in renewed
```

An app that is already open when the sign-in expires behaves as today until it
is reopened. It keeps the full app and does not switch to offline access by
itself. Its sync also runs as today, so an upload attempt can fail and add a
retry delay. The upload rules below cover the other states.

Returning to verified needs no password while the server still accepts the
stored sign-in. The owner stays the same, so an open form is kept.

### Limits of offline access

The app keeps a small local record of the account and the time of its last
successful server check. The record holds no token. Offline access needs all of
these:

- The sign-in has expired and the check failed.
- The record belongs to the same account as the stored sign-in.
- The record is less than 30 days old.
- The device clock is not earlier than the time in the record.

Each successful check restarts the 30 days. Opening the app offline does not.
When a limit ends offline access, the app shows the sign-in screen and says why.
It deletes no data and keeps every unsent change. The record stays, so a
corrected clock can make offline access possible again.

Sign-out and a refused sign-in remove the record, so reopening the app cannot
bring offline access back. A phone that never completed a check has no record.
That includes a phone just updated to the version that adds it, which needs one
successful check first.

### What offline access shows

- Creating and editing charging sessions and tariffs stays available, using the
  saved providers and tariffs. Saved sessions keep their
  [pricing snapshot](./006-tariff-snapshots.md) and wait in the outbox.
- History shows the 5 newest charging sessions by session time. They can be
  edited.
- Analytics cannot be reached, including by address.
- A note says why history and analytics are limited.

This limits the screen only. All data stays on the phone, and price calculation
and form guidance keep using all of it.

### Refusal with an open session form

The form and its values stay. Saving stores the session on the phone under the
same account and queues it. Saving or cancelling then leads to the sign-in
screen. The session uploads after that account signs in again, and never under
another account.

This applies to the session form only. Other forms behave as today. Form values
are not stored before saving, so closing the app at this point loses them, as it
does today.

### Uploads and sign-out

Nothing uploads during offline access or while finishing a form. Waiting for
verification is not a failed upload, so it adds no retry count or delay under
[ADR 005](./005-outbox-sync-strategy.md). Downloads do not run either, because
without a valid sign-in the server returns none of the driver's data. Upload
timing after verification stays as it is.

The sign-out guard of ADR 013 is unchanged. It needs a sign-in it can verify, so
during offline access it stops **Sign Out** and keeps all data. Signing out
becomes possible once the server has accepted the sign-in and the queue is empty.
This follows from keeping the guard: without reception, the driver cannot end
offline access by signing out.

## Security limits

Offline access trades some protection of the phone for data entry without
reception.

- Anyone holding the unlocked phone can open the app, see the 5 newest sessions
  and the tariffs, and add or change records.
- Hiding older sessions and analytics is not encryption. All data stays readable
  in the browser storage of an unlocked phone by someone with the right tools.
  This is already true today, including on the sign-in screen.
- The 30 days rely on the device clock. Someone who can change the clock can
  extend them.
- The limits only bound a phone that stays offline. If the phone gets reception
  while the server still accepts the stored sign-in, the full app opens without
  a password, even after 30 days. This is already true today. For a lost phone,
  the remedy is to end the sign-in from another device or on the server.
- A sign-in ended elsewhere is noticed only when the phone reaches the server.
  Until then offline access continues, for 30 days at most.

Supabase still rejects every request without a valid sign-in, so offline access
gives no access to data on the server.

## Open points

These came up while checking the agreed rules against the installed sign-in
library (`@supabase/auth-js` 2.121.0) with simulated responses. The
recommendations are not decisions.

1. **Is a rate limit a refusal?** When the sign-in has expired, the library
   deletes it after any answer it does not class as temporary. That includes a
   rate limit (429) and a 403 error page from a public Wi-Fi login. Without the
   stored sign-in there is no offline access. The error page is a failed check
   by the terms above, so the app has to prevent this. The agreed rules do not
   mention the rate limit. *Recommendation:* treat it as a failed check too.
2. **How is the clock rule enforced?** It is agreed that a clock earlier than
   the last check ends offline access. But with the clock set back, an expired
   sign-in looks valid to the library, and the full app opens offline with all
   history. Checking the rule only after expiry would therefore miss it.
   *Recommendation:* compare the clock with the record before trusting the
   stored sign-in. If the clock is earlier, require a successful server check.
3. **When is the limit checked in an open app?** The agreed rules do not
   say. *Recommendation:* check again when the app returns to the foreground, and
   let an open session form be finished first.

## Alternatives considered

- **Keep the sign-in screen.** Needs no work, but the driver cannot record a
  session at the charger. Rejected by the owner.
- **Ask for Face ID or a PIN.** Protects an unlocked phone better, but adds a
  step to one-handed entry. Left out.
- **Store less data on the phone.** Exposes less, but price calculation and form
  guidance need the data offline. Left out.
- **No time limit.** Simpler, but a lost phone kept offline would stay open
  indefinitely. Rejected in favour of 30 days.
- **Allow entry on a phone without an earlier sign-in.** Such records would have
  no known owner. Left out.

## Consequences

- The driver can record a session at a charger without reception, up to 30 days
  after the last successful check.
- Authentication has four states instead of two. Code that treats a known
  account as permission to upload or to show everything has to check the state.
- Opening without reception stays slow. In the simulation the library kept
  trying for about 25 seconds before it reported a failed check. The wait on the
  iPhone has not been measured.
- The release must not include offline access without the limited history and
  hidden analytics.
- No server schema change is expected.

The authentication guide is updated when the behavior ships.
