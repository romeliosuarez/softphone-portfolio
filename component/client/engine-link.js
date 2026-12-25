const HEADER = 4;

/**
 * El cable con el motor de la app de escritorio: órdenes con respuesta, mensajes SIP y voz en binario.
 * @param {string} url
 */
export function createEngineLink(url) {
    const waiting = new Map();
    const listeners = new Map();
    let socket;
    let opening;
    let requests = 0;
    const link = { onSip: undefined, onWire: undefined, onClosed: undefined };

    function open() {
        if (socket?.readyState === WebSocket.OPEN) return Promise.resolve();
        opening ??= new Promise((resolve, reject) => {
            socket = new WebSocket(url);
            socket.binaryType = 'arraybuffer';
            socket.onopen = () => resolve();
            socket.onmessage = ({ data }) => (typeof data === 'string' ? receive(JSON.parse(data)) : voice(data));
            socket.onclose = () => {
                opening = undefined;
                waiting.forEach(({ reject: fail }) => fail(new Error('engine')));
                waiting.clear();
                reject(new Error('engine'));
                link.onClosed?.('engine');
            };
        }).finally(() => (opening = undefined));
        return opening;
    }

    function receive({ type, request, error, ...message }) {
        if (type === 'sip') return link.onSip?.(message.text);
        if (type === 'wire') return link.onWire?.(message.outgoing, message.text);
        if (type === 'closed') return link.onClosed?.(message.reason);
        const { resolve, reject } = waiting.get(request) ?? {};
        waiting.delete(request);
        if (error) reject?.(new Error(error));
        else resolve?.(message);
    }

    function voice(data) {
        const view = new DataView(data);
        listeners.get(view.getUint8(0))?.(view.getUint16(2, true), new Int16Array(data, HEADER));
    }

    return Object.assign(link, {
        async request(type, message = {}) {
            await open();
            return new Promise((resolve, reject) => {
                const request = ++requests;
                waiting.set(request, { resolve, reject });
                socket.send(JSON.stringify({ ...message, type, request }));
            });
        },
        sendSip: text => socket.send(JSON.stringify({ type: 'sip', text })),
        sendVoice(media, samples) {
            if (socket?.readyState !== WebSocket.OPEN) return;
            const frame = new Uint8Array(HEADER + samples.byteLength);
            frame[0] = media;
            frame.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), HEADER);
            socket.send(frame);
        },
        listen: (media, onVoice) => listeners.set(media, onVoice),
        unlisten: media => listeners.delete(media)
    });
}
