const MAX_MESSAGE = 65_536;
const T1 = 500;
const T2 = 4000;

/**
 * El primer valor de una cabecera.
 * @param {string} text
 * @param {string} name Nombre largo.
 * @param {string} [short] Forma corta.
 */
export function header(text, name, short) {
    const names = short ? `(?:${name}|${short})` : name;
    return new RegExp(`^${names}\\s*:\\s*(.*)$`, 'im').exec(text.split('\r\n\r\n', 1)[0])?.[1].trim();
}

/** Cambia las líneas de cabecera sin tocar el cuerpo, que tiene la longitud ya contada. */
export function rewriteHeaders(text, change) {
    const end = text.indexOf('\r\n\r\n');
    if (end < 0) return text;
    return text.slice(0, end).split('\r\n').map(change).join('\r\n') + text.slice(end);
}

/**
 * TCP es un chorro de bytes: corta los mensajes por su Content-Length y se salta las líneas vacías de «sigo aquí».
 * `push` devuelve false si aquello no es SIP.
 * @param {(text: string) => void} onText
 */
export function createFramer(onText) {
    let buffer = Buffer.alloc(0);
    return {
        push(data) {
            buffer = Buffer.concat([buffer, data]);
            for (;;) {
                let start = 0;
                while (buffer[start] === 13 || buffer[start] === 10) start += 1;
                if (start) buffer = buffer.subarray(start);
                const end = buffer.indexOf('\r\n\r\n');
                if (end < 0) return buffer.length <= MAX_MESSAGE;
                const length = Number(header(buffer.toString('utf8', 0, end + 4), 'content-length', 'l') ?? 0);
                if (!Number.isInteger(length) || length < 0 || length > MAX_MESSAGE) return false;
                const total = end + 4 + length;
                if (buffer.length < total) return true;
                const text = buffer.toString('utf8', 0, total);
                buffer = buffer.subarray(total);
                onText(text);
            }
        }
    };
}

/**
 * UDP pierde paquetes y SIP.js no repite, porque está pensado para WebSocket. Esto repite cada petición hasta que
 * haya respuesta, con los tiempos del RFC 3261 (temporizadores A y E). Los 200 de una llamada sí los repite él.
 */
export function createRetransmitter(write) {
    const pending = new Map();
    const branch = text => /;\s*branch=([^;,\s]+)/i.exec(header(text, 'via', 'v') ?? '')?.[1];
    const method = text => header(text, 'cseq')?.split(/\s+/)[1]?.toUpperCase();

    function schedule(key, text, { invite }) {
        cancel(key);
        const entry = { wait: T1, spent: 0, invite };
        const again = () => {
            entry.spent += entry.wait;
            if (entry.spent >= 64 * T1) return cancel(key);
            write(text);
            entry.wait = invite ? entry.wait * 2 : Math.min(entry.wait * 2, T2);
            entry.timer = setTimeout(again, entry.wait);
        };
        entry.timer = setTimeout(again, entry.wait);
        pending.set(key, entry);
    }

    function cancel(key) {
        clearTimeout(pending.get(key)?.timer);
        pending.delete(key);
    }

    return {
        sent(text) {
            if (text.startsWith('SIP/2.0 ') || text.startsWith('ACK ')) return;
            schedule(`${branch(text)} ${method(text)}`, text, { invite: method(text) === 'INVITE' });
        },
        /** Una respuesta detiene las repeticiones. Un «recibido, espera» solo detiene las del INVITE; las demás siguen, más despacio. */
        received(text) {
            if (!text.startsWith('SIP/2.0 ')) return;
            const key = `${branch(text)} ${method(text)}`;
            const entry = pending.get(key);
            const provisional = text.startsWith('SIP/2.0 1');
            if (!entry) return;
            if (!provisional || entry.invite) cancel(key);
            else entry.wait = T2;
        },
        stop() {
            [...pending.keys()].forEach(cancel);
        }
    };
}
