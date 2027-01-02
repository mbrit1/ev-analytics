# ADR 016: Offline access after the sign-in expires

## Status

Accepted direction, not implemented. [Issue #510](https://github.com/mbrit1/ev-analytics/issues/510)
tracks delivery. Until it ships, the
[authentication guide](../architecture/authentication.md) describes what the app
does.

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
- A **refused sign-in** is a clear answer from the sign-in server that the stored
  sign-in is no longer valid. It never leads to offline access.
- A **failed check** is every other outcome. Examples are no reception, a server
  error, a rate limit (429), an error page from a public Wi-Fi login or an
  answer the app does not recognize. It says nothing about the sign-in.

The installed sign-in library (`@supabase/auth-js` 2.121.0) deletes an expired
sign-in after some failed checks too, such as a rate limit or a 403 error page.
The app has to prevent that, because without the stored sign-in there is no
offline access.

### States

| State | Meaning | On screen | Uploads |
| --- | --- | --- | --- |
| Verified | The stored sign-in has not expired and the clock check passed, or the server has just accepted it. Includes an app that was already open at expiry, until a limit is reached | Full app | Yes |
| Offline access | The sign-in has expired and the check failed, within the limits below | Data entry and limited history | No |
| Finishing a form | The server refused the sign-in, or a limit was reached, while a session form was open | That form only | No |
| Signed out | No usable sign-in and no offline access | Sign-in screen, with the reason if a limit was reached | No |

The app still checks the sign-in before it opens, and says why that takes time.

```mermaid
stateDiagram-v2
  state "Offline access" as Offline
  state "Finishing a form" as Finishing
  state "Signed out" as Out
  [*] --> Verified: Opened, sign-in valid or renewed
  [*] --> Offline: Opened, check failed, within limits
  [*] --> Out: Opened, otherwise
  Offline --> Verified: Server accepts the sign-in
  Verified --> Finishing: Refused or limit reached, session form open
  Offline --> Finishing: Refused or limit reached, session form open
  Verified --> Out: Refused or limit reached, no session form open
  Offline --> Out: Refused or limit reached, no session form open
  Finishing --> Verified: Server accepts the sign-in after a limit
  Finishing --> Out: Form saved or cancelled, or app reopened
  Verified --> Out: Sign Out
  Out --> Verified: Password accepted or sign-in renewed
```

An app that is already open when the sign-in expires behaves as today until it
is reopened or reaches a limit. It keeps the full app and does not switch to
offline access by itself. Its sync also runs as today, so an upload attempt can
fail and add a retry delay. The upload rules below cover the other states.

Returning to verified needs no password while the server still accepts the
stored sign-in. The owner stays the same, so an open form is kept.

### Limits of offline access

The app keeps a small local record of the account and the time of its last
successful server check. The record holds no token. Offline access needs all of
these:

- The sign-in has expired and the check failed.
- The record belongs to the same account as the stored sign-in.
- The record is less than 30 days old.
- The device clock is not more than 5 minutes earlier than the time in the
  record. The tolerance covers small corrections that phones make by themselves.

The app checks the 30 days and the clock when it opens and whenever it returns
to the foreground. Both also apply to an app that is open in full, which would
otherwise have a weaker limit than offline access while showing more. Before it
applies a limit, the app tries the server, and a successful check opens the full
app. Without a record there is nothing to compare, so a sign-in that has not
expired opens the full app as today.

If a limit has passed when the app returns to the foreground, it hides its
content until that check finishes and says why it takes time. Otherwise the full
history could stay visible for as long as the check runs. An open session form
stays visible, because it can be finished either way.

The clock is compared before the stored sign-in is trusted. With the clock set
back, an expired sign-in looks valid to the library, and the full app would open
offline with all history.

Each successful check restarts the 30 days. Opening the app offline does not.
When a limit is reached, the app shows the sign-in screen and says why, after an
open session form has been [finished](#finishing-an-open-session-form). It
deletes no data and keeps every unsent change. The record stays, so a corrected
clock can make offline access possible again.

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
- A note says why history and analytics are limited. It distinguishes no
  reception from a check that failed while online, and offers **Try again**. The
  app also keeps trying by itself. The library repeats a recent failure for up to
  a minute without asking the server, so **Try again** has to get around that or
  say when the next attempt is.

This limits the screen only. All data stays on the phone, and price calculation
and form guidance keep using all of it.

### Finishing an open session form

When the server refuses the sign-in or a limit is reached while a session form
is open, the form and its values stay. Saving stores the session on the phone
under the same account and queues it. Saving or cancelling then leads to the
sign-in screen. The session uploads once that account is verified again, and
never under another account. After a limit, the server may still accept the
sign-in first. Then the full app returns and the form stays open.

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
  and the tariffs, and add or change records. An app left open in full shows
  everything until it is reopened or reaches a limit.
- Hiding older sessions and analytics is not encryption. All data stays readable
  in the browser storage of an unlocked phone by someone with the right tools.
  This is already true today, including on the sign-in screen.
- The 30 days rely on the device clock. Someone who can change the clock can
  extend them, but not by setting it more than 5
  minutes before the last successful check.
- The limits only bound a phone that stays offline. If the phone gets reception
  while the server still accepts the stored sign-in, the full app opens without
  a password, even after 30 days. This is already true today. For a lost phone,
  the remedy is to end the sign-in from another device or on the server.
- A sign-in ended elsewhere is noticed only when the phone reaches the server.
  Until then offline access continues, for 30 days at most.

Supabase still rejects every request without a valid sign-in, so offline access
gives no access to data on the server.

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
- **Treat unclear answers as a refusal.** Ends access sooner if the app misreads
  a real refusal, but a rate limit would lock the driver out at the charger.
  Rejected. Nothing uploads in the meantime, and the 30 days still apply.
- **Check the limits only when the app opens.** Simpler, but an app that is never
  closed would never reach them. Rejected.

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

## Decision history

The first rules were agreed in #426 and #510. On 2027-01-02 the owner settled
what counts as a refusal, the note with **Try again**, the 5-minute tolerance,
when the limits are checked and that content is hidden during that check. Applying them to an app that is open in full is an
exception to the earlier rule that such an app behaves as today.
