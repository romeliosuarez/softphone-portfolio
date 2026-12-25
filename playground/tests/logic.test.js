import { describe, expect, it } from 'vitest';
import { createAccountStore, nextMidnight, parseServer, readAccount, socketUrl, targetUri } from '../../component/client/account.js';
import { createJitterBuffer } from '../../component/client/audio/jitter-buffer.js';
import { createDirectory } from '../../component/client/directory.js';
import { createLog, describe as summarize, matches, toText } from '../../component/client/log.js';
import en from '../../strings/en.js';
import es from '../../strings/es.js';

function memory() {
    const data = new Map();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key), data };
}

describe('caducidad de la cuenta', () => {
    const at = (h, m = 0, s = 0) => new Date(2026, 11, 24, h, m, s).getTime();

    it('vale hasta las 12 de la noche y ni un segundo más', () => {
        const storage = memory();
        createAccountStore(storage, () => at(9)).save({ username: 'u' });
        expect(createAccountStore(storage, () => at(23, 59, 59)).load()).toEqual({ username: 'u' });
        const late = createAccountStore(storage, () => at(24));
        expect(late.expired).toBe(true);
        expect(late.load()).toBeUndefined();
        expect(storage.data.size).toBe(0);
    });

    it('guardada a las 23:59 dura un minuto, y justo a medianoche un día entero', () => {
        expect(nextMidnight(at(23, 59)) - at(23, 59)).toBe(60_000);
        expect(nextMidnight(at(24)) - at(24)).toBe(86_400_000);
    });

    it('aguanta un almacenamiento dañado o bloqueado', () => {
        const storage = memory();
        storage.setItem('softphone-config', '{"account":1}');
        expect(createAccountStore(storage).load()).toBeUndefined();
        const blocked = { getItem() { throw new Error(); }, setItem() { throw new Error(); }, removeItem() { throw new Error(); } };
        const store = createAccountStore(blocked);
        store.save({ username: 'u' });
        expect(store.load()).toEqual({ username: 'u' });
        store.clear();
    });
});

describe('formulario', () => {
    const values = { server: 'pbx.com', port: '', path: '/ws', username: '100', password: 'x', transport: 'udp', authUser: '', domain: '', displayName: '' };

    it('entiende las formas de escribir el servidor', () => {
        expect(parseServer('sip:PBX.com:5070')).toMatchObject({ host: 'pbx.com', port: '5070' });
        expect(parseServer('wss://pbx.com:8089/ws')).toMatchObject({ scheme: 'wss', port: '8089', path: '/ws' });
        expect(parseServer('hola que tal')).toBeUndefined();
    });

    it('completa lo que falta', () => {
        const { account } = readAccount(values, ['udp']);
        expect(account).toMatchObject({ server: 'pbx.com', port: undefined, authUser: '100', domain: 'pbx.com' });
        expect(socketUrl(readAccount({ ...values, transport: 'wss', port: '8089' }, ['wss']).account)).toBe('wss://pbx.com:8089/ws');
        expect(socketUrl(readAccount({ ...values, server: 'ws://127.0.0.1:5066/', transport: 'wss' }, ['wss']).account)).toBe('ws://127.0.0.1:5066/');
    });

    it('señala cada campo malo', () => {
        const { errors } = readAccount({ ...values, server: '', port: '99999', username: 'a b', password: '' }, ['udp']);
        expect(errors).toEqual({ server: 'required', port: 'port', username: 'username', password: 'required' });
        expect(readAccount(values, ['wss']).errors).toEqual({ transport: 'required' });
    });
});

it('un servidor largo y mal escrito no congela la pantalla', () => {
    const values = { port: '', path: '', username: '100', password: 'x', transport: 'udp', authUser: '', domain: '', displayName: '' };
    const start = performance.now();
    expect(readAccount({ ...values, server: `${'a'.repeat(200)},` }, ['udp']).errors).toEqual({ server: 'server' });
    expect(performance.now() - start).toBeLessThan(100);
    expect(readAccount({ ...values, server: 'mi_pbx.sede-1.empresa.com.' }, ['udp']).account.server).toBe('mi_pbx.sede-1.empresa.com.');
    expect(readAccount({ ...values, server: 'pbx.com', username: 'a%b' }, ['udp']).errors).toEqual({ username: 'username' });
});

describe('a quién se llama', () => {
    it.each([
        ['+34 600 12-34.56', 'sip:+34600123456@pbx.com'],
        ['101', 'sip:101@pbx.com'],
        ['*72#', 'sip:*72%23@pbx.com'],
        ['sip:ana@otra.com', 'sip:ana@otra.com'],
        ['ana perez', undefined],
        ['a@b@c', undefined],
        ['1>;x', undefined],
        ['', undefined]
    ])('%s → %s', (text, uri) => expect(targetUri(text, 'pbx.com')).toBe(uri));
});

