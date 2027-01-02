# Infrastructure Runbook

This runbook covers local environment setup, first-time Supabase provisioning, and production deployment for EV Analytics. It is intended for project maintainers with access to the private Supabase and Cloudflare accounts.

## Prerequisites

- Node.js 22.22.2 from the repository `.nvmrc` pin; supported versions are 22.x ≥22.22.2, 24.x ≥24.15.0, and 26+
- npm
- A Supabase account with permission to create and configure a project
- A Cloudflare account with permission to deploy the application

Never commit `.env.local`, Supabase credentials, or Cloudflare credentials.

## Local Development

1. Select the repository's Node.js version and install dependencies:

   ```bash
   nvm use
   npm install
   ```

2. Copy `.env.example` to `.env.local` and provide the Supabase project values:

   ```env
   VITE_SUPABASE_URL=your-project-url
   VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
   ```

3. Start the development server:

   ```bash
   npm run dev
   ```

4. Before handing off changes, run the standard verification gate:

   ```bash
   npm run lint && npm run test -- --run && npm run build
   ```

### Mock development

Run the Vite development server with explicit mock mode:

```bash
VITE_ENABLE_MOCKS=true npm run dev
```

Mock mode is enabled only when both Vite's `DEV` flag and
`VITE_ENABLE_MOCKS=true` are present. It supplies seeded authentication and
data without a live backend. Generic REST `POST` writes receive a success
acknowledgement but do not persist changes in the mock backend; the app still
uses its real Dexie database and outbox for local writes and replay.

Mock mode starts signed in. After signing out, any valid email address and a
password of at least six characters sign the mock user in again; so does a
reload.

Mock responses are produced inside the page by wrapping `fetch`, so mock mode
needs no service worker and also runs in embedded browsers that cannot register
one. Mocked requests never reach the network and do not appear in the browser's
Network panel.

The seeded analytics scenarios are `ready`, `empty`, `missing-history`, and
`overlap`. Select one with `VITE_MOCK_ANALYTICS_SCENARIO` when starting Vite.
Before switching fixtures, clear `EVAnalyticsDB` only on a dedicated mock-mode
origin; this deletes local writes stored for that origin. Hydration upserts
returned rows and does not remove rows omitted by a fixture.

To inspect the session form's values, validation errors and dirty fields, opt
in to the React Hook Form inspector:

```bash
VITE_ENABLE_MOCKS=true VITE_ENABLE_FORM_DEVTOOLS=true npm run dev
```

Open a new or saved session and select **Show dev panel** near the bottom left.
You can drag the button elsewhere.
To disable it, restart Vite without `VITE_ENABLE_FORM_DEVTOOLS` and remove it
from `.env.local` if you set it there. Only the exact value `true` enables it,
and only in mock mode. Use it with synthetic data on a dedicated mock-mode
origin, because it shows every form value on screen. It keeps its own panel
position in that origin's `localStorage`, not form values. Production builds do
not contain it.

Normal development startup unregisters service workers registered for that
origin and may reload the page once. Use `npm run preview` or a deployment to
check the production PWA worker. Mock mode is not enabled in preview or
production builds.

## Validate a disposable local backend

This opt-in command validates the **`baseline-crud-v1`** contract against a SQL
schema from an explicit local Git revision. It uses real local Auth, JWT,
PostgREST, RLS and direct database isolation checks, plus read-only database MCP
discovery and metadata on both backends. It runs two complete
create/verify/destroy rounds with identical extracted SQL.

Prerequisites are macOS arm64 (macOS 14 or later), a supported Node.js version,
Git, `psql`, `curl`, `tar`, and `shasum`. Only Supabase CLI **2.120.0**, the
official `supabase_darwin_arm64.tar.gz` archive with SHA-256
`3b8546cc61aeabab6fd1f68edc7f664ebdfa96bdd6a9b18d8d612708f430ae28`, and the
explicit native runtime are supported. Docker, Podman and hosted projects are
outside this procedure. The CLI and native artifacts are downloaded into
private temporary directories; no global CLI install is required.
The verified native artifacts selected by this CLI pin are PostgreSQL
`17.11.0.004-r1`, Auth `v2.197.0-r0`, PostgREST `v16.4-r0`, pg-meta
`v0.100.0-r0`, and Studio `2026.10.05-sha-94b8b06-r0`. The local MCP server
reports `0.12.0`. These pins do not imply container isolation.

