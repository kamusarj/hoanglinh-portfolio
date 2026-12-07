import { randomUUID } from 'node:crypto';
import { generateCode, MAX_HISTORY } from '../js/text-room.mjs';

export const ROOM_TTL_SECONDS = 7 * 24 * 60 * 60;
const KEY_PREFIX = 'portfolio:share:v2:room:';

// Metadata and history share one key, so expiration cannot leave orphaned text.
// Access, append and code allocation are atomic, including concurrent requests.
export const ROOM_SCRIPT = `
local action = ARGV[1]
local expected = ARGV[2]
local ttl = tonumber(ARGV[3])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
if action == 'create' then
    if redis.call('EXISTS', KEYS[1]) == 1 then return {'collision'} end
    redis.call('HSET', KEYS[1], 'roomId', expected, 'createdAt', now,
        'lastAccessAt', now, 'expiresAt', now + ttl * 1000,
        'revision', 0, 'entries', '[]')
else
    if redis.call('EXISTS', KEYS[1]) == 0 then return {'missing'} end
    if expected ~= '' and redis.call('HGET', KEYS[1], 'roomId') ~= expected then
        return {'missing'}
    end
end
if action == 'send' then
    local entries = cjson.decode(redis.call('HGET', KEYS[1], 'entries'))
    local entry = cjson.decode(ARGV[4])
    local duplicate = false
    for _, existing in ipairs(entries) do
        if existing.id == entry.id then duplicate = true break end
    end
    if not duplicate then
        entry.timestamp = now
        table.insert(entries, entry)
        while #entries > tonumber(ARGV[5]) do table.remove(entries, 1) end
        redis.call('HSET', KEYS[1], 'entries', cjson.encode(entries))
        redis.call('HINCRBY', KEYS[1], 'revision', 1)
    end
end
if action ~= 'read' then
    redis.call('HSET', KEYS[1], 'lastAccessAt', now, 'expiresAt', now + ttl * 1000)
    redis.call('EXPIRE', KEYS[1], ttl)
end
local result = redis.call('HGETALL', KEYS[1])
table.insert(result, 1, 'ok')
return result
`;

export class StorageError extends Error {
    constructor(message, status = 503) {
        super(message);
        this.status = status;
    }
}

export function storageConfiguration(env = process.env) {
    const pairs = [
        [env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN],
        [env.KV_REST_API_URL, env.KV_REST_API_TOKEN],
    ];
    for (const [url, token] of pairs) {
        if (!url || !token) continue;
        try {
            const parsed = new URL(url);
            const local = !env.VERCEL && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
            if (parsed.protocol === 'https:' || (local && parsed.protocol === 'http:')) {
                return { url: parsed.origin, token };
            }
        } catch { /* A malformed setting must not enable storage. */ }
    }
    return null;
}

export class RedisRoomStore {
    constructor(configuration, { fetch: request = globalThis.fetch, ttl = ROOM_TTL_SECONDS } = {}) {
        this.configuration = configuration;
        this.request = request;
        this.ttl = ttl;
    }

    key(code) {
        return KEY_PREFIX + code;
    }

    async command(command) {
        if (!this.configuration) throw new StorageError('Lưu phòng chưa được bật. Thử lại sau.');
        try {
            const response = await this.request(this.configuration.url, {
                method: 'POST',
                headers: { Authorization: `Bearer ${this.configuration.token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(command),
                signal: AbortSignal.timeout(8000),
                cache: 'no-store',
            });
            if (!response.ok) throw new Error('Storage request failed');
            const data = await response.json();
            if (data.error || !Object.hasOwn(data, 'result')) throw new Error('Storage command failed');
            return data.result;
        } catch {
            // Provider errors and connection credentials never enter API responses.
            throw new StorageError('Chưa kết nối được nơi lưu phòng. Kiểm tra kết nối rồi thử lại.');
        }
    }

    async perform(action, code, roomId = '', entry = null) {
        const result = await this.command(['EVAL', ROOM_SCRIPT, '1', this.key(code),
            action, roomId, String(this.ttl), entry ? JSON.stringify(entry) : '', String(MAX_HISTORY)]);
        if (result?.[0] === 'collision') return null;
        if (result?.[0] === 'missing') throw new StorageError('Phòng không còn tồn tại hoặc đã hết hạn sau 7 ngày không truy cập. Hãy tạo phòng mới.', 404);
        if (result?.[0] !== 'ok' || result.length % 2 !== 1) throw new StorageError('Không đọc được dữ liệu phòng. Thử lại sau.');
        const values = {};
        for (let index = 1; index < result.length; index += 2) values[result[index]] = result[index + 1];
        return {
            code, roomId: values.roomId, entries: JSON.parse(values.entries),
            revision: Number(values.revision), createdAt: Number(values.createdAt),
            lastAccessAt: Number(values.lastAccessAt), expiresAt: Number(values.expiresAt),
        };
    }

    async create() {
        for (let attempt = 0; attempt < 10; attempt++) {
            const result = await this.perform('create', generateCode(), randomUUID());
            if (result) return result;
        }
        throw new StorageError('Chưa chọn được mã phòng trống. Hãy thử tạo phòng lại.', 409);
    }

    async limit(bucket, subject, maximum, seconds) {
        const script = `local count = redis.call('INCR', KEYS[1])
            if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
            return {count, redis.call('TTL', KEYS[1])}`;
        const [count, remaining] = await this.command(['EVAL', script, '1',
            `portfolio:share:v2:rate:${bucket}:${subject}`, String(seconds)]);
        if (count > maximum) {
            const error = new StorageError('Bạn thao tác quá nhanh. Chờ một lúc rồi thử lại.', 429);
            error.retryAfter = Math.max(1, remaining);
            throw error;
        }
    }

    access(code, roomId = '') { return this.perform('access', code, roomId); }
    read(code, roomId) { return this.perform('read', code, roomId); }
    send(code, roomId, entry) { return this.perform('send', code, roomId, entry); }
}
