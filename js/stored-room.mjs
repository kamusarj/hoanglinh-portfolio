import { MAX_TEXT_LENGTH, MAX_HISTORY, normalizeCode, validEntry } from './text-room.mjs';

export class RoomRequestError extends Error {
    constructor(message, status = 503) { super(message); this.status = status; }
}

export class StoredTextRoom extends EventTarget {
    constructor(request = globalThis.fetch.bind(globalThis)) {
        super();
        this.request = request;
        this.persistent = true;
        this.selfId = 'device-' + crypto.randomUUID();
        this.status = 'idle';
        this.code = '';
        this.roomId = '';
        this.role = 'member';
        this.entries = [];
        this.error = '';
        this.revision = -1;
        this.expiresAt = 0;
        this.lastTouchedAt = 0;
        this.generation = 0;
        this.controllers = new Set();
        this.pollTimer = null;
        this.visible = true;
        this.expired = false;
    }

    emit() { this.dispatchEvent(new Event('change')); }

    async api(action, data = {}) {
        const controller = new AbortController();
        this.controllers.add(controller);
        const timeout = setTimeout(() => controller.abort(), 10_000);
        const generation = this.generation;
        try {
            const query = new URLSearchParams({ code: data.code || this.code, roomId: data.roomId || this.roomId });
            const response = await this.request(action === 'read' ? `/api/rooms?${query}` : '/api/rooms', {
                method: action === 'read' ? 'GET' : 'POST', cache: 'no-store', signal: controller.signal,
                ...(action === 'read' ? {} : {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action, code: this.code, roomId: this.roomId, ...data }),
                }),
            });
            const body = await response.json();
            if (!response.ok) throw new RoomRequestError(body.error || 'Không xử lý được yêu cầu. Thử lại sau.', response.status);
            if (generation !== this.generation) throw new RoomRequestError('Bạn đã rời phòng.', 499);
            return body;
        } catch (error) {
            if (generation !== this.generation) throw new RoomRequestError('Bạn đã rời phòng.', 499);
            if (error instanceof RoomRequestError) throw error;
            throw new RoomRequestError('Chưa kết nối được với phòng. Kiểm tra Internet rồi thử lại.');
        } finally {
            clearTimeout(timeout);
            this.controllers.delete(controller);
        }
    }

    apply(snapshot) {
        if (!snapshot || !normalizeCode(snapshot.code) || typeof snapshot.roomId !== 'string'
            || !Array.isArray(snapshot.entries) || snapshot.entries.length > MAX_HISTORY
            || !snapshot.entries.every(validEntry) || !Number.isSafeInteger(snapshot.revision)
            || !Number.isSafeInteger(snapshot.expiresAt) || snapshot.expiresAt <= 0
            || snapshot.expiresAt > 8_640_000_000_000_000) {
            throw new RoomRequestError('Không đọc được dữ liệu phòng. Thử kết nối lại.');
        }
        if (this.roomId && (snapshot.roomId !== this.roomId || snapshot.code !== this.code)) {
            throw new RoomRequestError('Phòng cũ đã hết hạn. Hãy tạo phòng mới.', 404);
        }
        this.code = snapshot.code;
        this.roomId = snapshot.roomId;
        if (snapshot.revision >= this.revision) {
            this.entries = snapshot.entries;
            this.revision = snapshot.revision;
        }
        this.expiresAt = Math.max(this.expiresAt, snapshot.expiresAt);
        this.status = 'connected';
        this.error = '';
        this.emit();
    }

    fail(error) {
        if (error.status === 499) return;
        if (error.status === 404) {
            this.entries = [];
            this.expired = true;
            clearTimeout(this.pollTimer);
        }
        this.status = 'error';
        this.error = error.message;
        this.emit();
    }

    leave() {
        this.generation += 1;
        clearTimeout(this.pollTimer);
        this.controllers.forEach((controller) => controller.abort());
        this.controllers.clear();
        Object.assign(this, { status: 'idle', code: '', roomId: '', entries: [], error: '',
            revision: -1, expiresAt: 0, lastTouchedAt: 0, expired: false });
        this.emit();
        // The saved room and its Redis TTL deliberately survive leaving the page.
    }

    async start(action, code = '') {
        this.leave();
        this.code = code;
        this.status = 'connecting';
        this.emit();
        const generation = this.generation;
        try {
            this.apply(await this.api(action));
            this.lastTouchedAt = Date.now();
            this.schedule();
        } catch (error) { if (generation === this.generation) this.fail(error); }
    }

    create() { return this.start('create'); }
    join(value) {
        const code = normalizeCode(value);
        if (!code) throw new Error('Mã phòng gồm đúng 6 chữ số, ví dụ 012345.');
        return this.start('access', code);
    }

    async retry() {
        if (!this.code) return this.create();
        return this.sync(true);
    }

    schedule() {
        clearTimeout(this.pollTimer);
        if (!this.code || !this.visible || this.expired) return;
        this.pollTimer = setTimeout(() => this.sync(), 5000);
    }

    async sync(touch = false) {
        if (!this.code || this.expired) return;
        clearTimeout(this.pollTimer);
        const generation = this.generation;
        try {
            // Passive polling never refreshes TTL, even if a tab stays open for weeks.
            this.apply(await this.api(touch ? 'access' : 'read'));
            if (touch) this.lastTouchedAt = Date.now();
        } catch (error) { if (generation === this.generation) this.fail(error); }
        finally { if (generation === this.generation) this.schedule(); }
    }

    setVisible(visible) {
        this.visible = visible;
        clearTimeout(this.pollTimer);
        if (visible && this.code && !this.expired) {
            return this.sync(Date.now() - this.lastTouchedAt > 60_000);
        }
    }

    touch() {
        if (this.visible && this.code && !this.expired && Date.now() - this.lastTouchedAt > 60_000) return this.sync(true);
    }

    async send(text) {
        if (typeof text !== 'string' || !text.trim()) throw new Error('Nhập văn bản trước khi gửi.');
        if (text.length > MAX_TEXT_LENGTH) throw new Error('Mỗi đoạn tối đa 20.000 ký tự.');
        if (!this.roomId || this.status !== 'connected') throw new Error('Kết nối với phòng trước khi gửi.');
        const entry = { id: crypto.randomUUID(), author: this.selfId, text, timestamp: Date.now() };
        const generation = this.generation;
        try {
            this.apply(await this.api('send', { entry }));
            this.lastTouchedAt = Date.now();
        } catch (error) {
            if (generation === this.generation) this.fail(error);
            throw error;
        }
    }
}
