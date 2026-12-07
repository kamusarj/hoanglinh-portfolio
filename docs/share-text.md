# Share Text

The portfolio's **Share Text** tab opens `/share/`. Rooms use six-digit codes,
including leading zeroes, and keep the twenty most recent messages. Each message
accepts up to 20,000 UTF-16 code units (the same limit as the textarea).

## Saved rooms and automatic deletion

With Redis connected, rooms and text survive closing every tab, reloading the
site, and new Vercel deployments. A room is automatically deleted after **seven
days without access**. Creating or entering a room, returning to its tab, or
sending text refreshes its TTL to `604800` seconds. Passive background checks
do not refresh it. Hidden tabs stop polling.

All room metadata and messages live in one Redis key, so TTL deletes everything
together. Redis handles expiration; there is no cron job or periodic full-table
scan. Checking an expired room does not recreate it. A random room ID protects
already-open clients from reading or writing a different room if its six-digit
code is later reused. Anyone with a current room's code or link can enter it.

Entering a room fetches the saved text. Visible pages check for new messages
every five seconds. Concurrent sends and TTL updates use atomic Redis Lua
scripts. Leaving a room only leaves the local session; it does not delete saved
text. History remains bounded at twenty messages. Creating, entering and sending
also have per-IP request limits, whose counters have their own short TTLs.

## Enable storage on Vercel

1. Open the `hoanglinh-portfolio` project on Vercel → **Storage** → create or
   connect an **Upstash Redis** database for the Production environment.
2. Ensure one complete pair of server environment variables is present:

   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, or
   - `KV_REST_API_URL` and `KV_REST_API_TOKEN` (Vercel Marketplace names).

3. Redeploy so the API can read the new environment variables. Open
   `/api/rooms?action=status`: `persistent: true` confirms configuration was
   detected. Verify it by creating a room, sending text, closing the tab and
   reopening that room on another device.

These credentials stay on the server. Do not add them to browser JS or Git.
`.env.local` is ignored; `.env.example` contains only empty placeholders.

No npm packages or build command are required. Vercel deploys
`api/rooms.mjs` as a Node.js function alongside the existing static site.

Until storage is configured, the page explicitly shows **Live session** and uses
the previous direct WebRTC mode. It never claims text is saved in this mode;
the creator must keep their tab open. The locally vendored PeerJS client and its
MIT license remain under `js/vendor/` for that fallback. Existing live rooms do
not migrate into Redis automatically.

## Development and checks

```sh
# To use a real hosted database locally, fill in the ignored .env.local file:
cp .env.example .env.local
node --env-file=.env.local scripts/serve.mjs
# Or run without storage to test the direct mode:
node scripts/serve.mjs
```

Open `http://127.0.0.1:8000/share/`. This development server serves the same API
handler as Vercel; a plain Python static server cannot serve saved rooms.

```sh
node --test tests/*.test.mjs
# Include real Redis integration tests (requires Docker and redis:7-alpine):
RUN_REDIS_TESTS=1 node --test tests/*.test.mjs
```

Integration tests create and remove their own temporary Redis container. They
check seven-day TTLs, refreshes, actual key expiration, reopening after a new
server instance, code collisions, concurrent sends, stale clients and browser
client lifecycle behavior. `js/stored-room.mjs` is the saved-room client;
`server/room-api.mjs` and `server/redis-rooms.mjs` implement the server.

References: [Vercel storage](https://vercel.com/docs/marketplace-storage),
[Redis expiration](https://redis.io/docs/latest/commands/expire/),
[Upstash REST API](https://upstash.com/docs/redis/features/restapi).
