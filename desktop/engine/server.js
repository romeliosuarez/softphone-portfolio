import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';
import { createSession } from './session.js';

const HOST = '127.0.0.1';

const sameToken = (given, token) => {
    const [a, b] = [Buffer.from(given ?? ''), Buffer.from(token)];
    return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * El motor: Express sirve la interfaz y un WebSocket la une con el SIP y el audio. Solo escucha en este equipo, y además
 * exige la clave del arranque, para que ninguna web abierta en el navegador pueda usarlo para llamar. Lo que llega al
 * `upgrade` puede venir de cualquiera: una dirección imposible o un corte a medias no deben cerrar la app.
 * @param {object} options
 * @param {string} options.ui Carpeta de la interfaz.
 * @param {number} [options.port] 0: uno libre.
 * @param {string} [options.token]
 * @returns {Promise<{ url: string, token: string, close: () => Promise<void> }>}
 */
export async function startEngine({ ui, port = 0, token = randomBytes(32).toString('hex') }) {
    const app = express();
    app.disable('x-powered-by');

    const own = () => `${HOST}:${server.address().port}`;
    app.use((request, response, next) => {
        if (request.headers.host !== own()) return response.sendStatus(403);
        response.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
        next();
    });
    app.get('/api/health', (request, response) => response.json({ ok: true }));
    app.use(express.static(ui));

    const server = http.createServer(app);
    const sockets = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
    server.on('upgrade', (request, socket, head) => {
        socket.on('error', () => {});
        const base = `http://${own()}`;
        const url = URL.canParse(request.url, base) ? new URL(request.url, base) : undefined;
        const allowed =
            request.headers.host === own() &&
            request.headers.origin === base &&
            url?.pathname === '/engine' &&
            sameToken(url.searchParams.get('token'), token);
        if (!allowed) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        sockets.handleUpgrade(request, socket, head, client => {
            const session = createSession(data => client.readyState === client.OPEN && client.send(data));
            client.on('message', (data, binary) => (binary ? session.binary(data) : session.text(data.toString())));
            client.on('close', session.close);
            client.on('error', () => client.terminate());
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, HOST, resolve);
    });

    return {
        url: `http://${own()}`,
        token,
        close() {
            sockets.clients.forEach(client => client.terminate());
            return new Promise(resolve => server.close(resolve));
        }
    };
}
