import { TextRoom, MAX_TEXT_LENGTH, MAX_HISTORY, formatCode, normalizeCode } from './text-room.mjs';
import { StoredTextRoom } from './stored-room.mjs';

const $ = (id) => document.getElementById(id);
let room = new TextRoom();
let initializing = true;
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
    $('createRoom').disabled = $('joinRoom').disabled = initializing || room.status === 'connecting';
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

$('createRoom').addEventListener('click', async () => {
    try { await room.create(); } catch (error) { showError(error.message); }
});
$('joinForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    try { await room.join($('roomInput').value); } catch (error) { showError(error.message); }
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

room.addEventListener('change', render);
window.addEventListener('pagehide', () => room.leave());
// Browsers can restore a page from the back-forward cache after destroying its peer.
window.addEventListener('pageshow', (event) => { if (event.persisted) render(); });
document.addEventListener('visibilitychange', () => room.setVisible?.(document.visibilityState === 'visible'));
window.addEventListener('focus', () => room.touch?.());

setupTheme();
const linkedCode = normalizeCode(new URLSearchParams(location.hash.slice(1)).get('room'));
if (linkedCode) {
    $('roomInput').value = formatCode(linkedCode);
    $('roomInputHelp').textContent = 'Mã đã điền từ link. Bấm Vào phòng để kết nối.';
}
render();

async function initializeStorage() {
    try {
        const response = await fetch('/api/rooms?action=status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('Không kiểm tra được khả năng lưu phòng. Tải lại trang để thử tiếp.');
        const state = await response.json();
        if (typeof state.persistent !== 'boolean') throw new Error('Không kiểm tra được khả năng lưu phòng. Tải lại trang để thử tiếp.');
        if (state.persistent) {
            room.removeEventListener('change', render);
            room = new StoredTextRoom();
            room.addEventListener('change', render);
            room.visible = document.visibilityState === 'visible';
            $('retentionLabel').textContent = 'SAVED FOR 7 DAYS';
            $('retentionNote').textContent = 'Bạn có thể đóng tab và mở lại phòng bằng mã 6 chữ số. Phòng và nội dung tự xoá sau 7 ngày không truy cập. Người có mã hoặc link có thể đọc và gửi text.';
            $('shareFooterNote').textContent = 'Không tài khoản · Không cài ứng dụng · 20 đoạn gần nhất';
        } else {
            $('retentionLabel').textContent = 'LIVE SESSION';
            $('retentionNote').textContent = 'Lưu phòng 7 ngày đang được thiết lập. Hiện phòng chỉ hoạt động khi thiết bị tạo phòng còn mở. Người có mã hoặc link có thể vào phòng.';
        }
        initializing = false;
        render();
        if (!window.isSecureContext || (!room.persistent && !window.RTCPeerConnection)) {
            $('createRoom').disabled = $('joinRoom').disabled = true;
            showError('Mở trang qua HTTPS bằng trình duyệt mới để kết nối. Bạn có thể dùng link Vercel của portfolio.');
        }
    } catch (error) {
        showError(error.message || 'Không kiểm tra được khả năng lưu phòng. Tải lại trang để thử tiếp.');
    }
}
initializeStorage();
