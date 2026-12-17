# NabeesMail

Disposable tempmail running 100% on Cloudflare's free tier — no third-party mail provider.

**Live:** https://mail.nabeestech.com

- Inboxes on `nabeestech.com` + `nabees.online` (custom names or random)
- Live inbox auto-refresh (5s), per-address tabs, HTML mail rendered sandboxed
- Public API, CORS open, no keys
- Mail auto-deletes after 24h (hourly cron)

## Architecture

One Worker (`worker.mjs`) with three surfaces:

1. `email()` handler — receives all mail via Email Routing catch-all on both zones, parses MIME (text + HTML), stores in D1
2. `fetch()` handler — the API + the embedded dark edge-light UI
3. `scheduled()` handler — hourly cleanup of >24h mail

Storage: D1 database `nabeesmail` (`inboxes`, `messages` tables).

## API

Base: `https://mail.nabeestech.com`

```
POST /api/new                      {"domain":"nabees.online","name":"cool-name"}
                                   → {"ok":true,"addr":"cool-name@nabees.online"}
                                   (name optional; 409 if taken; 3-30 chars a-z0-9._-)

GET  /api/inbox/{addr}/messages    → {"ok":true,"messages":[{id,from_hdr,subject,received}]}
GET  /api/msg/{id}                 → {"ok":true,"message":{from_hdr,subject,text,html,received}}
```

## Deploy

```
npx wrangler deploy        # needs CLOUDFLARE_API_TOKEN with Workers Scripts Edit + D1 Edit
```

GitHub Actions auto-deploys `main` (see `.github/workflows/deploy.yml`, secret `CLOUDFLARE_API_TOKEN`).

## One-time provisioning (already done)

- DNS: `AAAA mail.nabeestech.com 100::` proxied
- Worker route: `mail.nabeestech.com/*` → `nabeesmail`
- Email Routing enabled on both zones, MX → route1-3.mx.cloudflare.net, SPF → `v=spf1 include:_spf.mx.cloudflare.net ~all`
- Catch-all rules on both zones → action `worker: nabeesmail`
