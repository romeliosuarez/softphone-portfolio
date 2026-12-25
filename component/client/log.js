const MAX = 200;

const read = (text, name) => new RegExp(`^${name}\\s*:\\s*(.*)$`, 'im').exec(text.split('\r\n\r\n', 1)[0])?.[1].trim();

/**
 * Tapa lo que no debe salir en pantalla ni en el archivo: la respuesta a la contraseña y los tonos, que pueden ser un PIN.
 * @param {string} text
 */
export const redact = text => text.replace(/(response=")[^"]*/gi, '$1…').replace(/^(Signal\s*=\s*).+$/gim, '$1…');

const kindOf = code => (code < 200 ? 'progress' : code < 300 ? 'ok' : code === 401 || code === 407 ? 'challenge' : 'error');

/**
 * Lee de un mensaje SIP lo que enseña la lista. Las respuestas llevan `code`; las peticiones, `target`. Una respuesta
 * tiene el mismo Call-ID y CSeq que su petición: eso es `key`, y con ella se emparejan.
 * @param {string} raw
 */
export function describe(raw) {
    const text = redact(raw).trim();
    const [first] = text.split('\r\n', 1);
    const [number, method] = (read(text, 'cseq') ?? '').split(/\s+/);
    const status = /^SIP\/2\.0 (\d{3}) ?(.*)$/.exec(first);
    const key = `${read(text, '(?:call-id|i)')} ${number} ${method}`;
    if (status) return { key, method, code: Number(status[1]), reason: status[2], kind: kindOf(Number(status[1])), text };
    const [name, target = ''] = first.split(' ');
    return { key, method: name, target: target.replace(/^sips?:/i, '').split(';')[0], text };
}

/**
 * El registro de lo que pasa: cada petición SIP con sus respuestas dentro, y los avisos del propio teléfono. Vive en
 * memoria: se pierde al cerrar. `version` cambia cuando una entrada recibe algo nuevo.
 * @param {() => void} onChange
 * @param {() => number} [now] Reloj, para las pruebas.
 */
export function createLog(onChange, now = Date.now) {
    let entries = [];
    let id = 0;

    function put(entry) {
        entries = [{ id: ++id, version: 0, at: now(), ...entry }, ...entries].slice(0, MAX);
        onChange();
    }

    return {
        get entries() {
            return entries;
        },
        /**
         * Apunta un mensaje. Una respuesta sin su petición, porque se vació la lista, sale sola.
         * @param {boolean} outgoing Si sale de este teléfono.
         * @param {string} raw
         */
        sip(outgoing, raw) {
            const { key, code, ...message } = describe(raw);
            if (code === undefined) return put({ type: 'sip', key, outgoing, replies: [], ...message });
            const reply = { at: now(), code, reason: message.reason, kind: message.kind, text: message.text };
            const request = entries.find(entry => entry.type === 'sip' && entry.key === key && entry.outgoing !== outgoing);
            if (!request) return put({ type: 'sip', key, outgoing: !outgoing, method: message.method, target: '', kind: reply.kind, replies: [reply] });
            request.replies.push(reply);
            request.kind = reply.kind;
            request.version += 1;
            onChange();
        },
        /**
         * Apunta un aviso.
         * @param {'info' | 'ok' | 'error'} level
         * @param {string} name Clave de `strings.logs.events`.
         * @param {object} [values] Lo que rellena ese texto.
         */
        event(level, name, values = {}) {
            put({ type: 'event', kind: level, name, values });
        },
        clear() {
            entries = [];
            onChange();
        }
    };
}

/**
 * Si una entrada pasa el filtro.
 * @param {object} entry
 * @param {'all' | 'sip' | 'event' | 'errors'} filter
 */
export const matches = ({ type, kind }, filter) => filter === 'all' || (filter === 'errors' ? kind === 'error' : type === filter);

/**
 * Todo en texto y en orden, para mandárselo a quien lleve la centralita.
 * @param {object[]} entries
 * @param {(entry: object) => string} sentence Texto de un aviso.
 * @returns {string}
 */
export function toText(entries, sentence) {
    const blocks = entries.flatMap(entry => {
        if (entry.type === 'event') return [{ at: entry.at, id: entry.id, head: `# ${sentence(entry)}` }];
        const request = entry.text ? [{ at: entry.at, id: entry.id, head: entry.outgoing ? '>>>' : '<<<', text: entry.text }] : [];
        return [...request, ...entry.replies.map(reply => ({ at: reply.at, id: entry.id, head: entry.outgoing ? '<<<' : '>>>', text: reply.text }))];
    });
    return blocks
        .sort((a, b) => a.at - b.at || a.id - b.id)
        .map(({ at, head, text }) => `${new Date(at).toISOString()} ${head}\n${text ? `${text.replaceAll('\r\n', '\n')}\n` : ''}`)
        .join('\n');
}
