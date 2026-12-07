import { TextRoom, MAX_TEXT_LENGTH, MAX_HISTORY, formatCode, normalizeCode } from './text-room.mjs';
import { StoredTextRoom } from './stored-room.mjs';

const $ = (id) => document.getElementById(id);
const STORAGE_CACHE_KEY = 'share-storage-v1';
const STATUS_TIMEOUT_MS = 3000;

function cachedStorageMode() {
    try {
        const value = JSON.parse(localStorage.getItem(STORAGE_CACHE_KEY));
        return typeof value?.persistent === 'boolean' ? value.persistent : null;
    } catch { return null; }
}

const cachedPersistent = cachedStorageMode();
// A cached answer makes the buttons usable immediately; the server check still runs in the background.
let room = cachedPersistent ? new StoredTextRoom() : new TextRoom();
let starting = false;
const themes = ['sky', 'grape', 'mint', 'sunset', 'cyber', 'forest'];
let sending = false;
let previousMessageIds = '';
let copyTimer;

function setupTheme() {
    const root = document.documentElement;
    if (!themes.includes(root.dataset.theme)) root.dataset.theme = themes[0];
    const label = () => { $('themeToggle').textContent = `[ ${root.dataset.theme.toUpperCase()} ]`; };
    label();
    $('themeToggle').addEventListener('click', () => {
        root.dataset.theme = themes[(themes.indexOf(root.dataset.theme) + 1) % themes.length];
        label();
        try { localStorage.setItem('pixel-theme', root.dataset.theme); } catch { /* Theme still works for this visit. */ }
    });
}

function updateComposer() {
    const ready = ['waiting', 'connected'].includes(room.status);
    $('textInput').disabled = !ready;
    $('sendText').disabled = !ready || sending || !$('textInput').value.trim();
    $('characterCount').textContent = `${$('textInput').value.length.toLocaleString('vi-VN')} / ${MAX_TEXT_LENGTH.toLocaleString('vi-VN')} ký tự`;
    $('sendText').textContent = sending ? '[ DANG GUI… ]' : '[ GUI TEXT ]';
    $('composeHelp').textContent = !ready
        ? 'Tạo hoặc vào phòng để bắt đầu. Ctrl / ⌘ + Enter để gửi.'
        : room.status === 'waiting'
            ? 'Chưa có thiết bị khác. Text sẽ hiện khi thiết bị đó vào phòng.'
            : 'Ctrl / ⌘ + Enter để gửi. Nội dung đang soạn chỉ được chia sẻ khi bạn bấm Gửi.';
}

function renderMessages() {
    const ids = room.entries.map((entry) => entry.id).join(',');
    if (ids === previousMessageIds) return;
    previousMessageIds = ids;
    $('messageList').replaceChildren();
    $('emptyMessages').hidden = room.entries.length > 0;
    $('messageCount').textContent = `${room.entries.length} đoạn${room.entries.length === MAX_HISTORY ? ' gần nhất' : ''}`;
    for (const entry of [...room.entries].reverse()) {
        const article = document.createElement('article');
        article.className = 'text-message';
        const header = document.createElement('div');
        header.className = 'message-meta';
        const sender = document.createElement('span');
        sender.textContent = entry.author === room.selfId ? 'Bạn' : 'Thiết bị khác';
        const time = document.createElement('time');
        time.dateTime = new Date(entry.timestamp).toISOString();
        time.textContent = new Date(entry.timestamp).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
        sender.append(time);
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'utility-button';
        copy.textContent = 'Sao chép';
        copy.addEventListener('click', () => copyText(entry.text, 'Đã sao chép văn bản.', copy));
        const text = document.createElement('pre');
        // Never interpret received text as HTML, even when it contains markup.
        text.textContent = entry.text;
        header.append(sender, copy);
        article.append(header, text);
        $('messageList').append(article);
    }
}