From the runner checkout:

```bash
npm run backend:validate -- --schema-ref daa07b0 --contract baseline-crud-v1
```

Replace `daa07b0` with another locally available commit, tag or branch.
`--schema-ref` and `--contract` are mandatory. The optional
`--schema-path supabase/schema.sql` selects a regular, repository-relative SQL
file at that revision. Unknown flags, duplicate arguments, unsupported
contracts, invalid revisions, missing/empty schema files, symlinks, and psql
metacommand lines fail before any download or service startup. Git resolves the
revision once to its full commit ID; `git show` reads that commit's SQL without
checking out its code or executing target-revision scripts. The selected SQL is
trusted schema input, not a sandbox for arbitrary SQL from an untrusted source.

The runner emits the selected commit, schema path, SHA-256 and contract before
startup. Success records also include the checked CLI pin/archive digest,
native runtime, host/Node/psql versions and validated PostgreSQL/MCP versions,
then each round's verification and destruction result. The final lifecycle
record preserves the provenance and exit status even when a round fails.
Redirect the command output to a local report if retained evidence is needed.
Never publish raw status documents, private logs, credentials or local recovery
paths. Failed early argument/revision selection emits an error and nonzero exit
without claiming that services ran.

The baseline contract requires direct owner CRUD on `providers`,
`charging_plans`, `provider_plan_selections`, and `charging_sessions`, anonymous
and cross-user denial, and named owner-scoped foreign-key violations. The current
runner reuses `scripts/verify-rls-live.mjs` and the two-stack isolation harness.
A schema that imports but disallows direct selection writes fails this contract;
there is no automatic switch to selection RPCs, weaker assertions, or another
contract. A future contract needs a separate explicit implementation. Commit
`daa07b0` and runner baseline `afc3e23` contain byte-identical canonical schema;
checking both establishes revision selection, not different-schema coverage.

All API, database and MCP endpoints must use literal loopback IPs and explicit
ports. API/database ports differ across both stacks; MCP may share its own
stack's API port but cannot collide with the other stack or a database. Each
round creates its own empty work directories and dedicated `SUPABASE_HOME`,
with public signup disabled and only synthetic `example.test` users. HTTP
requests have deadlines and reject redirects. Both databases receive the same
staged schema with a digest check before import. The isolation marker must be
present only in backend A by both authenticated REST and direct database reads.
MCP exposes exactly the four database tools and its metadata query must confirm
the four baseline tables; HTTP, JSON-RPC, tool and invalid-result errors fail.

To reuse an already downloaded official archive, set
`SUPABASE_LOCAL_CLI_ARCHIVE` to its local path before running the same command.
The copied archive must still match the exact checksum and report CLI 2.120.0;
this variable never permits a different executable or pin. Fresh native runtime
homes may download their service artifacts in each round.

### Local backend cleanup and recovery

The wrapper sources `scripts/supabase-stack-experiment-cleanup.sh` and installs
EXIT/INT/TERM traps before allocation. It records private directory identities,
uses exclusive generated configs, stops and destroys every owned stack, and
requires an empty stack list in that round's home before reporting destruction
success. It removes only owned resources after identity checks. It never lists
the global home or modifies either the runner checkout or a schema checkout.
The original failure status survives cleanup; cleanup failures also return
nonzero. A partial start triggers ID recovery only from the dedicated home.
CLI startup has a ten-minute deadline; status, recovery/list, stop and destroy
calls each have a one-minute deadline. A stalled cleanup call fails, retains
private recovery files and allows the remaining cleanup calls to continue.
Terminating a CLI command does not establish that its services stopped; verify
the dedicated home's stack list during recovery.

If stop, destroy, final-list or ownership validation fails, cleanup retains the
private runtime/tools directories and prints their recovery locations locally.
Inspect that home's list with the verified pinned CLI. Confirm each ID belongs
to the failed run before acting:

