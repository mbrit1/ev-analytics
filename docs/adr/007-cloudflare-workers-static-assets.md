# ADR 007: Cloudflare Workers with Static Assets

## Status

Accepted

## Date

2026-07-03

## Supersedes

[ADR 003: Cloudflare Pages for Hosting](./003-cloudflare-pages.md)

## Context

ADR 003 selected Cloudflare Pages for a static React SPA. The application moved to Workers with Static Assets using the Cloudflare Vite plugin. Version 2 of the plugin replaces the Wrangler configuration with a typed Worker definition and a prebuilt deployment package. The documented Pages workflow no longer describes the deployed system.

The application remains a client-rendered, offline-first SPA. It needs static asset delivery, HTTPS, and SPA route fallback so direct navigation and browser refreshes resolve to the application shell. Supabase continues to provide authentication and remote persistence; no application backend is being moved into the hosting layer by this decision.

## Decision

Deploy EV Analytics to Cloudflare Workers with Static Assets through the Cloudflare CLI.

- Use `@cloudflare/vite-plugin` in `vite.config.ts` for the Cloudflare build integration.
- Keep the Worker configuration in `cloudflare.config.ts`. Vite supplies the client assets directory and generates the deployment package.
- Keep existing files on asset-first routing. On an asset miss, a small Worker serves `index.html` through the assets binding for browser GET navigations to extensionless page paths outside `/assets` and `/icons`. Other misses return HTTP 404. The PWA navigation fallback follows the same path rules.
- Use `npm run preview` for a local Workers preview of the production build and `npm run deploy` for production deployment.
- Provide `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` to the Vite build environment because Vite embeds these public client settings at build time.
- Keep Supabase as the authenticated remote data service and preserve Dexie as the offline-first local data store.

## Rationale

- **Configuration as code:** Hosting behavior and compatibility settings are reviewed with the application instead of being defined only in a provider dashboard.
- **Deployment parity:** Local preview and production deployment use the same Cloudflare Build Output format.
- **SPA routing:** Direct page navigation still resolves to the app shell. A missing versioned script returns HTTP 404 instead of HTML, so the browser and release checks can distinguish a missing asset from a page response. The startup bundle guard keeps the tariff list, tariff form, and sync engine off late-loading paths.
- **Operational simplicity:** The existing npm scripts provide one repeatable build-and-deploy path for this private application.
- **Platform continuity:** The application retains Cloudflare's edge delivery and security capabilities without maintaining a separate Pages configuration.

## Consequences

- Production deployment requires authenticated Cloudflare CLI access to the target Cloudflare account.
- CI or a maintainer machine must make the Vite Supabase variables available before the production build.
- Deployment is explicit through `cf deploy --prebuilt`; Pages-specific Git integration, build settings, and preview behavior are no longer part of the architecture.
- Changes to `cloudflare.config.ts`, the Cloudflare Vite plugin, or deployment scripts are hosting architecture changes and must be reflected in this ADR and `docs/infrastructure-runbook.md`.
- The hosting layer can support Worker capabilities, but adding server-side application behavior requires a separate architectural decision.
