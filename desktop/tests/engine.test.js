import dgram from 'node:dgram';
import { mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createMedia } from '../engine/media.js';
import { startEngine } from '../engine/server.js';
import { openSipSocket } from '../engine/sip-socket.js';

const frame = Int16Array.from({ length: 160 }, (_, i) => Math.sin(i / 3) * 9000);

describe('puerta del motor', () => {
    let engine;
    beforeAll(async () => {
        const ui = await mkdtemp(path.join(os.tmpdir(), 'softphone-'));
        await writeFile(path.join(ui, 'index.html'), 'hola');
        engine = await startEngine({ ui });
    });
    afterAll(() => engine.close());

    const open = (token, origin) =>
        new Promise(resolve => {
            const socket = new WebSocket(`${engine.url.replace('http', 'ws')}/engine?token=${token}`, { origin });
            socket.on('open', () => resolve(socket));
            socket.on('error', () => resolve(undefined));
        });

    it('solo abre con la clave y desde la propia ventana', async () => {
        expect(await open('mala', engine.url)).toBeUndefined();
        expect(await open(engine.token, 'https://otra.web')).toBeUndefined();
        expect(await open(engine.token, undefined)).toBeUndefined();
        const socket = await open(engine.token, engine.url);
        expect(socket).toBeDefined();
        socket.close();
    });

    it('no contesta si se llega con otro nombre (DNS rebinding)', async () => {
        const status = await new Promise(resolve => http.get(engine.url, { headers: { host: 'malo.com' } }, response => resolve(response.statusCode)));
        expect(status).toBe(403);
        expect(await (await fetch(engine.url)).text()).toBe('hola');
    });

    it('aguanta una dirección imposible, venga de quien venga', async () => {
        const { port } = new URL(engine.url);
        const answer = await new Promise(resolve => {
            const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET // HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${engine.url}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
            socket.once('data', data => resolve(data.toString()));
        });
        expect(answer).toMatch(/^HTTP\/1\.1 403/);
    });

    it('rechaza destinos que no son un servidor', async () => {
        const socket = await open(engine.token, engine.url);
        const ask = message => new Promise(resolve => (socket.once('message', data => resolve(JSON.parse(data))), socket.send(JSON.stringify({ request: 1, type: 'open', alias: 'abcdefgh.invalid', transport: 'udp', ...message }))));
        expect((await ask({ server: 'a b' })).error).toBe('invalid');
        expect((await ask({ server: 'a.com', port: 70_000 })).error).toBe('invalid');
        expect((await ask({ server: 'a.com', transport: 'icmp' })).error).toBe('invalid');
        socket.send('{malo');
        expect((await ask({ server: '', type: 'open' })).error).toBe('invalid');
        socket.close();
    });
});

describe('dirección propia', () => {
    it('firma con la real, y aprende la que ve el servidor', async () => {
        const server = dgram.createSocket('udp4');
        await new Promise(resolve => server.bind(0, '127.0.0.1', resolve));
        const seen = [];
        server.on('message', (data, from) => {
            seen.push(data.toString());
            const via = /^Via: (.*)$/m.exec(data.toString())[1].replace(';rport', ';received=203.0.113.9;rport=61000');
            server.send(`SIP/2.0 401 No\r\nVia: ${via}\r\nCSeq: 1 REGISTER\r\nContent-Length: 0\r\n\r\n`, from.port, from.address);
        });
        const received = [];
        const socket = await openSipSocket({ server: '127.0.0.1', port: server.address().port, transport: 'udp', alias: 'abcdefgh.invalid', onMessage: text => received.push(text), onClose() {} });
        const request = 'REGISTER sip:x SIP/2.0\r\nVia: SIP/2.0/UDP abcdefgh.invalid;branch=z9;rport\r\nContact: <sip:u@abcdefgh.invalid;transport=udp>\r\nCSeq: 1 REGISTER\r\nContent-Length: 0\r\n\r\n';
        socket.send(request);
        await vi.waitFor(() => expect(received).toHaveLength(1));
        expect(seen[0]).toMatch(/Contact: <sip:u@127\.0\.0\.1:\d+;transport=udp>/);
        expect(received[0]).toContain('Via: SIP/2.0/UDP abcdefgh.invalid;branch=z9');
        socket.send(request);
        await vi.waitFor(() => expect(seen).toHaveLength(2));
        expect(seen[1]).toContain('Contact: <sip:u@203.0.113.9:61000;transport=udp>');
        expect(seen[1]).toMatch(/Via: SIP\/2\.0\/UDP 127\.0\.0\.1:\d+/);
        socket.close();
        server.close();
    });
});

it('cierra lo suyo cuando el servidor rechaza la conexión', async () => {
    const reason = await new Promise(resolve => {
        openSipSocket({ server: '127.0.0.1', port: 9, transport: 'udp', alias: 'abcdefgh.invalid', onMessage() {}, onClose: resolve }).then(socket => {
            const close = vi.spyOn(dgram.Socket.prototype, 'close');
            socket.send('OPTIONS sip:x SIP/2.0\r\nVia: SIP/2.0/UDP abcdefgh.invalid;branch=z\r\nCSeq: 1 OPTIONS\r\n\r\n');
            vi.waitFor(() => expect(close).toHaveBeenCalled()).then(() => close.mockRestore());
        });
    });
    expect(reason).toBe('ECONNREFUSED');
});

