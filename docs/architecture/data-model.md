# Data model

[Architecture overview](../architecture.md)

The canonical local model and Dexie versions live in [`src/infra/db/db.ts`](../../src/infra/db/db.ts). The canonical clean-import remote schema, constraints, indexes, foreign keys, and RLS policies live in [`supabase/schema.sql`](../../supabase/schema.sql). Do not duplicate those complete definitions in documentation.

| Concept | Local Dexie | Remote Supabase | Important behavior |
| --- | --- | --- | --- |
| Provider | `providers` | `providers` | User-owned, unique active name, soft-deleted; names are trimmed and nonblank, at most 120 Unicode characters, and contain no control characters. The contract is enforced before local persistence and by Supabase. |
| Charging plan version | `charging_plans` | `charging_plans` | Half-open date-bounded pricing version; non-deleted same-name versions cannot overlap, and at most one non-deleted positive monthly-fee version can be active at a time per user/provider |
| Provider plan selection | `provider_plan_selections` | `provider_plan_selections` | Validity history with a price snapshot; replayed by the outbox but not initially hydrated |
| Charging session | `sessions` | `charging_sessions` | Plan session linked to a saved provider and plan, or unlinked ad-hoc session with billing-provider, optional CPO, and price snapshots |
| Pending mutation | `sync_outbox` | None | Local-only durable replay queue with action, payload, timestamps, retry metadata, and error state |

Shared UUIDs identify the same domain rows locally and remotely. Supabase RLS restricts every remote domain table to `auth.uid() = user_id`, as recorded in [ADR 004](../adr/004-supabase-auth-and-rls.md).

Charging sessions use a mode-discriminated identity contract. Plan sessions require a saved `provider_id` and `tariff_plan_id` and cannot carry ad-hoc pricing. Ad-hoc sessions require `provider_id`, `tariff_plan_id`, and `plan_selection_id` to be null; their nonblank `provider_name_snapshot` is the billing provider, while `ad_hoc_pricing.cpoName` is optional charging-station-operator context. Saving an ad-hoc session does not create a provider, charging plan, or plan-selection row. The mode/linkage invariant is represented by the local discriminated union, validated during remote hydration, and enforced by Supabase constraints.

Money values, including session totals and per-kWh prices, are integer cents. Energy values are decimal kWh. Timestamps are stored as UTC-capable instants; charging-plan validity uses date values. Optional measurements remain absent when unknown rather than being converted to zero. Session pricing snapshots preserve historical display and calculation inputs even when plans later change or are deleted; see [ADR 006](../adr/006-tariff-snapshots.md).