describe('contactos', () => {
    it('reconoce el número escrito de otra forma', () => {
        const directory = createDirectory(memory());
        directory.put({ name: 'Ana', number: '+34 600 123 456', note: '' });
        expect(directory.find('+34600123456').name).toBe('Ana');
        directory.put({ name: 'Ana P.', number: '+34600123456', note: '' });
        expect(directory.contacts).toHaveLength(1);
        expect(directory.find('600')).toBeUndefined();
    });
});

describe('voz a destiempo', () => {
    const frame = value => Int16Array.of(value);

    it('ordena, tapa un hueco y no reproduce lo que llega tarde', () => {
        const buffer = createJitterBuffer();
        [10, 12, 11].forEach(n => buffer.push(n, frame(n)));
        expect([buffer.pull()[0], buffer.pull()[0], buffer.pull()[0]]).toEqual([10, 11, 12]);
        buffer.push(14, frame(14));
        expect(buffer.pull()[0]).toBe(6);
        buffer.push(13, frame(13));
        expect(buffer.pull()[0]).toBe(14);
    });

    it('sigue al dar la vuelta el contador y si la fuente empieza de nuevo', () => {
        const buffer = createJitterBuffer();
        [65_534, 65_535, 0, 1].forEach(n => buffer.push(n, frame(n % 1000)));
        expect(Array.from({ length: 4 }, () => buffer.pull()[0])).toEqual([534, 535, 0, 1]);
        [30_000, 30_001, 30_002].forEach(n => buffer.push(n, frame(7)));
        expect(buffer.pull()[0]).toBe(7);
    });

    it('no acumula retraso', () => {
        const buffer = createJitterBuffer();
        for (let n = 0; n < 60; n++) buffer.push(n, frame(n));
        expect(buffer.size).toBe(12);
        expect(buffer.pull()[0]).toBe(48);
    });
});

describe('logs', () => {
    const request = (cseq, extra = '') => `REGISTER sip:x SIP/2.0\r\nCall-ID: a1\r\nCSeq: ${cseq} REGISTER\r\n${extra}\r\n`;
    const response = (cseq, status) => `SIP/2.0 ${status}\r\nCall-ID: a1\r\nCSeq: ${cseq} REGISTER\r\n\r\n`;

    it('tapa la respuesta a la contraseña y los tonos', () => {
        const entry = summarize(request(2, 'Authorization: Digest username="u", response="abc123", nc=1\r\n'));
        expect(entry).toMatchObject({ method: 'REGISTER', target: 'x' });
        expect(entry.text).not.toContain('abc123');
        expect(summarize('INFO sip:x SIP/2.0\r\nCSeq: 1 INFO\r\n\r\nSignal=7\r\nDuration=160').text).toMatch(/Signal=…\r\nDuration=160/);
    });

    it('mete cada respuesta en su petición', () => {
        let clock = 1000;
        const log = createLog(() => {}, () => (clock += 10));
        log.sip(true, request(1));
        log.sip(false, response(1, '401 Unauthorized'));
        log.sip(true, request(2));
        log.sip(false, response(2, '100 Trying'));
        log.sip(false, response(2, '200 OK'));
        expect(log.entries.map(entry => [entry.kind, entry.replies.map(reply => reply.code)])).toEqual([['ok', [100, 200]], ['challenge', [401]]]);
        expect(log.entries[1].replies[0].at - log.entries[1].at).toBe(10);
        log.clear();
        log.sip(false, response(2, '403 Forbidden'));
        expect(log.entries).toMatchObject([{ method: 'REGISTER', outgoing: true, kind: 'error' }]);
    });

    it('filtra, y lo exporta en orden', () => {
        let clock = 0;
        const log = createLog(() => {}, () => (clock += 1));
        log.event('info', 'connecting', { server: 'x' });
        log.sip(true, request(1));
        log.event('error', 'registerFailed');
        log.sip(false, response(1, '403 Forbidden'));
        const count = filter => log.entries.filter(entry => matches(entry, filter)).length;
        expect(['all', 'sip', 'event', 'errors'].map(count)).toEqual([3, 1, 2, 2]);
        const text = toText(log.entries, ({ name }) => name);
        expect(text.match(/# \w+|>>>|<<</g)).toEqual(['# connecting', '>>>', '# registerFailed', '<<<']);
    });
});

it('los dos idiomas tienen los mismos textos', () => {
    const keys = (value, prefix = '') => Object.entries(value).flatMap(([key, inner]) => (typeof inner === 'object' ? keys(inner, `${prefix}${key}.`) : `${prefix}${key}`));
    expect(keys(es)).toEqual(keys(en));
});