describe('RTP', () => {
    async function pair() {
        const heard = { a: [], b: [] };
        const a = createMedia({ address: '127.0.0.1', onAudio: (n, samples) => heard.a.push([n, samples]) });
        const b = createMedia({ address: '127.0.0.1', onAudio: (n, samples) => heard.b.push([n, samples]) });
        await Promise.all([a.open(), b.open()]);
        a.accept(b.answer(a.offer()));
        return { a, b, heard, close: () => (a.close(), b.close()) };
    }

    it('lleva la voz y la cuenta', async () => {
        const { a, b, heard, close } = await pair();
        for (let i = 0; i < 10; i++) a.send(frame);
        await vi.waitFor(() => expect(heard.b).toHaveLength(10));
        expect(Math.abs(heard.b[0][1][5] - frame[5])).toBeLessThan(500);
        expect(b.stats()).toMatchObject({ received: 10, lost: 0, codec: 'PCMA' });
        expect(Number(a.stats().local.split(':')[1]) % 2).toBe(0);
        close();
    });

    const rtp = (first, sequence, ...rest) => Buffer.from([first, 8, 0, sequence, 0, 0, 0, 0, 0, 0, 0, 1, ...rest]);
    const listen = async () => {
        const socket = dgram.createSocket('udp4');
        await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve));
        return socket;
    };

    it('ignora paquetes cortados, y no deja que un extraño se quede la llamada', async () => {
        const [peer, stranger] = [await listen(), await listen()];
        const heard = [];
        const media = createMedia({ address: '127.0.0.1', onAudio: number => heard.push(number) });
        await media.open();
        const port = Number(/m=audio (\d+)/.exec(media.offer())[1]);
        media.accept(`v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio ${peer.address().port} RTP/AVP 8\r\n`);
        const send = (socket, packet) => new Promise(resolve => socket.send(packet, port, '127.0.0.1', resolve));
        await send(stranger, rtp(0x90, 1, 0));
        await send(stranger, rtp(0x90, 1, 0, 0, 0xff, 0xff, 1));
        await send(stranger, rtp(0xa0, 1, 0xff));
        await send(stranger, rtp(0x80, 2, 1, 2));
        await send(peer, rtp(0x80, 3, 1, 2));
        await send(stranger, rtp(0x80, 4, 1, 2));
        await send(peer, rtp(0x80, 5, 1, 2));
        await vi.waitFor(() => expect(heard).toEqual([2, 3, 5]));
        expect(media.stats().remote).toBe(`127.0.0.1:${peer.address().port}`);
        expect(media.tones).toBe(false);
        media.close();
        peer.close();
        stranger.close();
    });

    it('no acepta un puerto imposible', () => {
        const media = createMedia({ address: '127.0.0.1', onAudio() {} });
        for (const port of ['99999', '-1', 'x']) expect(media.accept(`v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio ${port} RTP/AVP 8\r\n`)).toBe(false);
        media.close();
    });

    it('en espera no se oye a nadie, y al volver sí', async () => {
        const { a, b, heard, close } = await pair();
        a.accept(b.answer(a.offer(true)));
        expect([a.stats().direction, b.stats().direction]).toEqual(['sendonly', 'recvonly']);
        a.send(frame);
        b.send(frame);
        await vi.waitFor(() => expect(heard.b).toHaveLength(1));
        expect(Math.max(...heard.b[0][1].map(Math.abs))).toBeLessThan(10);
        expect(heard.a).toHaveLength(0);
        a.accept(b.answer(a.offer(false)));
        b.send(frame);
        await vi.waitFor(() => expect(heard.a).toHaveLength(1));
        close();
    });

    it('manda los tonos como dice el RFC 4733', async () => {
        const peer = dgram.createSocket('udp4');
        await new Promise(resolve => peer.bind(0, '127.0.0.1', resolve));
        const packets = [];
        peer.on('message', data => packets.push(data));
        const media = createMedia({ address: '127.0.0.1', onAudio() {} });
        await media.open();
        media.offer();
        media.accept(`v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio ${peer.address().port} RTP/AVP 8 96\r\na=rtpmap:96 telephone-event/8000\r\n`);
        expect(media.dtmf('5')).toBe(true);
        for (let i = 0; i < 14; i++) media.send(frame);
        await vi.waitFor(() => expect(packets).toHaveLength(11));
        const tones = packets.slice(0, 10);
        expect(new Set(tones.map(data => data.readUInt32BE(4))).size).toBe(1);
        expect(tones.every(data => (data[1] & 0x7f) === 96 && data[12] === 5)).toBe(true);
        expect(tones.map(data => data[13] >> 7)).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1, 1]);
        expect(packets[10][1] & 0x7f).toBe(8);
        media.close();
        peer.close();
    });
});