function render() {
    const statuses = {
        idle: 'Chưa kết nối', connecting: 'Đang kết nối…', waiting: 'Chờ thiết bị khác',
        connected: 'Đã kết nối', error: 'Chưa kết nối được',
    };
    $('connectionStatus').textContent = room.expired ? 'Phòng đã hết hạn' : statuses[room.status];
    $('createRoom').disabled = $('joinRoom').disabled = starting || room.status === 'connecting';
    $('statusDot').dataset.state = room.status;
    $('setupPanel').hidden = Boolean(room.code);
    $('roomPanel').hidden = !room.code;
    $('roomCode').textContent = formatCode(room.code);
    $('deviceCount').textContent = room.persistent && room.expiresAt
        ? `Hạn lưu: ${new Date(room.expiresAt).toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' })}`
        : room.devices ? `${room.devices} thiết bị trong phòng` : 'Đang tìm thiết bị…';
    $('deviceCount').hidden = room.status === 'error';
    $('retryRoom').hidden = room.status !== 'error' || Boolean(room.expired);
    $('connectionError').textContent = room.error;
    $('connectionError').hidden = !room.error;
    $('copyCode').disabled = $('copyLink').disabled = !['waiting', 'connected'].includes(room.status);
    $('roomHint').textContent = room.expired
        ? 'Phòng đã hết hạn. Rời phòng để tạo một phòng mới.'
        : room.persistent
        ? 'Bạn có thể đóng tab và mở lại bằng mã hoặc link này. Mỗi lần truy cập hoặc gửi text sẽ gia hạn thêm 7 ngày.'
        : room.role === 'host'
        ? 'Giữ trang này mở để duy trì phòng. Gửi mã hoặc link cho thiết bị khác để kết nối.'
        : 'Bạn đã vào phòng trên thiết bị tạo phòng. Giữ trang mở ở cả hai phía.';
    $('leaveRoom').textContent = !room.persistent && room.role === 'host' ? 'Đóng phòng' : 'Rời phòng';
    if (room.code) history.replaceState(null, '', `#room=${room.code}`);
    renderMessages();
    updateComposer();
}

function showError(message) {
    $('connectionError').textContent = message;
    $('connectionError').hidden = false;
}

async function copyText(text, message, button) {
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        // Works in browsers without Clipboard API permission, including HTTP previews.
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.style.cssText = 'position:fixed;top:0;left:-9999px;font-size:16px';
        document.body.append(helper);
        helper.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch { /* Show a useful fallback below. */ }
        helper.remove();
        button?.focus();
        if (!copied) {
            $('copyStatus').textContent = 'Trình duyệt chưa cho sao chép. Chọn văn bản và sao chép thủ công.';
            return;
        }
    }
    $('copyStatus').textContent = message;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { $('copyStatus').textContent = ''; }, 4000);
}

// Buttons stay usable while storage is checked; a click only waits for whatever is still in flight.
async function startRoom(action) {
    if (starting) return;
    starting = true;
    render();
    try {
        // Saved mode from the last visit opens the room at once, in parallel with the status check.
        // Only a first visit (or a cached live mode) waits for the server's answer.
        if (!cachedPersistent) await modeReady;
        if (!window.isSecureContext || (!room.persistent && !window.RTCPeerConnection)) {
            throw new Error('Mở trang qua HTTPS bằng trình duyệt mới để kết nối. Bạn có thể dùng link Vercel của portfolio.');
        }
        if (!room.persistent) await loadPeer();
        starting = false;
        await action();
    } catch (error) {
        showError(error.message);
    } finally {
        starting = false;
        render();
    }
}

$('createRoom').addEventListener('click', () => startRoom(() => room.create()));
$('joinForm').addEventListener('submit', (event) => {
    event.preventDefault();
    startRoom(() => room.join($('roomInput').value));
});
$('retryRoom').addEventListener('click', async () => {
    try { await room.retry(); } catch (error) { showError(error.message); }
});
$('leaveRoom').addEventListener('click', () => {
    room.leave();
    history.replaceState(null, '', location.pathname + location.search);
    $('sendStatus').textContent = '';
    $('copyStatus').textContent = '';
});
$('copyCode').addEventListener('click', (event) => copyText(formatCode(room.code), 'Đã sao chép mã phòng.', event.currentTarget));
$('copyLink').addEventListener('click', (event) => copyText(`${location.origin}${location.pathname}#room=${room.code}`, 'Đã sao chép link. Mở link này trên thiết bị khác rồi bấm Vào phòng.', event.currentTarget));
$('textInput').addEventListener('input', updateComposer);
$('textInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        if (!$('sendText').disabled) $('sendForm').requestSubmit();
    }
});
$('sendForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sending || $('sendText').disabled) return;
    sending = true;
    const text = $('textInput').value;
    $('sendStatus').textContent = '';
    updateComposer();
    try {
        await room.send(text);
        // Incoming messages never replace an in-progress draft.
        if ($('textInput').value === text) $('textInput').value = '';
        $('sendStatus').textContent = room.persistent
            ? 'Đã lưu text vào phòng. Bạn có thể mở lại trên thiết bị khác.'
            : room.status === 'waiting'
            ? 'Đã giữ trong phòng. Thiết bị vào sau sẽ nhận được khi trang này còn mở.'
            : 'Đã chia sẻ text vào phòng.';
    } catch (error) {
        $('sendStatus').textContent = error.message;
    } finally {
        sending = false;
        updateComposer();
    }
});

window.addEventListener('pagehide', () => room.leave());
// Browsers can restore a page from the back-forward cache after destroying its peer.
// pagehide left the room, so re-enter the room in the URL instead of showing an empty setup panel.
window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    render();
    openLinkedRoom();
});
document.addEventListener('visibilitychange', () => room.setVisible?.(document.visibilityState === 'visible'));
window.addEventListener('focus', () => room.touch?.());

