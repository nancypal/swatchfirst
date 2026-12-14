# Swatch First

Randomized Ravelry project preview for any pattern.

Search for a knitting or crochet pattern (or click one of the popular examples) and log in with your Ravelry account to see 8 random finished-project photos (6 on a phone), so you can get a feel for how a pattern looks on different people before you cast on. Hit refresh for more.

**Live site:** https://swatchfirst.com/

## Built with

A [Cloudflare Worker](https://developers.cloudflare.com/workers/) (`src/worker.js`) that serves the page from `public/` and proxies the [Ravelry API](https://www.ravelry.com/api).

## Running locally

1. `npm install`
2. Create `.dev.vars` with your Ravelry read-only API credentials, plus an OAuth 2.0 app for login (redirect URL `https://localhost:8787/auth/callback`):
   ```
   RAVELRY_USER=...
   RAVELRY_PASSWORD=...
   RAVELRY_CLIENT_ID=...
   RAVELRY_CLIENT_SECRET=...
   ```
3. `npm run dev` and open https://localhost:8787 (the browser warns about the self-signed certificate; that's expected)

## Deploying

`npm run deploy`. Production credentials are Worker secrets (`npx wrangler secret put RAVELRY_USER`, same for the other three). Login sessions are stored in the `SESSIONS` KV namespace.
