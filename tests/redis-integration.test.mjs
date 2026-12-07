import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { RedisRoomStore, ROOM_TTL_SECONDS, storageConfiguration } from '../server/redis-rooms.mjs';
import { createRoomHandler } from '../server/room-api.mjs';
import { MAX_HISTORY } from '../js/text-room.mjs';
import { StoredTextRoom } from '../js/stored-room.mjs';

const exec = promisify(execFile);
const enabled = process.env.RUN_REDIS_TESTS === '1';
const container = `portfolio-share-test-${process.pid}-${randomUUID().slice(0, 8)}`;
let redis, httpServer, configuration;
const entry = (text) => ({ id: randomUUID(), author: 'test-device', text, timestamp: Date.now() });

test('server credentials are optional, private and restricted to HTTPS in production', () => {
    assert.equal(storageConfiguration({}), null);
    assert.equal(storageConfiguration({ UPSTASH_REDIS_REST_URL: 'https://example.com' }), null);
    assert.equal(storageConfiguration({ VERCEL: '1', UPSTASH_REDIS_REST_URL: 'http://localhost', UPSTASH_REDIS_REST_TOKEN: 'test' }), null);
    assert.deepEqual(storageConfiguration({ KV_REST_API_URL: 'https://example.com/', KV_REST_API_TOKEN: 'test' }), { url: 'https://example.com', token: 'test' });
});

test('unconfigured storage advertises direct mode and rejects persistence requests', async () => {
    const handler = createRoomHandler(null);
    const status = await handler(new Request('https://example.com/api/rooms?action=status'));
    assert.deepEqual(await status.json(), { persistent: false, retentionSeconds: 604800 });
    const response = await handler(new Request('https://example.com/api/rooms', { method: 'POST' }));
    assert.equal(response.status, 503);
    assert.match(response.headers.get('cache-control'), /no-store/);
});

