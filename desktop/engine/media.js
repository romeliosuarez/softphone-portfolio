import { randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import { answerDirection, buildSdp, parseSdp } from './sdp.js';

/** 20 ms a 8 kHz. */
const SAMPLES = 160;
const HEADER = 12;
const DIGITS = '0123456789*#ABCD';
const TONE_PACKETS = 8;
const GAP_PACKETS = 5;
/** 200 ms: ningún teléfono manda más de una vez. */
const MAX_PAYLOAD = 1600;

const canSend = direction => direction === 'sendrecv' || direction === 'sendonly';
const canReceive = direction => direction === 'sendrecv' || direction === 'recvonly';

/** La voz de un paquete RTP, sin sus cabeceras opcionales. `undefined` si está cortado o no cuadra. */
function readPayload(packet) {
    if (packet.length <= HEADER || packet[0] >> 6 !== 2) return undefined;
    let start = HEADER + (packet[0] & 0x0f) * 4;
    if (packet[0] & 0x10) {
        if (packet.length < start + 4) return undefined;
        start += 4 + packet.readUInt16BE(start + 2) * 4;
    }
    const end = packet[0] & 0x20 ? packet.length - packet.at(-1) : packet.length;
    return end > start && end - start <= MAX_PAYLOAD ? packet.subarray(start, end) : undefined;
}

/**
 * El audio de una llamada: RTP de ida y vuelta por UDP.
 * @param {object} options
 * @param {string} options.address Dirección propia hacia el servidor. Solo se usa esa: con una VPN, abrir en todas sacaría
 *   la voz por donde no es.
 * @param {(sequence: number, samples: Int16Array) => void} options.onAudio Lo que llega.
 */
export function createMedia({ address, onAudio }) {
    const socket = dgram.createSocket(address.includes(':') ? 'udp6' : 'udp4');
    const id = randomInt(1, 2 ** 31);
    const ssrc = randomInt(0, 2 ** 32 - 1);
    let version = id;
    let sequence = randomInt(0, 2 ** 15);
    let timestamp = randomInt(0, 2 ** 31);
    let started = false;
    let offered;
    let remote;
    let target;
    let latched = false;
    let direction = 'inactive';
    let held = false;
    let tones = [];
    let stats = fresh();

    function fresh() {
        return { received: 0, sent: 0, bytes: 0, jitter: 0, first: undefined, highest: undefined, transit: undefined, source: undefined };
    }

    /** Abre el puerto. RTP va en uno par: se deja elegir al sistema y se repite si toca impar. */
    async function open() {
        for (let attempt = 0; attempt < 20; attempt++) {
            const probe = dgram.createSocket(socket.type);
            const port = await bind(probe, 0);
            await new Promise(resolve => probe.close(resolve));
            if (port % 2) continue;
            try {
                await bind(socket, port);
                break;
            } catch (error) {
                if (error.code !== 'EADDRINUSE') throw error;
            }
        }
        socket.on('message', receive);
        socket.on('error', () => {});
    }

    function bind(target, port) {
        return new Promise((resolve, reject) => {
            target.once('error', reject);
            target.bind(port, address, () => {
                target.off('error', reject);
                resolve(target.address().port);
            });
        });
    }

    /**
     * Tras un router el audio llega desde otra dirección que la anunciada: se responde a la primera que hable. Si después
     * habla la anunciada, manda ella, para que nadie se quede la llamada por colarse antes.
     */
    function receive(packet, from) {
        const payload = remote && readPayload(packet);
        if (!payload || (packet[1] & 0x7f) !== remote.codec.payloadType) return;
        const announced = from.address === remote.address && from.port === remote.port;
        if (!latched || announced) {
            latched = true;
            target = { address: from.address, port: from.port };
        } else if (from.address !== target.address || from.port !== target.port) {
            return;
        }
        const number = packet.readUInt16BE(2);
        count(number, packet.readUInt32BE(4), packet.length, from);
        if (canReceive(direction)) onAudio(number, remote.codec.decode(payload));
    }

    /** Pérdida y variación como las define el RFC 3550. */
    function count(number, stamp, length, from) {
        stats.received += 1;
        stats.bytes += length;
        stats.source = `${from.address}:${from.port}`;
        if (stats.first === undefined) stats.first = stats.highest = number;
        const ahead = (number - (stats.highest & 0xffff) + 0x10000) & 0xffff;
        if (ahead < 0x8000) stats.highest += ahead;
        const transit = performance.now() * 8 - stamp;
        const previous = stats.transit;
        stats.transit = transit;
        if (previous === undefined) return;
        const difference = Math.abs(transit - previous);
        if (difference < 8000) stats.jitter += (difference - stats.jitter) / 16;
    }

    function packet(payloadType, marker, stamp, payload) {
        const header = Buffer.alloc(HEADER);
        header[0] = 0x80;
        header[1] = payloadType | (marker ? 0x80 : 0);
        header.writeUInt16BE(sequence, 2);
        header.writeUInt32BE(stamp >>> 0, 4);
        header.writeUInt32BE(ssrc, 8);
        sequence = (sequence + 1) & 0xffff;
        stats.sent += 1;
        socket.send(Buffer.concat([header, payload]), target.port, target.address, () => {});
    }

    /**
     * Un tono (RFC 4733): los paquetes van al ritmo del micrófono y ocupan el sitio de la voz. El final se repite tres veces
     * por si se pierde.
     */
    function sendTone(tone) {
        const last = tone.step === TONE_PACKETS - 1;
        if (tone.step < TONE_PACKETS) {
            tone.stamp ??= timestamp;
            const payload = Buffer.from([tone.event, (last ? 0x80 : 0) | 10, 0, 0]);
            payload.writeUInt16BE((tone.step + 1) * SAMPLES, 2);
            for (let copy = 0; copy < (last ? 3 : 1); copy++) packet(remote.eventPayload, tone.step === 0, tone.stamp, payload);
        }
        tone.step += 1;
        if (tone.step === TONE_PACKETS + GAP_PACKETS) tones.shift();
    }

    function apply(description) {
        if (remote && (remote.address !== description.address || remote.port !== description.port)) latched = false;
        if (!latched) target = { address: description.address, port: description.port };
        remote = description;
    }

    const local = extra => buildSdp({ id, version: ++version, address, port: socket.address().port, ...extra });

    return {
        open,
        /**
         * Nuestra propuesta. Con la llamada en marcha no se cambia de códec, solo de dirección.
         * @param {boolean} [hold] Pone la llamada en espera.
         */
        offer(hold = false) {
            offered = hold;
            const agreed = remote && { codecs: [remote.codec], eventPayload: remote.eventPayload };
            return local({ ...agreed, direction: hold ? 'sendonly' : 'sendrecv' });
        },
        /** La propuesta del otro y nuestra respuesta. */
        answer(sdp, hold = false) {
            const description = parseSdp(sdp);
            if (!description) return undefined;
            apply(description);
            held = hold;
            direction = answerDirection(description.direction, held);
            return local({ codecs: [description.codec], eventPayload: description.eventPayload, direction });
        },
        /** La respuesta del otro a nuestra propuesta. */
        accept(sdp) {
            const description = parseSdp(sdp);
            if (!description) return false;
            apply(description);
            held = Boolean(offered);
            direction = answerDirection(description.direction, held);
            return true;
        },
        /** Si el otro lado entiende los tonos por el audio. */
        get tones() {
            return remote?.eventPayload !== undefined;
        },
        /**
         * 160 muestras del micrófono. En espera se manda silencio: hay centralitas que cuelgan si no llega nada.
         * @param {Int16Array} samples
         */
        send(samples) {
            if (!remote || !target.port || samples.length !== SAMPLES) return;
            timestamp = (timestamp + SAMPLES) % 2 ** 32;
            if (tones.length) return sendTone(tones[0]);
            if (!canSend(direction)) return;
            const payload = held ? Buffer.alloc(SAMPLES, remote.codec.silence) : remote.codec.encode(samples);
            packet(remote.codec.payloadType, !started, timestamp, payload);
            started = true;
        },
        dtmf(digits) {
            if (remote?.eventPayload === undefined) return false;
            tones.push(...[...digits.toUpperCase()].filter(digit => DIGITS.includes(digit)).map(digit => ({ event: DIGITS.indexOf(digit), step: 0 })));
            return true;
        },
        stats: () => ({
            codec: remote?.codec.name,
            local: `${address}:${socket.address().port}`,
            remote: stats.source ?? (target && `${target.address}:${target.port}`),
            received: stats.received,
            sent: stats.sent,
            lost: stats.first === undefined ? 0 : Math.max(0, stats.highest - stats.first + 1 - stats.received),
            jitter: stats.jitter / 8,
            bytes: stats.bytes,
            direction
        }),
        close() {
            tones = [];
            stats = fresh();
            remote = undefined;
            socket.close();
        }
    };
}
