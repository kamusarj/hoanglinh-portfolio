import { normalizeCode, validEntry } from '../js/text-room.mjs';
import { createHash } from 'node:crypto';
import { RedisRoomStore, storageConfiguration, StorageError, ROOM_TTL_SECONDS } from './redis-rooms.mjs';

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const MAX_BODY_BYTES = 90_000;

function json(data, status = 200, additionalHeaders = {}) {
    return new Response(JSON.stringify(data), { status, headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff', ...additionalHeaders,
    } });
}

export function createRoomHandler(configuration = storageConfiguration()) {
    const store = new RedisRoomStore(configuration);
    return async function handle(request) {
        const url = new URL(request.url);
        if (request.method === 'GET' && url.searchParams.get('action') === 'status') {
            return json({ persistent: Boolean(configuration), retentionSeconds: ROOM_TTL_SECONDS });
        }
        if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Phương thức không hỗ trợ.' }, 405, { Allow: 'GET, POST' });
        if (!configuration) return json({ error: 'Lưu phòng chưa được bật. Thử lại sau.' }, 503);
        try {
            // Vercel supplies/overwrites this header. Raw IPs are never stored.
            const ip = (request.headers.get('x-forwarded-for') || 'local').split(',')[0].trim().slice(0, 200);
            const subject = createHash('sha256').update(ip).digest('hex').slice(0, 32);
            let payload;
            if (request.method === 'POST') {
                const origin = request.headers.get('origin');
                if ((origin && origin !== url.origin) || request.headers.get('sec-fetch-site') === 'cross-site') {
                    return json({ error: 'Mở Share Text trên trang này để tiếp tục.' }, 403);
                }
                if (!request.headers.get('content-type')?.startsWith('application/json')) return json({ error: 'Yêu cầu cần dùng JSON.' }, 415);
                if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return json({ error: 'Văn bản quá dài.' }, 413);
                const text = await request.text();
                if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json({ error: 'Văn bản quá dài.' }, 413);
                try { payload = JSON.parse(text); } catch { return json({ error: 'Dữ liệu không hợp lệ.' }, 400); }
                if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return json({ error: 'Dữ liệu không hợp lệ.' }, 400);
            } else {
                payload = Object.fromEntries(url.searchParams);
                payload.action = 'read';
            }
            const { action, roomId = '' } = payload;
            if (request.method === 'POST' && action === 'create') {
                await store.limit('create', subject, 30, 3600);
                return json(await store.create(), 201);
            }
            if (!['access', 'read', 'send'].includes(action)) return json({ error: 'Thao tác không hợp lệ.' }, 400);
            const code = normalizeCode(payload.code);
            if (!code) return json({ error: 'Mã phòng gồm đúng 6 chữ số.' }, 400);
            if ((roomId && !UUID.test(roomId)) || (['read', 'send'].includes(action) && !roomId)) {
                return json({ error: 'Vào phòng lại để tiếp tục.' }, 400);
            }
            if (action === 'access') {
                await store.limit('access', subject, 60, 60);
                return json(await store.access(code, roomId));
            }
            if (action === 'read') return json(await store.read(code, roomId));
            if (!validEntry(payload.entry)) return json({ error: 'Văn bản không hợp lệ hoặc vượt quá 20.000 ký tự.' }, 400);
            await store.limit('send', subject, 120, 60);
            return json(await store.send(code, roomId, payload.entry));
        } catch (error) {
            if (error instanceof StorageError) return json({ error: error.message }, error.status,
                error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {});
            return json({ error: 'Không xử lý được yêu cầu. Thử lại sau.' }, 503);
        }
    };
}
