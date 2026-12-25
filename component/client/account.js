const KEY = 'softphone-config';
const HOST = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*\.?$/i;
const USER = /^(?:[\w.!~*'()&=+$,;?/#-]|%[0-9a-f]{2})+$/i;

/**
 * Las 12 de la noche que vienen, en la hora de este equipo.
 * @param {number} [now] Milisegundos.
 * @returns {number}
 */
export function nextMidnight(now = Date.now()) {
    const date = new Date(now);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

/**
 * La cuenta SIP guardada en el navegador. Caduca a medianoche: pasada la hora se borra y no se devuelve.
 * Si el almacenamiento está bloqueado, dañado o lleno, la cuenta vale solo para esta sesión.
 * @param {Storage} [storage]
 * @param {() => number} [now] Reloj, para las pruebas.
 */
export function createAccountStore(storage, now = Date.now) {
    let saved;
    try {
        saved = JSON.parse(storage?.getItem(KEY) ?? 'null') ?? undefined;
    } catch {
        saved = undefined;
    }
    if (typeof saved?.account !== 'object' || typeof saved?.expiresAt !== 'number') saved = undefined;

    function clear() {
        saved = undefined;
        try {
            storage?.removeItem(KEY);
        } catch {}
    }

    return {
        clear,
        get expiresAt() {
            return saved?.expiresAt;
        },
        get expired() {
            return Boolean(saved) && now() >= saved.expiresAt;
        },
        /** La que se está usando, aunque ya haya pasado la hora: una llamada en curso la necesita hasta colgar. */
        get current() {
            return saved?.account;
        },
        load() {
            if (!saved || now() >= saved.expiresAt) {
                clear();
                return undefined;
            }
            return saved.account;
        },
        save(account) {
            saved = { account, expiresAt: nextMidnight(now()) };
            try {
                storage?.setItem(KEY, JSON.stringify(saved));
            } catch {}
        }
    };
}

/**
 * Entiende lo que se suele pegar en «servidor»: `pbx.com`, `sip:pbx.com:5070` o `wss://pbx.com:8089/ws`.
 * @param {string} text
 * @returns {{ scheme?: string, host: string, port?: string, path?: string } | undefined}
 */
export function parseServer(text) {
    const match = /^(?:(sips?|wss?):(?:\/\/)?)?([^:/\s]+)(?::(\d+))?(\/\S*)?$/i.exec(text.trim());
    if (!match) return undefined;
    const [, scheme, host, port, path] = match;
    return { scheme: scheme?.toLowerCase(), host: host.toLowerCase(), port, path };
}

/**
 * Pasa el formulario a cuenta. La conexión va cifrada salvo que se escriba `ws://` a propósito, que sirve para una
 * centralita en este mismo equipo.
 * @param {Record<string, string>} values Campos del formulario.
 * @param {string[]} transports Transportes disponibles.
 * @returns {{ account: object } | { errors: Record<string, string> }} Los errores llevan un código por campo.
 */
export function readAccount(values, transports) {
    const errors = {};
    const parsed = parseServer(values.server);
    if (!values.server.trim()) errors.server = 'required';
    else if (!parsed || !HOST.test(parsed.host)) errors.server = 'server';
    const port = parsed?.port ?? values.port.trim();
    if (port && !(/^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65_536)) errors.port = 'port';
    const username = values.username.trim();
    if (!username) errors.username = 'required';
    else if (!USER.test(username)) errors.username = 'username';
    if (!values.password) errors.password = 'required';
    const domain = values.domain.trim().toLowerCase();
    if (domain && !HOST.test(domain)) errors.domain = 'server';
    if (!transports.includes(values.transport)) errors.transport = 'required';
    if (Object.keys(errors).length) return { errors };
    const path = parsed.path ?? (values.path.trim() || '/');
    return {
        account: {
            server: parsed.host,
            port: port ? Number(port) : undefined,
            transport: values.transport,
            secure: parsed.scheme !== 'ws',
            path: path.startsWith('/') ? path : `/${path}`,
            username,
            password: values.password,
            authUser: values.authUser.trim() || username,
            domain: domain || parsed.host,
            displayName: values.displayName.trim()
        }
    };
}

/**
 * Dirección del WebSocket de una cuenta.
 * @returns {string}
 */
export const socketUrl = ({ secure, server, port, path }) => `${secure ? 'wss' : 'ws'}://${server}${port ? `:${port}` : ''}${path}`;

/**
 * De lo que se teclea a una dirección SIP: un teléfono sin adornos, una extensión o `alguien@otro.com`. Los códigos
 * como `*72#` llevan `#`, que en una dirección SIP va escapado.
 * @param {string} text
 * @param {string} domain El que se pone si no se escribe otro.
 * @returns {string | undefined}
 */
export function targetUri(text, domain) {
    const value = text.trim().replace(/^sips?:/i, '');
    const [user, host = domain, extra] = value.split('@');
    const clean = /^[+\d][\d\s().-]*$/.test(user) ? user.replace(/[\s().-]/g, '') : user;
    if (extra !== undefined || !clean || !USER.test(clean) || !/^[\w.-]+(:\d+)?$/.test(host)) return undefined;
    return `sip:${clean.replaceAll('#', '%23')}@${host}`;
}
