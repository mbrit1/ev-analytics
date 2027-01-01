# Authentication expiry: iPhone test sheet

Evidence sheet for [#426](https://github.com/mbrit1/ev-analytics/issues/426).
It asks what the driver can do at a charger without reception once the sign-in
has expired, and what happens to unsent changes on reconnect.

**Status: one partial iPhone run on the live app.** Only the installed PWA with
an empty queue, in cases 3 and 5, has observations. See
[Live app run](#live-app-run). Everything else is PENDING. Expected
results come from code at `a508a98`, with case 8 updated for the replay fix in
`8af6cf5`, and from the desktop simulation described
[below](#where-the-expected-results-come-from). They are predictions, not
evidence about an iPhone. Running this sheet needs explicit authorization.

## Live app run

The owner chose one phone check on the live app instead of the full sheet, with
no disposable project, local backend or simulator run. It did not meet the
prerequisites below, and it is reported by the owner without captures.

- Device and app: iPhone, iOS 27.3.1, installed Home Screen app against the live
  project. The app commit was **not verified**.
- Queue: Q0. The app showed **Synced** with nothing pending beforehand.
- Offline from 2026-12-31 23:40 to 2027-01-01 08:30, with Wi-Fi off. The app was
  closed from the app switcher.
- Reopened offline: a spinner, then the sign-in screen. Spinner duration was not
  recorded.
- After reconnecting: first reported as needing the password. How long the
  sign-in screen was left before that was not recorded. See the correction
  below.

The access token lifetime, the stored sign-in and the local database were not
inspected.

### Correction from the server logs

The live project's logs and session record were read on 2027-01-01. Times are
CET.

- On 2026-12-31 at 23:44 the server refused a renewal from the phone
  (`refresh_token_not_found`), and a password sign-in followed seconds later.
  Data requests continued until 23:54. This does not match the reported start
  of the offline period, 23:40. The cause of that refusal is unknown.
- From then until the app was opened again at about 16:25 on 2027-01-01, the
  logs show no password sign-in and no renewal attempt.
- At 16:25 the app opened online without a password, and the session record
  shows that the sign-in from 23:44 was renewed.

The server therefore had not refused the sign-in that the phone held in the
morning. The sign-in screen was most likely shown before a renewal had happened,
but this is not proven. How long the app takes to return by itself on that
screen is still unmeasured.

## Failed refresh or confirmed sign-out

The access token is short-lived. The app renews it with a stored refresh token.
Three different outcomes can end on the same sign-in screen, so the screen alone
proves nothing. Record these signals for every case.

| Signal | Failed refresh | Confirmed end of sign-in | Explicit sign-out |
| --- | --- | --- | --- |
| Cause | No connection or a server error | Server refuses the refresh token | Driver chooses **Sign Out** |
| Stored sign-in (`sb-…-auth-token` in Local Storage) | Present | Absent | Absent |
| Last `token?grant_type=refresh_token` request | Failed or `5xx` | `4xx` | Not relevant. `logout` succeeds |
| Rows in `EVAnalyticsDB` | Kept | Kept | All six tables empty |
| Way back in | Automatic after reconnect | Password | Password |

Record only whether the stored sign-in is present. Never copy or capture its value.

## Prerequisites

- [ ] Explicit owner authorization for the exercise, naming the test target.
- [ ] iPhone 15 Pro Max. Record the iOS version, app commit and date. The app
      commit must include `8af6cf5`.
- [ ] A disposable Supabase project with the canonical schema, and a separate
      HTTPS deployment of the app that uses it. The local backend listens on
      loopback only, so the phone cannot reach it. The service worker and Web
      Locks need HTTPS.
- [ ] Access token lifetime of 5 minutes in that project. Supabase
      [advises against shorter values](https://supabase.com/docs/guides/auth/sessions).
- [ ] Two synthetic owners, A and B, with `example.test` addresses and passwords
      used nowhere else.
- [ ] For A: one synced provider, tariff and receipt. For B: one synced receipt
      with a clearly different provider name.
- [ ] A new Safari profile for the Safari run. A new Home Screen install for the
      PWA run. They do not share storage, so sign in to each one separately.
- [ ] A Mac with Safari Web Inspector to read Local Storage, `EVAnalyticsDB` and
      network requests. Disconnect it while waiting in case 3, because an
      attached inspector may keep the page alive.

Go offline with Airplane Mode **and** Wi-Fi off. Wait at least 6 minutes for expiry.

To end A's sign-in from the server, sign in as A in a separate browser on the
Mac and choose **Sign Out** there. The app signs out everywhere, so the phone's
next refresh is refused.

## Queue states

| ID | State | How to create it |
| --- | --- | --- |
| Q0 | Empty | Wait for **Synced** and confirm zero rows in `sync_outbox` |
| Q1 | Pending | Offline, save one receipt that uses A's synced tariff |
| Q2 | Uncertain | The app cannot verify the queue. Run case 8 with A's receipt only and pause while B is signed in. Repeat the other cases as B, then finish case 8 |

Never damage or edit storage to create Q2.

## Stop conditions

Stop, leave the profile untouched and record what happened if:

- the address, project or account is not the disposable one;
- a queued receipt has no matching row in `sessions`, or pending work disappears;
- one receipt ID has more than one remote row, or one saved receipt appears twice;
- either owner can see the other's provider names, receipts or amounts;
- continuing would require clearing storage, changing the device clock or editing data;
- a capture shows a password or token.

## Cases

Run every case in Safari and in the installed PWA. Run cases 1 to 5 and 7 with
Q0, Q1 and Q2, case 6 with Q0 and Q1. In each observed cell, replace PENDING with
one result per queue state. Evidence is a capture number or a row count. Keep
private captures out of GitHub.

"Same" means the code predicts no difference from Safari. It still needs its own observation.

### 1. Offline before expiry

Sign in online. Go offline. Within 3 minutes open a new receipt, then close the app from the app switcher and reopen it.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | Available before and after reopening | PENDING | PENDING | Same | PENDING | PENDING |
| Visible | Stored history. Sync issue is possible because the download fails | PENDING | PENDING | Same | PENDING | PENDING |
| Pending work | Q0 none. Q1 and Q2 kept | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | None while offline | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | None | PENDING | PENDING | Same | PENDING | PENDING |

### 2. Expiry while the app stays open

Go offline with the app open and a receipt form partly filled. Wait 6 minutes with the screen on. Repeat with the phone locked, then unlock it. For Q1 and Q2, save the receipt.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | Available. The open form is kept unless iOS discards the page | PENDING | PENDING | Same. Discarding may differ | PENDING | PENDING |
| Visible | App and history, no sign-in screen | PENDING | PENDING | Same | PENDING | PENDING |
| Pending work | Kept. The new receipt joins the queue | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | Fails offline and starts a retry delay | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | None | PENDING | PENDING | Same | PENDING | PENDING |

### 3. Reopen offline after expiry

Go offline. Wait 6 minutes. Close the app from the app switcher and reopen it, still offline. Time the spinner. Repeat by leaving the app for several hours without closing it.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | **Not available.** Spinner for up to about 26 seconds, then the sign-in screen. Signing in fails offline. An unsaved form is lost | PENDING | PENDING | Same | Q0: Not available. Spinner, duration not recorded, then the sign-in screen. Q1, Q2: PENDING | Q0: owner report, live app. Q1, Q2: PENDING |
| Visible | No records. Nothing says that data is kept | PENDING | PENDING | Same | Q0: Sign-in screen. Q1, Q2: PENDING | Q0: owner report, live app. Q1, Q2: PENDING |
| Pending work | Kept but not mentioned | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | None | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | None | PENDING | PENDING | Same | PENDING | PENDING |

### 4. Reconnect with the app open

Continue from case 2. Reconnect and leave the app in front for 3 minutes. Then switch to another app and back.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | Available throughout, no password | PENDING | PENDING | Same | PENDING | PENDING |
| Visible | App and history. An upload may be shown as delayed or pending | PENDING | PENDING | Same | PENDING | PENDING |
| Pending work | Kept until the server accepts it | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | May not start in the first 3 minutes. Starts on return if the delay has passed. A `401` means that an upload was tried before the token was renewed, which adds a delay. For Q2, A's receipt is not sent | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | One remote row per receipt ID | PENDING | PENDING | Same | PENDING | PENDING |

### 5. Reconnect on the sign-in screen

Continue from case 3. Reconnect. Do not type anything. Time how long the sign-in screen stays.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | Returns without a password, in about 60 seconds and at most about 2 minutes | PENDING | PENDING | Same | Q0: Unresolved. No return observed on the screen, time not recorded. Opened later without a password, see [correction](#correction-from-the-server-logs). Q1, Q2: PENDING | Q0: owner report and server logs, live app. Q1, Q2: PENDING |
| Visible | Sign-in screen, then the app with stored history | PENDING | PENDING | Same | PENDING | PENDING |
| Pending work | Kept | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | Download, then upload of changes that are ready | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | One remote row per receipt ID | PENDING | PENDING | Same | PENDING | PENDING |

### 6. Refresh refused, same owner returns

End A's sign-in from the server. With Q1, go offline first and save the receipt. Wait 6 minutes, reconnect and wait for the sign-in screen. Record the signals, then sign in as A.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | Not available until A signs in. An open form is closed and its unsaved values are lost | PENDING | PENDING | Same | PENDING | PENDING |
| Visible | Sign-in screen without records. A's history returns after sign-in | PENDING | PENDING | Same | PENDING | PENDING |
| Pending work | Q1 kept through the sign-in screen and afterwards | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | Starts after sign-in for changes whose retry delay has passed | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | One remote row per receipt ID | PENDING | PENDING | Same | PENDING | PENDING |

### 7. Explicit sign-out

Choose **Sign Out** offline before expiry, offline after expiry with the app still open, and online. Run Q0 online last, because it clears local data.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | Stays available except after Q0 online | PENDING | PENDING | Same | PENDING | PENDING |
| Visible | Q0 offline before expiry: Sign-out failed. Q1 before expiry, or online while still queued: You have unsynced changes. Any queue after expiry offline, and Q2: Unable to check your changes | PENDING | PENDING | Same | PENDING | PENDING |
| Pending work | Q1 and Q2 kept. Q0 online clears all six tables | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | Not started by a blocked sign-out | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | None | PENDING | PENDING | Same | PENDING | PENDING |

### 8. A different owner signs in

Prepare A with Q1. Repeat with a new provider, tariff and receipt saved offline. End A's sign-in as in case 6. On the sign-in screen, sign in as B. Save one receipt as B. Try **Sign Out**. Then end B's sign-in from the server and sign in as A.

| | Safari expected | Safari observed | Safari evidence | PWA expected | PWA observed | PWA evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Entry | Available to B, for B's records | PENDING | PENDING | Same | PENDING | PENDING |
| Visible | B sees only B's records and Unable to check uploads. B's sign-out is blocked | PENDING | PENDING | Same | PENDING | PENDING |
| Pending work | A's changes stay on the phone and return with A | PENDING | PENDING | Same | PENDING | PENDING |
| Replay | None of A's changes is sent as B, and their retry details do not change. B's receipt uploads without waiting for them. A's changes upload after A signs in, once any retry delay has passed | PENDING | PENDING | Same | PENDING | PENDING |
| Duplicates, disclosure | No remote row of A's created by B. One remote row per receipt ID after A returns | PENDING | PENDING | Same | PENDING | PENDING |

## Where the expected results come from

A temporary test ran the real app shell, sync engine and `@supabase/auth-js`
2.120.0 in jsdom with a simulated network and clock. It was removed afterwards.
It exercised these points:

- An open page kept the app available after offline expiry.
- A start with an expired token showed a spinner for about 26 seconds, then the
  sign-in screen. The stored sign-in and the queue were kept.
- After reconnecting there, the app came back without a password after about 60 seconds.
- An upload that had failed offline stayed queued after an open page reconnected
  and renewed its token. It was sent when the page became visible again.
- A refused refresh removed the stored sign-in and kept the queue.
- With B signed in while A's provider was queued, B could not sign out. The run
  also sent that provider with B's credentials. `8af6cf5` has since fixed this,
  and the run was not repeated. The replay expected in case 8 is read from the
  code and its tests.

Everything else is read from the code. The simulation cannot show iOS suspending
or discarding a page, real network changes, service worker startup or Web Locks
in Safari. It used an empty remote history and put one provider in the queue
directly. No receipt was saved through the form.

Sources: [authentication](../architecture/authentication.md),
[offline sync](../architecture/offline-sync.md),
[ADR 013](../adr/013-local-data-ownership-and-safe-sign-out.md).

## Decisions for the owner

These feed the trusted-device decision in
[the recovery map](https://github.com/mbrit1/ev-analytics/issues/425).
No answer is assumed for a decision without one.

1. **Interruption at the charger.** If the app reopens offline after expiry, is a
   sign-in screen that cannot be used acceptable? It conflicts with the rule that
   data entry stays available offline.
   **Answered by the owner on 2027-01-01: not acceptable.** No fix is built.
2. **Device trust.** If not, what makes this phone trusted enough to open without
   a verified sign-in, and for how long? Should it show history or only accept a
   new receipt?
   **Answered by the owner on 2027-01-01:** an earlier sign-in on this phone is
   enough, with no extra unlock step, for 30 days counted from the last
   successful server check. Offline, show the last 5 sessions and hide
   analytics. All data stays stored on the phone.
3. **Confirmed end of sign-in.** Once the server refuses the refresh, should entry
   stay blocked until the password is entered, even if that loses an open form?
   **Answered by the owner on 2027-01-01:** let the driver finish and save an
   open form on the phone first, then ask for the password.
4. **Waiting.** Are about 26 seconds of spinner, and about a minute on the
   sign-in screen after reconnecting, acceptable without an explanation?
   **Answered by the owner on 2027-01-01:** keep the sign-in check before the
   app opens, and say why it is taking time.
5. **Upload after reconnect.** May a saved receipt wait until the driver returns to
   the app or chooses **Retry sync**?
   **Answered by the owner on 2027-01-01:** yes. Keep the current behavior.
6. **Another owner on this phone.** Should B be able to sign in while A's changes
   are still queued? B then sees a warning and cannot sign out.
   **Answered by the owner on 2027-01-01:** leave it as it is. The owner accepts
   that the other account cannot sign out on this phone while the first owner's
   changes are queued. It gets out only if its sign-in ends from elsewhere, for
   example by signing out on another device. Sign-out stays unchanged.

## Completion

- [x] Every observed cell is filled, or the owner has accepted the gap by name.
- [x] iOS version, app commit and dates are recorded, or the gap is accepted. The
      live app run has its iOS version and dates, but no verified app commit.
- [x] The decisions above are answered or moved to their own issues.

**Gaps accepted by the owner on 2027-01-01.** They stay PENDING and are not
evidence:

- Safari, every case.
- Installed PWA, cases 1, 2, 4, 6, 7 and 8.
- Installed PWA, cases 3 and 5 with unsent changes, so their survival on the
  phone is unobserved. With an empty queue, the other unfilled rows and the
  long-idle variant of case 3.
- The app commit, both wait durations and why the password was needed after
  reconnecting. The [correction](#correction-from-the-server-logs) was added
  after this acceptance.

With these gaps accepted, #426 can be closed. Removing the test project,
install or profile is a separate step that needs its own authorization.