```bash
RECOVERY_HOME='<reported dedicated home>'
RECOVERY_TOOLS='<reported owned tools directory>'
RECOVERY_CLI="$RECOVERY_TOOLS/supabase"
SUPABASE_HOME="$RECOVERY_HOME" SUPABASE_EXPERIMENTAL_STACK=1 \
  "$RECOVERY_CLI" stack list --output-format json
CONFIRMED_ID='<verified run-owned ID>'
SUPABASE_HOME="$RECOVERY_HOME" SUPABASE_EXPERIMENTAL_STACK=1 \
  "$RECOVERY_CLI" stack stop --stack-id "$CONFIRMED_ID"
SUPABASE_HOME="$RECOVERY_HOME" SUPABASE_EXPERIMENTAL_STACK=1 \
  "$RECOVERY_CLI" stack destroy --stack-id "$CONFIRMED_ID" --yes
```

If ownership changed, do not execute a CLI from that path; use a separately
checksum-verified pinned copy with the reported dedicated home. Recovery accepts
only the pinned CLI's direct array of `{id}` entries or `{stacks:[{id}]}` envelope;
unknown output fails closed. Keep recovery paths local.
After the dedicated list is empty, remove retained directories only after
confirming they are still the original run-owned paths. Retain evidence if
ownership or cleanup remains uncertain.

