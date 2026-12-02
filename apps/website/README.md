# @kepcup/website

Official marketing site for KepCup. English is the default (`/`). Chinese is at `/zh/`.

**Deploy target: [kepcup.app](https://kepcup.app)** on Cloudflare Workers static assets. The same Worker also serves `www.kepcup.app`, `kepcup.com`, and `www.kepcup.com`.

`kepcup.com` still hosts the existing OAuth client metadata (`/oauth/*`, served by the `kepcup-oauth-cimd` route), `dl.kepcup.com`, and `registry.kepcup.com`. Those Workers stay as they are; the website only takes the `kepcup.com` and `www.kepcup.com` hostnames outside `/oauth/*`.

## Docs

Information architecture and messaging: [docs/official-site-design.md](docs/official-site-design.md).

Constraints that have to stay true in the copy:

- OpenMind supplements open source. Open source is the foundation. Never frame OpenMind as replacing open source. OpenMind is not an in-app Bot feature.
- Product contrast uses Grok Bot, Muse / Dot, and Rakazo / OpenDots only. Do not include OpenCode.
- Slogan — EN: *Feeling like your brain isn't enough? KepCup digital employees can help.* ZH: *感觉脑子不够用？“卡卡”数字员工能帮你？*

`pnpm --filter @kepcup/website build` runs `scripts/check-messaging.mjs` first and fails if those lines disappear.

## Develop

From the repository root (Node.js ≥ 22.19, pnpm 11.22.0). Astro is pinned to 7.3.8 because 7.4 requires Node ≥ 22.22, which is above this repo’s engine range.

```bash
pnpm install
pnpm --filter @kepcup/website dev
```

The dev server prints a local URL. `pnpm --filter @kepcup/website preview` serves the production build.

There is no CMS and no account system.

## Build

```bash
pnpm --filter @kepcup/website build
```

Static files land in `apps/website/dist/`. Astro emits a directory per page (`zh/index.html`, `privacy/index.html`). Wrangler is set to `html_handling: auto-trailing-slash`, so `/zh` redirects to `/zh/`.

## Deploy to kepcup.app

Pengfei deploys from a machine that already has Cloudflare credentials for the account that owns **kepcup.app**. This repository does not deploy the site on its own.

Worker name: `kepcup-website`. Config: `wrangler.jsonc`.

```bash
pnpm --filter @kepcup/website run deploy
```

That builds, then runs `wrangler deploy`. The routes are [custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) on `kepcup.app` and `kepcup.com`. The first deploy creates or updates the DNS record on those zones. `workers.dev` and preview URLs are off, so the site is not also published on a `*.workers.dev` hostname.

`wrangler deploy` reconciles this Worker’s custom domains with `routes` in `wrangler.jsonc`: any hostname attached by hand in the dashboard is removed on the next deploy, so every domain has to be listed there. Today the list is `kepcup.app`, `www.kepcup.app`, `kepcup.com`, `www.kepcup.com`.

Check the package without publishing:

```bash
pnpm --filter @kepcup/website deploy:dry-run
```

A dry run needs the same API credentials as a real deploy. It uploads nothing.

Token: use the account that can see the **kepcup.app** zone. The recipe in [infra/cloudflare/README.md](../../infra/cloudflare/README.md) was written for kepcup.com (`oauth-cimd`, `directory`, `registry`). Reuse that flow, and include kepcup.app in the token’s zone resources. Useful permissions: Account / Workers Scripts Edit, Account Settings Read, Zone / Read, Zone / DNS Edit, Zone / Workers Routes Edit. Run Wrangler through `infra/cloudflare/with-env.sh` if the shell already has a token for a different zone — that script clears `CLOUDFLARE_`* and reads the repo `.env`.

`www.kepcup.app` and `www.kepcup.com` are custom domains of this Worker as well (static assets handle both hostnames; no separate redirect rule is needed). Adding a new domain means adding it to `routes` in `wrangler.jsonc`, not to the dashboard. The `kepcup.com/oauth/*` route belongs to `kepcup-oauth-cimd` and is more specific than the `kepcup.com` custom domain, so it keeps taking precedence.

Docs in the nav point at the `v0.1.1` tree on GitHub (`jooler/kepcup`). Change `src/i18n/links.ts` when the public default branch carries the same docs.

GitHub Discussions should be enabled on the repository. The “looking for OpenMind” section links there.
