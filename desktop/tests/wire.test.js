import { describe, expect, it, vi } from 'vitest';
import { CODECS } from '../engine/g711.js';
import { answerDirection, buildSdp, parseSdp } from '../engine/sdp.js';
import { createFramer, createRetransmitter, header, rewriteHeaders } from '../engine/sip-wire.js';

const message = (first, headers, body = '') => [first, ...headers, `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');

describe('G.711', () => {
    it('da los bytes de referencia', () => {
        const [alaw, ulaw] = CODECS;
        expect([...ulaw.encode(Int16Array.of(0, 32_767, -32_768))]).toEqual([0xff, 0x80, 0x00]);
        expect([...alaw.encode(Int16Array.of(0, 32_767, -32_768))]).toEqual([0xd5, 0xaa, 0x2a]);
        expect(ulaw.decode(Buffer.from([0x80, 0x00, 0xff]))).toEqual(Int16Array.of(32_124, -32_124, 0));
        expect(alaw.decode(Buffer.from([0xaa, 0x2a, 0xd5]))).toEqual(Int16Array.of(32_256, -32_256, 8));
    });

    it.each(CODECS)('$name vuelve a su byte y se parece al original', codec => {
        const bytes = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
        const again = codec.encode(codec.decode(bytes));
        expect([...again].map(byte => (byte === 0xff && codec.name === 'PCMU' ? 0x7f : byte))).toEqual([...bytes].map(byte => (byte === 0xff && codec.name === 'PCMU' ? 0x7f : byte)));
        const wave = Int16Array.from({ length: 160 }, (_, i) => Math.sin(i / 5) * 12_000);
        const heard = codec.decode(codec.encode(wave));
        wave.forEach((sample, i) => expect(Math.abs(sample - heard[i])).toBeLessThan(Math.abs(sample) * 0.05 + 20));
    });
});

describe('SDP', () => {
    it('lee lo que escribe', () => {
        const sdp = buildSdp({ id: 1, version: 2, address: '10.0.0.2', port: 4000, direction: 'sendrecv' });
        expect(parseSdp(sdp)).toMatchObject({ address: '10.0.0.2', port: 4000, eventPayload: 101, direction: 'sendrecv' });
    });

    it('respeta el orden de códecs del otro y rechaza lo que no sabe', () => {
        const base = 'v=0\r\no=- 1 1 IN IP4 1.2.3.4\r\ns=-\r\nc=IN IP4 1.2.3.4\r\nt=0 0\r\n';
        expect(parseSdp(`${base}m=audio 9000 RTP/AVP 18 0 8\r\n`).codec.name).toBe('PCMU');
        expect(parseSdp(`${base}m=audio 9000 RTP/AVP 18\r\n`)).toBeUndefined();
        expect(parseSdp(`${base}m=audio 9000 UDP/TLS/RTP/SAVPF 0\r\n`)).toBeUndefined();
        expect(parseSdp(`${base}m=audio 9000 RTP/AVP 0\r\na=sendonly\r\n`).direction).toBe('sendonly');
    });

    it('contesta con la dirección contraria', () => {
        expect(answerDirection('sendonly', false)).toBe('recvonly');
        expect(answerDirection('sendrecv', true)).toBe('sendonly');
        expect(answerDirection('sendonly', true)).toBe('inactive');
    });
});

describe('SIP sobre TCP', () => {
    it('corta los mensajes lleguen como lleguen', () => {
        const all = Buffer.from(message('INVITE sip:a SIP/2.0', ['Call-ID: 1'], 'ñandú') + '\r\n\r\n' + message('BYE sip:a SIP/2.0', ['Call-ID: 2']));
        for (const size of [1, 7, all.length]) {
            const seen = [];
            const framer = createFramer(text => seen.push(text));
            for (let at = 0; at < all.length; at += size) expect(framer.push(all.subarray(at, at + size))).toBe(true);
            expect(seen.map(text => header(text, 'call-id', 'i'))).toEqual(['1', '2']);
            expect(seen[0].endsWith('ñandú')).toBe(true);
        }
    });

    it('corta con quien no habla SIP', () => {
        const framer = createFramer(() => {});
        expect(framer.push(Buffer.alloc(70_000, 65))).toBe(false);
        expect(createFramer(() => {}).push(Buffer.from('X\r\nContent-Length: 99999999\r\n\r\n'))).toBe(false);
    });

    it('cambia cabeceras y deja el cuerpo', () => {
        expect(rewriteHeaders(message('A', ['Via: x.invalid'], 'x.invalid'), line => line.replaceAll('x.invalid', '1.1.1.1'))).toContain('Via: 1.1.1.1\r\nContent-Length: 9\r\n\r\nx.invalid');
    });
});

describe('repeticiones por UDP', () => {
    const request = (method, branch = 'z1') => message(`${method} sip:a SIP/2.0`, [`Via: SIP/2.0/UDP 1.1.1.1;branch=${branch}`, `CSeq: 1 ${method}`]);
    const response = (code, method, branch = 'z1') => message(`SIP/2.0 ${code} X`, [`Via: SIP/2.0/UDP 1.1.1.1;branch=${branch};rport=5`, `CSeq: 1 ${method}`]);

    it('repite hasta la respuesta y se cansa a los 32 s', () => {
        vi.useFakeTimers();
        const write = vi.fn();
        const again = createRetransmitter(write);
        again.sent(request('REGISTER'));
        vi.advanceTimersByTime(1500);
        expect(write).toHaveBeenCalledTimes(2);
        again.received(response(401, 'REGISTER', 'otro'));
        vi.advanceTimersByTime(2000);
        expect(write).toHaveBeenCalledTimes(3);
        again.received(response(200, 'REGISTER'));
        vi.advanceTimersByTime(60_000);
        expect(write).toHaveBeenCalledTimes(3);
        again.sent(request('INVITE'));
        vi.advanceTimersByTime(60_000);
        expect(write).toHaveBeenCalledTimes(3 + 6);
        vi.useRealTimers();
    });

    it('un 100 calla al INVITE, y el ACK no se repite', () => {
        vi.useFakeTimers();
        const write = vi.fn();
        const again = createRetransmitter(write);
        again.sent(request('INVITE'));
        again.received(response(100, 'INVITE'));
        again.sent(request('ACK', 'z2'));
        vi.advanceTimersByTime(60_000);
        expect(write).not.toHaveBeenCalled();
        vi.useRealTimers();
    });
});
