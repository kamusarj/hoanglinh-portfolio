import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoomHandler } from '../server/room-api.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const handleRooms = createRoomHandler();
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
    '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.pdf': 'application/pdf' };
const server = createServer(async (req, res) => {
    try {
        const url = new URL(req.url, `http://${req.headers.host}`);
        if (url.pathname === '/api/rooms') {
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
                size += chunk.length;
                if (size > 90_000) { res.writeHead(413).end(); return; }
                chunks.push(chunk);
            }
            const request = new Request(url, { method: req.method, headers: req.headers,
                ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) });
            const response = await handleRooms(request);
            res.writeHead(response.status, Object.fromEntries(response.headers));
            res.end(Buffer.from(await response.arrayBuffer()));
            return;
        }
        const pathname = decodeURIComponent(url.pathname);
        // Serve only public site assets, never server source, credentials or Git state.
        if (!/^\/(?:$|index\.html$|share\/?$|share\/index\.html$|(?:css|js|assets)\/|BuiHoangLinh_CV\.pdf$)/.test(pathname)) {
            res.writeHead(404).end('Not found'); return;
        }
        let path = resolve(root, '.' + pathname);
        const base = resolve(root);
        if (path !== base && !path.startsWith(base + sep)) { res.writeHead(404).end('Not found'); return; }
        if ((await stat(path)).isDirectory()) path = resolve(path, 'index.html');
        const body = await readFile(path);
        res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
        res.writeHead(404).end('Not found');
    }
});
server.listen(Number(process.env.PORT || 8000), '127.0.0.1', () => {
    console.log(`Portfolio: http://127.0.0.1:${server.address().port}`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close());