let peerLoading = null;
// PeerJS (~87 KB) is only needed for the live fallback, so it is no longer on the critical path.
function loadPeer() {
    if (globalThis.Peer) return Promise.resolve();
    peerLoading ??= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = new URL('./vendor/peerjs-1.5.5.min.js', import.meta.url).href;
        script.onload = resolve;
        script.onerror = () => {
            peerLoading = null;
            script.remove();
            reject(new Error('Không tải được công cụ kết nối. Kiểm tra mạng rồi thử lại.'));
        };
        document.head.append(script);
    });
    return peerLoading.then(() => {
        if (room instanceof TextRoom) room.PeerConstructor = globalThis.Peer;
    });
}

function showStorageMode(persistent) {
    if (persistent) {
        $('retentionLabel').textContent = 'SAVED FOR 7 DAYS';
        $('retentionNote').textContent = 'Bạn có thể đóng tab và mở lại phòng bằng mã 6 chữ số. Phòng và nội dung tự xoá sau 7 ngày không truy cập. Người có mã hoặc link có thể đọc và gửi text.';
        $('shareFooterNote').textContent = 'Không tài khoản · Không cài ứng dụng · 20 đoạn gần nhất';
    } else {
        $('retentionLabel').textContent = 'LIVE SESSION';
        $('retentionNote').textContent = 'Lưu phòng 7 ngày đang được thiết lập. Hiện phòng chỉ hoạt động khi thiết bị tạo phòng còn mở. Người có mã hoặc link có thể vào phòng.';
    }
}

function useStorageMode(persistent) {
    showStorageMode(persistent);
    if (Boolean(room.persistent) === persistent) return;
    // Never replace a room the user has already opened; the new mode applies on the next visit.
    if (room.code || room.status !== 'idle') return;
    room.removeEventListener('change', render);
    room = persistent ? new StoredTextRoom() : new TextRoom(globalThis.Peer);
    room.addEventListener('change', render);
    if (persistent) room.visible = document.visibilityState === 'visible';
    render();
}

// A 404 means the site has no room API (e.g. a plain static server): use the live session.
// Network errors, timeouts and 5xx (such as a slow cold start) say nothing about storage.
function readStatus(response) {
    if (response.status === 404) return { persistent: false };
    return response.ok ? response.json() : Promise.reject(new Error('status'));
}

async function checkStorage() {
    const status = window.shareStorageStatus
        ?? fetch('/api/rooms?action=status', { cache: 'no-store' }).then(readStatus);
    const state = await Promise.race([status, new Promise((_, reject) => setTimeout(reject, STATUS_TIMEOUT_MS))]);
    if (typeof state?.persistent !== 'boolean') throw new Error('Invalid storage status');
    return state.persistent;
}

const modeReady = (async () => {
    let persistent;
    try {
        persistent = await checkStorage();
        try { localStorage.setItem(STORAGE_CACHE_KEY, JSON.stringify({ persistent })); } catch { /* Checked again next visit. */ }
    } catch {
        // A slow or failed check must not push a saved room into the live session, where it can
        // never be found (joining would wait for a WebRTC peer that does not exist). Reuse the
        // last known mode, else assume the saved mode the deployed site uses.
        persistent = cachedPersistent ?? true;
    }
    useStorageMode(persistent);
    if (!room.persistent) loadPeer().catch(() => { /* Retried when a room is started. */ });
    if (!window.isSecureContext || (!room.persistent && !window.RTCPeerConnection)) {
        showError('Mở trang qua HTTPS bằng trình duyệt mới để kết nối. Bạn có thể dùng link Vercel của portfolio.');
    }
})();

room.addEventListener('change', render);
room.visible = document.visibilityState === 'visible';
setupTheme();
const linkedRoom = () => normalizeCode(new URLSearchParams(location.hash.slice(1)).get('room'));

// Opening a room link (or reloading a room tab) enters the room directly instead of only filling in the code.
function openLinkedRoom() {
    const code = linkedRoom();
    if (!code || code === room.code) return;
    $('roomInput').value = formatCode(code);
    $('roomInputHelp').textContent = 'Đang mở phòng từ link…';
    let help = 'Nhập mã 6 chữ số từ thiết bị tạo phòng.';
    startRoom(async () => {
        // A live room only exists while its creator is open, so it keeps the explicit Join step.
        if (!room.persistent) { help = 'Mã đã điền từ link. Bấm Vào phòng để kết nối.'; return; }
        await room.join(code);
    }).finally(() => { $('roomInputHelp').textContent = help; });
}
// Pasting another room link into an already open tab only changes the hash; no reload happens.
window.addEventListener('hashchange', openLinkedRoom);

if (cachedPersistent !== null) showStorageMode(cachedPersistent);
render();
openLinkedRoom();