test('Redis persistence and expiration', { skip: !enabled }, async (t) => {
    await exec('docker', ['run', '--rm', '-d', '--name', container, 'redis:7-alpine', 'redis-server', '--appendonly', 'no']);
    t.after(async () => {
        if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
        await exec('docker', ['rm', '-f', container]);
    });
    redis = async (...command) => {
        const { stdout } = await exec('docker', ['exec', container, 'redis-cli', '--json', ...command.map(String)], { maxBuffer: 4 * 1024 * 1024 });
        return JSON.parse(stdout);
    };
    await redis('PING');
    httpServer = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        res.setHeader('Content-Type', 'application/json');
        try {
            assert.equal(req.headers.authorization, 'Bearer integration-test');
            const command = JSON.parse(Buffer.concat(chunks).toString());
            res.end(JSON.stringify({ result: await redis(...command) }));
        } catch { res.writeHead(400).end(JSON.stringify({ error: 'Command failed' })); }
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    configuration = { url: `http://127.0.0.1:${httpServer.address().port}`, token: 'integration-test' };

    await t.test('a room survives a new server/store instance, with a seven-day TTL', async () => {
        const first = new RedisRoomStore(configuration);
        const room = await first.create();
        assert.match(room.code, /^\d{6}$/);
        assert.deepEqual(room.entries, []);
        const ttl = await redis('TTL', first.key(room.code));
        assert.ok(ttl > ROOM_TTL_SECONDS - 3 && ttl <= ROOM_TTL_SECONDS);
        await first.send(room.code, room.roomId, entry('Xin chào 👋\n<script>hello</script>'));
        const second = new RedisRoomStore(configuration);
        const reopened = await second.access(room.code);
        assert.equal(reopened.roomId, room.roomId);
        assert.equal(reopened.entries[0].text, 'Xin chào 👋\n<script>hello</script>');
    });

    await t.test('only explicit access and sends refresh TTL; passive reads do not', async () => {
        const store = new RedisRoomStore(configuration);
        const room = await store.create();
        await redis('EXPIRE', store.key(room.code), 100);
        await store.read(room.code, room.roomId);
        assert.ok(await redis('TTL', store.key(room.code)) <= 100);
        await store.access(room.code, room.roomId);
        assert.ok(await redis('TTL', store.key(room.code)) > ROOM_TTL_SECONDS - 3);
        await redis('EXPIRE', store.key(room.code), 100);
        await store.send(room.code, room.roomId, entry('Refresh on send'));
        assert.ok(await redis('TTL', store.key(room.code)) > ROOM_TTL_SECONDS - 3);
    });

    await t.test('expired room metadata and text disappear together, with no resurrection', async () => {
        const store = new RedisRoomStore(configuration);
        const room = await store.create();
        await store.send(room.code, room.roomId, entry('Must expire'));
        await redis('PEXPIRE', store.key(room.code), 1);
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(await redis('EXISTS', store.key(room.code)), 0);
        await assert.rejects(store.access(room.code), { status: 404 });
        await assert.rejects(store.send(room.code, room.roomId, entry('Cannot recreate')), { status: 404 });
        assert.equal(await redis('EXISTS', store.key(room.code)), 0);
    });

    await t.test('concurrent appends preserve messages, enforce history limits and deduplicate retries', async () => {
        const store = new RedisRoomStore(configuration);
        const room = await store.create();
        const messages = Array.from({ length: MAX_HISTORY + 4 }, (_, index) => entry(`Message ${index}`));
        await Promise.all(messages.map((message) => store.send(room.code, room.roomId, message)));
        const result = await store.read(room.code, room.roomId);
        assert.equal(result.entries.length, MAX_HISTORY);
        assert.equal(new Set(result.entries.map((item) => item.id)).size, MAX_HISTORY);
        assert.equal(result.revision, messages.length);
        const last = result.entries.at(-1);
        await store.send(room.code, room.roomId, last);
        assert.equal((await store.read(room.code, room.roomId)).revision, messages.length);
    });

    await t.test('code collisions are atomic and stale clients cannot access a reused code', async () => {
        const store = new RedisRoomStore(configuration);
        const code = '000042';
        const candidates = await Promise.all([
            store.perform('create', code, randomUUID()), store.perform('create', code, randomUUID()),
        ]);
        assert.equal(candidates.filter(Boolean).length, 1);
        const old = candidates.find(Boolean);
        await redis('DEL', store.key(code));
        const replacement = await store.perform('create', code, randomUUID());
        await assert.rejects(store.read(code, old.roomId), { status: 404 });
        await assert.rejects(store.access(code, old.roomId), { status: 404 });
        await assert.rejects(store.send(code, old.roomId, entry('Stale text')), { status: 404 });
        assert.deepEqual((await store.read(code, replacement.roomId)).entries, []);
    });

    await t.test('API validates input, prevents cross-site writes and does not cache text', async () => {
        const handler = createRoomHandler(configuration);
        const post = (data, headers = {}) => handler(new Request('https://example.com/api/rooms', {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
        }));
        const response = await post({ action: 'create' });
        assert.equal(response.status, 201);
        assert.match(response.headers.get('cache-control'), /no-store/);
        const room = await response.json();
        assert.equal((await post({ action: 'access', code: 'bad' })).status, 400);
        assert.equal((await post({ action: 'access', code: room.code }, { Origin: 'https://other.example' })).status, 403);
        assert.equal((await post({ action: 'send', code: room.code, roomId: room.roomId, entry: entry('x'.repeat(20001)) })).status, 400);
        assert.equal((await handler(new Request(`https://example.com/api/rooms?code=${room.code}`))).status, 400);
        const sent = await post({ action: 'send', code: room.code, roomId: room.roomId, entry: entry('Saved through API') });
        assert.equal(sent.status, 200);
        assert.equal((await sent.json()).entries[0].text, 'Saved through API');
        const reopened = await post({ action: 'access', code: room.code });
        assert.equal((await reopened.json()).entries[0].text, 'Saved through API');
    });

    await t.test('rate limits and their counter keys expire', async () => {
        const store = new RedisRoomStore(configuration);
        const subject = 'integration-' + randomUUID();
        await store.limit('create', subject, 1, 60);
        await assert.rejects(store.limit('create', subject, 1, 60), { status: 429 });
        const ttl = await redis('TTL', `portfolio:share:v2:rate:create:${subject}`);
        assert.ok(ttl > 0 && ttl <= 60);
    });

    await t.test('a client can leave and reopen a saved room; expiry clears its displayed text', async (subtest) => {
        const handler = createRoomHandler(configuration);
        const request = (url, options) => handler(new Request('https://example.com' + url, options));
        const first = new StoredTextRoom(request);
        const second = new StoredTextRoom(request);
        subtest.after(() => { first.leave(); second.leave(); });
        await first.create();
        assert.equal(first.status, 'connected');
        const code = first.code;
        await first.send('Saved after closing the first device');
        first.leave();
        assert.deepEqual(first.entries, []);
        await second.join(code);
        assert.equal(second.entries[0].text, 'Saved after closing the first device');
        const store = new RedisRoomStore(configuration);
        await redis('EXPIRE', store.key(code), 100);
        await second.sync();
        assert.ok(await redis('TTL', store.key(code)) <= 100);
        await second.sync(true);
        assert.ok(await redis('TTL', store.key(code)) > ROOM_TTL_SECONDS - 3);
        await redis('PEXPIRE', store.key(code), 1);
        await new Promise((resolve) => setTimeout(resolve, 15));
        await second.sync();
        assert.equal(second.expired, true);
        assert.equal(second.status, 'error');
        assert.deepEqual(second.entries, []);
    });

    await t.test('a delayed background response cannot overwrite a newer send', async (subtest) => {
        const handler = createRoomHandler(configuration);
        let holdRead = false, release, readReady;
        const ready = new Promise((resolve) => { readReady = resolve; });
        const client = new StoredTextRoom(async (url, options) => {
            const response = await handler(new Request('https://example.com' + url, options));
            if (holdRead && options.method === 'GET') {
                readReady();
                await new Promise((resolve) => { release = resolve; });
            }
            return response;
        });
        subtest.after(() => client.leave());
        await client.create();
        await client.send('First message');
        holdRead = true;
        const reading = client.sync();
        await ready;
        await client.send('Newer message');
        release();
        await reading;
        assert.equal(client.entries.at(-1).text, 'Newer message');
        assert.equal(client.entries.length, 2);
    });
});
