import { createMedia } from './media.js';
import { openSipSocket } from './sip-socket.js';

const HEADER = 4;
const HOST = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*\.?$|^[0-9a-f:]+$/i;
const ALIAS = /^[a-z0-9]{8,32}\.invalid$/;

/**
 * Lo que habla la ventana con el motor. Texto en JSON para la señalización y las órdenes; binario para la voz: un byte con
 * la llamada, uno libre, dos con el número de paquete y las muestras de 16 bits.
 *
 * Abrir lleva su tiempo: lo que termine cuando ya se pidió otra cosa, o cuando la ventana se fue, se cierra solo.
 * @param {(data: string | Buffer) => void} send
 */
export function createSession(send) {
    const medias = new Map();
    let sip;
    let opening = 0;
    let nextMedia = 1;
    let closed = false;

    const reply = message => send(JSON.stringify(message));

    function audio(id, sequence, samples) {
        const frame = Buffer.alloc(HEADER + samples.length * 2);
        frame[0] = id;
        frame.writeUInt16LE(sequence, 2);
        samples.forEach((sample, index) => frame.writeInt16LE(sample, HEADER + index * 2));
        send(frame);
    }

    function closeSip() {
        opening += 1;
        sip?.close();
        sip = undefined;
    }

    const actions = {
        async open({ server, port, transport, alias }) {
            const validPort = port === undefined || (Number.isInteger(port) && port > 0 && port < 65_536);
            if (!HOST.test(server) || !validPort || !['udp', 'tcp'].includes(transport) || !ALIAS.test(alias)) return { error: 'invalid' };
            closeSip();
            const turn = opening;
            const opened = await openSipSocket({
                server,
                port,
                transport,
                alias,
                onMessage: text => reply({ type: 'sip', text }),
                onWire: (outgoing, text) => reply({ type: 'wire', outgoing, text }),
                onClose: reason => {
                    if (turn !== opening) return;
                    sip = undefined;
                    reply({ type: 'closed', reason });
                }
            });
            if (turn !== opening) {
                opened.close();
                return { error: 'cancelled' };
            }
            sip = opened;
            return { local: sip.local, remote: sip.remote };
        },
        close: () => closeSip(),
        sip({ text }) {
            if (!sip || typeof text !== 'string') return { error: 'closed' };
            sip.send(text);
        },
        async 'media.open'() {
            if (!sip) return { error: 'closed' };
            const id = nextMedia;
            nextMedia = (nextMedia % 255) + 1;
            const media = createMedia({ address: sip.address, onAudio: (sequence, samples) => audio(id, sequence, samples) });
            await media.open();
            if (closed) {
                media.close();
                return { error: 'closed' };
            }
            medias.set(id, media);
            return { media: id };
        },
        'media.offer': ({ media, hold }) => ({ sdp: medias.get(media)?.offer(hold) }),
        'media.answer': ({ media, sdp, hold }) => ({ sdp: medias.get(media)?.answer(sdp, hold), tones: medias.get(media)?.tones }),
        'media.accept': ({ media, sdp }) => ({ ok: medias.get(media)?.accept(sdp), tones: medias.get(media)?.tones }),
        'media.dtmf': ({ media, digits }) => ({ ok: medias.get(media)?.dtmf(digits) }),
        'media.stats': ({ media }) => ({ stats: medias.get(media)?.stats() }),
        'media.close'({ media }) {
            medias.get(media)?.close();
            medias.delete(media);
        }
    };

    return {
        async text(data) {
            let message;
            try {
                message = JSON.parse(data);
            } catch {
                return;
            }
            if (!Object.hasOwn(actions, message?.type)) return;
            let result;
            try {
                result = await actions[message.type](message);
            } catch (error) {
                result = { error: error.code ?? 'failed' };
            }
            if (message.request) reply({ type: 'reply', request: message.request, ...result });
        },
        binary(data) {
            if (data.length <= HEADER) return;
            const samples = new Int16Array((data.length - HEADER) >> 1);
            samples.forEach((_, index) => (samples[index] = data.readInt16LE(HEADER + index * 2)));
            medias.get(data[0])?.send(samples);
        },
        close() {
            closed = true;
            closeSip();
            medias.forEach(media => media.close());
            medias.clear();
        }
    };
}