This procedure supplies native local backend evidence. Native stacks share the
host and provide weaker isolation than containers. Passing does not establish
managed Supabase behavior, physical-device/offline replay, selection-history
RPCs or production readiness. Historical experiment results are preserved in
[the experiment report](./experiments/supabase-local-stack.md#results).

## Provision Supabase

Use a new or empty Supabase project for the clean import path below. `supabase/schema.sql` is the canonical remote schema, not an incremental migration.

1. Create the Supabase project.
2. In **Authentication > Providers > Email**, disable public user signup. The application is private and does not expose a registration flow.
3. Open the SQL Editor and run `supabase/schema.sql` as one execution.
4. Verify that these tables exist:
   - `providers`
   - `charging_plans`
   - `provider_plan_selections`
   - `charging_sessions`
5. Verify that RLS is enabled on all four tables and that their policies restrict access with `auth.uid() = user_id`.
6. Verify that `authenticated` has explicit `SELECT`, `INSERT`, `UPDATE`, and `DELETE` table grants on each table:

   ```sql
   SELECT grantee, table_name, privilege_type
   FROM information_schema.role_table_grants
   WHERE table_schema = 'public'
     AND table_name IN (
       'providers', 'charging_plans',
       'provider_plan_selections', 'charging_sessions'
     )
     AND grantee IN ('authenticated', 'anon', 'service_role')
   ORDER BY table_name, grantee, privilege_type;
   ```

   Require all four CRUD privileges for `authenticated` on each table. This canonical schema does not add grants for `anon` or `service_role`, but it also does not revoke grants that may already exist from project defaults or opt-in configuration; any such grants are outside this change. Anonymous rows remain denied by RLS. RLS policies still determine which rows authenticated users can access. If an authenticated grant is missing in a cleanly provisioned project, apply the corresponding individual `GRANT` statement from the canonical schema as the project owner.
7. In **Authentication > Users**, create the application user manually.
8. Copy the project URL and publishable key from the Supabase project settings into the local or deployment environment.

Do not run `supabase/seed.sql` in production. It is development-only fixture data and requires an existing authenticated user.

## Validate Supabase Access

After configuring `.env.local`:

1. Start the application with `npm run dev`.
2. Sign in with the manually created user.
3. Confirm that the initial application data loads.
4. Create or edit a record, then confirm that it appears locally and eventually reaches Supabase after synchronization.
5. Confirm in Supabase that the stored row uses the authenticated user's ID.

If sign-in works but data access fails, check RLS and the row's `user_id` before changing application code.

### Verify RLS authorization boundaries

Run the RLS verifier only against a disposable Supabase test project. It creates and removes probes for two test users and must never be aimed at production. After supplying the listed environment variables through a trusted shell or secret manager, run:

```bash
node scripts/verify-rls-live.mjs
```

The verifier uses `SUPABASE_URL`, one publishable/anon key (`SUPABASE_KEY`, `SUPABASE_ANON_KEY`, or `VITE_SUPABASE_PUBLISHABLE_KEY`), plus `RLS_USER1_EMAIL`, `RLS_USER1_PASSWORD`, `RLS_USER2_EMAIL`, and `RLS_USER2_PASSWORD`. It checks owner CRUD, anonymous and cross-user denial, spoofed ownership, and ownership-scoped foreign keys for all domain tables. It cannot prove the policies deployed to a different project; run it separately against each disposable deployment under review.

For anonymous reads, the verifier accepts an HTTP 401, an HTTP 403 whose JSON
`code` is `42501`, or an HTTP 200 empty array. An anonymous `42501` is expected
when `anon` has no table grant: the canonical schema grants CRUD to
`authenticated`, and RLS denies anonymous rows. If an authenticated operation
returns `42501`, check the authenticated table grants and deployed RLS policies.
Other 403 responses are not treated as successful RLS denial and should be
diagnosed from their error code and the deployed grants and policies.

## Production Active-Tariff Preflight (Read Only)

This section is an audit procedure, not a migration. Do not claim production is
clean without running these read-only queries in the intended project and
reviewing their result. Never run `scripts/verify-rls-live.mjs` against
production: it creates and removes test data.

Before a separately approved paid-tariff constraint rollout, run both audits
with a suitably authorized read-only connection. No automatic repair is
approved. Any data repair requires separate approval, after which both audits
must be rerun before a separately approved constraint rollout. The checked-in
`supabase/schema.sql` remains a clean baseline, not an incremental migration
for an existing project.

### 1. Overlapping active positive-fee charging plans

This query uses the generated half-open `valid_period` and an ordered pair of
UUIDs so every conflicting pair appears once, deterministically.

```sql
SELECT
  earlier.user_id,
  earlier.provider_id,
  earlier.id AS earlier_plan_id,
  earlier.name AS earlier_plan_name,
  earlier.monthly_base_fee AS earlier_monthly_base_fee,
  earlier.valid_period AS earlier_valid_period,
  later.id AS later_plan_id,
  later.name AS later_plan_name,
  later.monthly_base_fee AS later_monthly_base_fee,
  later.valid_period AS later_valid_period
FROM public.charging_plans AS earlier
JOIN public.charging_plans AS later
  ON later.user_id = earlier.user_id
  AND later.provider_id = earlier.provider_id
  AND earlier.id < later.id
  AND later.valid_period && earlier.valid_period
WHERE earlier.deleted_at IS NULL
  AND later.deleted_at IS NULL
  AND earlier.monthly_base_fee > 0
  AND later.monthly_base_fee > 0
ORDER BY earlier.user_id, earlier.provider_id, earlier.id, later.id;
```

### 2. Ad-hoc sessions that exactly match an applicable saved tariff (heuristic)

This heuristic identifies active ad-hoc sessions whose billing-provider
snapshot, after trimming and case-folding, exactly matches a non-deleted
same-user provider with any non-deleted plan containing the session's UTC date.
It is an audit lead, not proof that a historical ad-hoc receipt was incorrect.

```sql
SELECT
  session.id AS session_id,
  session.user_id,
  session.session_timestamp,
  (session.session_timestamp AT TIME ZONE 'UTC')::date AS session_utc_date,
  session.provider_name_snapshot,
  provider.id AS matched_provider_id,
  provider.name AS matched_provider_name
FROM public.charging_sessions AS session
JOIN public.providers AS provider
  ON provider.user_id = session.user_id
  AND provider.deleted_at IS NULL
  AND lower(trim(provider.name)) = lower(trim(session.provider_name_snapshot))
WHERE session.deleted_at IS NULL
  AND session.session_mode = 'ad_hoc'
  AND EXISTS (
    SELECT 1
    FROM public.charging_plans AS plan
    WHERE plan.user_id = session.user_id
      AND plan.provider_id = provider.id
      AND plan.deleted_at IS NULL
      AND plan.valid_period @> (session.session_timestamp AT TIME ZONE 'UTC')::date
  )
ORDER BY session.user_id, session.session_timestamp, session.id;
```

### Inspect deployed constraints

Inspect the deployed `charging_plans` constraints before planning a rollout:

```sql
SELECT
  constraint_name,
  pg_get_constraintdef(constraint_oid) AS definition
FROM (
  SELECT conname AS constraint_name, oid AS constraint_oid
  FROM pg_constraint
  WHERE conrelid = 'public.charging_plans'::regclass
  ORDER BY conname
) AS constraints;
```

### Reviewed constraint example — DO NOT RUN without approval

The following is a reviewed target shape for a separately approved migration
after the audits are clean and the existing constraint names have been
inspected. It changes production schema and can fail or lock while validating
existing data; do not run it without explicit approval and a migration plan.

```sql
ALTER TABLE public.charging_plans
  ADD CONSTRAINT charging_plans_no_overlapping_paid_provider_versions
  EXCLUDE USING gist (
    user_id WITH =,
    provider_id WITH =,
    valid_period WITH &&
  )
  WHERE (deleted_at IS NULL AND monthly_base_fee > 0);
```

## Production Provider-Name Index Rollout

`supabase/schema.sql` is a clean-import baseline. Do not run it against an
existing project. The checked-in SQL and this procedure are not authorization
to change production; production execution requires separate explicit
authorization.

### 1. Read-only aggregate preflight

Immediately before a separately authorized rollout, run this query with a
suitably authorized read-only connection. It returns counts only. If any count
is non-zero, stop: do not run the replacement DDL. Prepare a separately
reviewed data-repair plan, complete it under its own authorization, and rerun
this preflight.

```sql
WITH active_providers AS (
  SELECT user_id, name
  FROM public.providers
  WHERE deleted_at IS NULL
),
normalized_duplicates AS (
  SELECT user_id, lower(btrim(name)) AS normalized_name
  FROM active_providers
  GROUP BY user_id, lower(btrim(name))
  HAVING COUNT(*) > 1
)
SELECT
  COUNT(*) FILTER (WHERE name <> btrim(name))
    AS names_with_surrounding_whitespace,
  COUNT(*) FILTER (WHERE btrim(name) = '')
    AS names_blank_after_trim,
  (SELECT COUNT(*) FROM normalized_duplicates)
    AS normalized_duplicate_groups
FROM active_providers;
```

### 2. Reviewed transactional replacement DDL — DO NOT RUN without separate authorization

Run this reviewed incremental replacement only after the aggregate preflight
returns zero for every count and a production change is separately authorized.
It creates the stronger index before dropping the old one, then restores the
canonical final name in the same transaction. If any statement fails, stop and
investigate; do not attempt an ad-hoc repair or rerun individual statements.

```sql
BEGIN;

CREATE UNIQUE INDEX providers_user_name_active_unique_replacement
  ON public.providers(user_id, lower(btrim(name)))
  WHERE deleted_at IS NULL;

DROP INDEX public.providers_user_name_active_unique;

ALTER INDEX public.providers_user_name_active_unique_replacement
  RENAME TO providers_user_name_active_unique;

COMMIT;
```

### 3. Read-only postflight

After the authorized transaction commits, run both read-only checks in the
target project. The first must return the exact active-provider index
definition below; the second must return zero. If either result differs, stop
and prepare a separately reviewed repair plan before any further schema work.

```sql
SELECT pg_get_indexdef('public.providers_user_name_active_unique'::regclass);
```

Expected definition:

```sql
CREATE UNIQUE INDEX providers_user_name_active_unique
  ON public.providers USING btree (user_id, lower(btrim(name)))
  WHERE (deleted_at IS NULL)
```

```sql
SELECT COUNT(*) AS normalized_duplicate_groups
FROM (
  SELECT user_id, lower(btrim(name)) AS normalized_name
  FROM public.providers
  WHERE deleted_at IS NULL
  GROUP BY user_id, lower(btrim(name))
  HAVING COUNT(*) > 1
) AS normalized_duplicates;
```

## Production Provider-Name Validation-Constraint Rollout

This is a separate follow-up from the provider-name index rollout above.
`supabase/schema.sql` is a clean-import baseline. The procedure below is
reusable reviewed operational guidance, not authorization; checked-in schema
and procedure text does not prove the current deployed state. Before any
rollout or verification, inspect the live named constraint and current table
state. Each production mutation requires separately scoped explicit
authorization.

### 1. Read-only all-row preflight

Run both queries with a suitably authorized read-only connection immediately
before a separately authorized rollout. The aggregate query deliberately checks
all `public.providers` rows, including soft-deleted rows, because PostgreSQL
validates a table constraint against every row. If any count is non-zero, or if
the named constraint already exists, stop for review; do not run the DDL or an
ad-hoc repair.

```sql
SELECT
  COUNT(*) FILTER (WHERE name !~ '[^[:space:]]')
    AS names_blank_or_whitespace_only,
  COUNT(*) FILTER (WHERE name ~ '^[[:space:]]|[[:space:]]$')
    AS names_with_edge_whitespace,
  COUNT(*) FILTER (WHERE char_length(name) > 120)
    AS names_over_120_characters,
  COUNT(*) FILTER (WHERE name ~ '[[:cntrl:]]')
    AS names_with_control_characters
FROM public.providers;
```

```sql
SELECT convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.providers'::regclass
  AND conname = 'providers_name_contract_check';
```

Expected result: all aggregate counts are zero, and the constraint query
returns zero rows. Any other result requires review before proceeding.

### 2. Reviewed validation-constraint DDL — DO NOT RUN without separate authorization

Run this only after the all-row preflight is clean and an explicit production
change is authorized. It does not modify or rerun the already-deployed unique
index. Run the following statements in order as separate autocommit
transactions: adding the `NOT VALID` constraint is metadata work, and
validation scans the table afterwards. Set the bounded lock timeout in the
same session immediately before the metadata ALTER; if it cannot acquire its
lock within five seconds, stop for review rather than retrying ad hoc. Use a
client configured to stop on error; do not continue to a later statement after
any failure.

```sql
SET lock_timeout = '5s';

ALTER TABLE public.providers
  ADD CONSTRAINT providers_name_contract_check
  CHECK (
    name ~ '[^[:space:]]'
    AND name !~ '^[[:space:]]|[[:space:]]$'
    AND char_length(name) <= 120
    AND name !~ '[[:cntrl:]]'
  ) NOT VALID;

RESET lock_timeout;
```

After the metadata statement has committed successfully, run validation as its
own autocommit statement:

```sql
ALTER TABLE public.providers
  VALIDATE CONSTRAINT providers_name_contract_check;
```

If validation fails, the constraint remains `NOT VALID`: it still enforces the
contract for new or updated rows, but existing rows have not been fully
validated. Stop and prepare a separately reviewed remediation plan; do not
remove, retry, or alter the constraint ad hoc.

### 3. Read-only postflight

After the validation statement commits, run both queries below. The first
must return one validated constraint whose `pg_get_constraintdef` output
matches the exact CHECK expression in the reviewed DDL; the second must return
zero for every count. Otherwise, stop and prepare a separately reviewed repair
plan before further schema work.

```sql
SELECT convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.providers'::regclass
  AND conname = 'providers_name_contract_check';
```

Expected CHECK expression:

```sql
CHECK (
  name ~ '[^[:space:]]'
  AND name !~ '^[[:space:]]|[[:space:]]$'
  AND char_length(name) <= 120
  AND name !~ '[[:cntrl:]]'
)
```

```sql
SELECT
  COUNT(*) FILTER (WHERE name !~ '[^[:space:]]')
    AS names_blank_or_whitespace_only,
  COUNT(*) FILTER (WHERE name ~ '^[[:space:]]|[[:space:]]$')
    AS names_with_edge_whitespace,
  COUNT(*) FILTER (WHERE char_length(name) > 120)
    AS names_over_120_characters,
  COUNT(*) FILTER (WHERE name ~ '[[:cntrl:]]')
    AS names_with_control_characters
FROM public.providers;
```

## Deploy to Cloudflare

The Cloudflare Vite plugin reads `cloudflare.config.ts` and writes the Worker
bundle and client assets to `.cloudflare/output/v1/workers/default`.
Use the project-local Cloudflare CLI installed by `npm ci`. The previous
Wrangler workflow and any leftover `dist/client` files are obsolete.
`npm run preview` builds and serves the package locally in the Workers runtime.
`npm run deploy` rebuilds it and runs `cf deploy --prebuilt`.

### Automatic deployment with Workers Builds

Cloudflare Workers Builds deploys every push to `main` to production. Its
settings live in the dashboard, not in the repository, under the
`ev-analytics` Worker's **Settings > Build**:

| Setting | Value |
| --- | --- |
| Production branch | `main` |
| Root directory | `/` |
| Build command | `npm run build` |
| Deploy command | `npx cf deploy --prebuilt` |
| Build variables | `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` |

The default deploy command, `npx wrangler deploy`, fails against this build
output. GitHub CI does not run the dashboard commands, so a change to the build
or deploy tooling must update these settings too. After changing a setting or
retrying a build, check in the build log that the expected command ran.

### Manual deployment

1. Authenticate the Cloudflare CLI for the target Cloudflare account:

   ```bash
   npx cf auth login
   npx cf auth whoami
   ```

   Confirm that `whoami` lists the intended account. If it lists several, set
   `CLOUDFLARE_ACCOUNT_ID` to the intended one before deploying. The dry run in
   step 4 does not report the account.

2. Ensure `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` are available to the build, either through `.env.local` on a trusted maintainer machine or through protected CI environment variables.
3. Run the standard verification gate:

   ```bash
   npm run lint && npm run test -- --run && npm run build
   ```

4. Check the packaged Worker without publishing. Confirm that the CLI reports the ASSETS binding and the intended Worker name is `ev-analytics` in the generated `worker.config.json`.

   ```bash
   node scripts/check-worker-assets.mjs
   npx cf deploy --prebuilt --dry-run
   ```

   Deploy only with release approval:

   ```bash
   npm run deploy
   ```

5. Open the deployed URL reported by the Cloudflare CLI and verify:
   - the SPA loads on a direct route and after refresh;
   - authentication succeeds;
   - existing data loads;
   - an offline local write remains available after reload; and
   - the queued write synchronizes after connectivity returns.

### Asset routing and version-skew smoke check

Existing files are served directly by Cloudflare. The Worker serves the app
shell for a missing extensionless page path only on browser GET navigation,
excluding `/assets` and `/icons`. Other misses return 404. Workbox applies
the same exclusions to its offline navigation fallback. The build job checks
that the tariff list, tariff form, and sync engine belong to the static startup
graph and probes the generated deployment with Vite preview in the Workers runtime. To run the HTTP
probe after a local build, use `node scripts/check-worker-assets.mjs`.

Run the browser checks below on an isolated HTTPS test origin using two
production builds and one disposable backend and owner account. Production
builds do not enable developer mock mode. Use a fresh browser profile with
service workers enabled. Do not clear storage on a production origin.
Use a previously supported, forward-compatible build for A and the candidate
for B. If their entry hashes match, set `document.documentElement.dataset.releaseSmoke`
to `A` or `B` in the corresponding disposable checkout’s browser entry and
rebuild. This marker is observable in the inspector and changes the entry hash.
Keep these markers out of release source. Record both entry asset URLs and the
service worker revisions before beginning.

1. Serve A and sign in. Confirm the page is controlled by its service worker
   and record the loaded entry URL. Disconnect the client and save one local
   test change with a unique marker. Verify it appears locally and is queued.
   On desktop, use the existing browser's network request blocking for the
   service worker script URL before reconnecting if needed to keep A open.
   Leave the worker registered and allow ordinary asset and backend requests.
2. Replace A with B at the same origin. Fetch the shell with a command-line
   HTTP client and verify it now references the B entry.
   Reconnect the original client, open Tariffs, start an edit, and verify that
   there is no script-loading error. Confirm the queue drains and exactly one
   remote record for the marked change exists in the disposable backend. Verify
   the original document still has the A entry URL and did not navigate or
   reload during these checks. If it moved to B early, repeat the A-client test.
3. Remove any desktop request block. Allow the normal service worker update
   and reopen or reload the app to verify that B is now controlling a B
   document. Open a direct link copied from a seeded tariff and verify it
   reaches the expected tariff. Confirm the app shell opens while offline.
4. On the physical installed iPhone PWA, start from A on the same isolated
   origin and repeat the normal update and offline/reconnect flow with a
   different unique marker. Record the device, OS, builds, confirmed update,
   offline shell result, queue outcome, and remote record count separately.
   Mark the physical check **pending** if it is not performed.

Record the desktop A-on-B result separately from normal update results. A
fresh B launch or a result from a browser with the service worker disabled
does not establish the A-on-B behavior.

### Recovery rollback constraint

Provider-conflict recovery relies on the Dexie v6 database, cross-runtime
exclusion, replay guards, and local-writer guards. Treat deployment as
forward-only after recovery has been used and repair forward with a new
deployment. A stale pre-v6 bundle is unsupported and may reopen the upgraded
database under Dexie's normal auto-open behavior; blocking it is not guaranteed.
A rollback may disable recovery UI and service while retaining the upgraded
database and safety guards. See [ADR 010 recovery and rollback decision](./adr/010-provider-conflict-reconciliation.md#decision).

### Deployment security headers

The Vite build emits a Cloudflare Workers Static Assets `_headers` file from
[`scripts/security-headers.mjs`](../scripts/security-headers.mjs). This is the
Workers-supported static-asset mechanism, so the policy applies to the root
document and static PWA assets. The Worker returns the shell response from the
asset binding on a page navigation to preserve those headers. The policy sets
a restrictive Content Security Policy with the
build's exact `VITE_SUPABASE_URL` origin in `connect-src`, plus anti-framing,
MIME-sniffing, referrer, and permissions protections. The build requires an
absolute HTTPS Supabase URL for this policy.

HSTS is intentionally not emitted by the repository because its domain scope
and preload suitability must be decided for the deployed Cloudflare hostname(s).
Before enabling it in Cloudflare, verify the target custom-domain and
`workers.dev` exposure policy, HTTPS-only availability, and any subdomain
impact. After deployment, inspect response headers on both `/` and a direct SPA
route to confirm Cloudflare is serving the emitted policy.

## Troubleshooting

### Blocked sign-out

Keep the current browser profile and its site data intact. In private browsing,
keep the tab open. Save any open form before leaving the page. A queued upload
may be the only copy of a change. Never delete queue rows or clear storage to
force logout.

- **Unable to check your changes** — Verify that the expected owner is signed
  in and browser storage is available. An expired session cannot be verified
  offline, so reconnect first. Use **Check again**. An unreadable queue or a
  change of identity cannot safely authorize sign-out.
- **Delayed upload** — Reconnect and wait for the delay to pass. The deadline
  alone does not start synchronization. Returning to the app does. Check again
  and use **Retry sync** when available. A request still respects dependencies and retry delays.
- **Provider conflict** — Reconnect and use **Review provider conflict**. Check
  the proposed provider and affected records before confirming. An older
  untyped failure cannot use this review.
- **Tariff overlap** — Review the affected validity dates in Tariffs. Correct
  them only if the editor permits a valid change. Other terminal failures or a
  missing receipt may require investigation and can keep sign-out blocked.

**Sign-out didn’t finish** on the login screen means that local data may remain
on the device. Sign in and sign out again. Do not clear storage by hand, because
queued changes may exist only there.

After recovery, make a fresh **Sign Out** request. If sync still cannot run,
check [sync exclusion](#sync-exclusion-unavailable). For a disposable offline
test, verify the saved receipt, its pricing snapshot and its queued upload
before and after a blocked attempt and an offline reload. Confirm one upload
after reconnecting and continued sign-in until explicit sign-out. Record browser
and installed-app outcomes separately. In-page mock responses can acknowledge
uploads even without a connection.

### Sync exclusion unavailable

Inspect `navigator.locks` in the affected browser and check the console for
`Sync exclusion is unavailable:`. When the required Web Lock is unavailable,
hydration and outbox replay are skipped; local writes remain queued in Dexie.

### Missing Supabase configuration

The application requires both `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` outside mock mode. Restart the development server after changing `.env.local`.

### Authentication succeeds but queries return no rows

Confirm that the rows belong to the signed-in user and that each table's RLS policies compare `auth.uid()` with `user_id`.

### Schema import fails

The checked-in schema is a clean import baseline. Do not apply it over an existing production schema without reviewing the statements and planning a migration.

### Deployment uses the wrong backend

Vite embeds `VITE_*` variables at build time. Confirm the values available to the build, rebuild, and deploy again.

## Related Documentation

- [README](../README.md): project overview and development commands
- [Contributor guide](../CONTRIBUTING.md): human engineering workflow and conventions
- [Architecture map](./architecture.md) and [offline sync](./architecture/offline-sync.md) for data flow, persistence and recovery limits
- [Coding-agent instructions](../AGENTS.md): durable repository constraints for coding agents
- [ADR 004](./adr/004-supabase-auth-and-rls.md): authentication and RLS decision
- [ADR 005](./adr/005-outbox-sync-strategy.md): offline synchronization decision
