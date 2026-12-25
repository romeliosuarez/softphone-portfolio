import { Inviter, Registerer, RegistererState, SessionState, UserAgent } from 'sip.js';
import { socketUrl, targetUri } from './account.js';
import { createEngineLink } from './engine-link.js';
import { EngineMedia } from './engine-media.js';
import { EngineTransport } from './engine-transport.js';
import { readStats } from './stats.js';

const EXPIRES = 300;
const ANSWER_MS = 10_000;
const UNREGISTER_MS = 1500;
const RETRY_MS = [2000, 4000, 8000, 15_000, 30_000];
const CONSTRAINTS = { constraints: { audio: true, video: false } };

const REGISTER_REASON = { 401: 'auth', 403: 'auth', 407: 'auth', 404: 'user', 408: 'timeout', 503: 'unreachable' };
const CALL_REASON = { 404: 'unknown', 480: 'unavailable', 408: 'unanswered', 486: 'busy', 600: 'busy', 603: 'declined', 403: 'forbidden', 488: 'codec', 606: 'codec', 484: 'unknown' };

/** Lee un número escapado. Si no se puede, lo deja tal cual: la llamada tiene que sonar igual. */
const decoded = value => {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
};

const token = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => byte.toString(16).padStart(2, '0')).join('');

/** Motivo corto de un error al preparar la llamada. */
const failure = error => {
    if (['NotAllowedError', 'NotFoundError', 'NotReadableError', 'SecurityError'].includes(error?.name)) return 'microphone';
    return error?.message === 'codec' ? 'codec' : 'failed';
};

/**
 * El teléfono sin pantalla: registro, una llamada a la vez y su audio.
 *
 * Avisa por `on.line(línea)`, `on.call(llamada)` (`undefined` al terminar), `on.ended(llamada)`,
 * `on.audio(local, remoto)`, `on.sip(sale, texto)` y `on.event(nivel, nombre, datos)`; los dos últimos, para los logs.
 * @param {object} options
 * @param {string} [options.engineUrl] WebSocket del motor. Sin él solo hay WSS.
 * @param {RTCIceServer[]} options.iceServers
 * @param {object} options.on
 */
export function createPhone({ engineUrl, iceServers, on }) {
    const link = engineUrl && createEngineLink(engineUrl);
    if (link) link.onWire = on.sip;
    let line = { state: 'offline' };
    let current;
    let call;
    let session;
    let turn = 0;
    let farewell = Promise.resolve();

    function setLine(next) {
        line = next;
        on.line(line);
    }

    /**
     * Prepara SIP.js para una cuenta, por WSS o por el motor.
     *
     * El nombre se escapa aquí porque SIP.js lo pone entre comillas sin hacerlo. De sus mensajes internos solo interesan los
     * avisos y los errores. El SIP de los logs lo cuenta el motor cuando lo hay, que es quien sabe lo que viaja de verdad.
     */
    function build(account) {
        const direct = account.transport === 'wss';
        const alias = `${token()}.invalid`;
        const ua = new UserAgent({
            uri: UserAgent.makeURI(`sip:${account.username.replaceAll('#', '%23')}@${account.domain}`),
            authorizationUsername: account.authUser,
            authorizationPassword: account.password,
            displayName: account.displayName.replace(/["\\]/g, '\\$&'),
            contactName: account.username.replace(/[^\w.+-]/g, '') || token(),
            contactParams: { transport: direct ? 'ws' : account.transport },
            viaHost: alias,
            forceRport: !direct,
            userAgentString: 'Softphone',
            logBuiltinEnabled: false,
            logConnector: (level, category, label, message) => {
                if (level === 'warn' || level === 'error') on.event(level === 'error' ? 'error' : 'info', 'library', { message: String(message).slice(0, 300) });
            },
            gracefulShutdown: false,
            delegate: { onInvite: incoming, onDisconnect: error => error && lost(connection) },
            ...(direct
                ? {
                      transportOptions: { server: socketUrl(account), connectionTimeout: ANSWER_MS / 1000, keepAliveInterval: 25 },
                      sessionDescriptionHandlerFactoryOptions: { iceGatheringTimeout: 1500, peerConnectionConfiguration: { iceServers } }
                  }
                : {
                      transportConstructor: EngineTransport,
                      transportOptions: { link, alias, server: account.server, port: account.port, transport: account.transport },
                      sessionDescriptionHandlerFactory: EngineMedia.factory(link)
                  })
        });
        const registerer = new Registerer(ua, { expires: EXPIRES });
        const connection = { account, ua, registerer, attempts: 0 };

        if (direct) {
            const { transport } = ua;
            const [send, receive] = [transport.send.bind(transport), transport.onMessage];
            transport.send = text => {
                on.sip(true, text);
                return send(text);
            };
            transport.onMessage = text => {
                if (text.trim()) on.sip(false, text);
                receive(text);
            };
        }

        registerer.stateChange.addListener(state => {
            if (connection !== current) return;
            if (state === RegistererState.Registered) {
                clearTimeout(connection.patience);
                connection.attempts = 0;
                if (line.state !== 'ready') on.event('ok', 'registered');
                setLine({ state: 'ready' });
            } else if (state === RegistererState.Unregistered && line.state === 'ready') {
                retry(connection, 'lost');
            }
        });
        return connection;
    }

    /** Pide el registro. Con la contraseña o el usuario mal no insiste: el servidor acabaría bloqueando la dirección. */
    async function register(connection) {
        clearTimeout(connection.patience);
        connection.patience = setTimeout(() => connection === current && line.state !== 'ready' && retry(connection, 'timeout'), ANSWER_MS);
        await connection.registerer.register({
            requestDelegate: {
                onReject: ({ message }) => {
                    if (connection !== current) return;
                    clearTimeout(connection.patience);
                    const reason = REGISTER_REASON[message.statusCode] ?? 'rejected';
                    if (reason === 'auth' || reason === 'user') {
                        on.event('error', 'registerFailed', { reason, technical: `${message.statusCode} ${message.reasonPhrase}` });
                        setLine({ state: 'failed', reason, code: message.statusCode });
                    } else retry(connection, reason, `${message.statusCode} ${message.reasonPhrase}`);
                }
            }
        });
    }

    async function open(connection) {
        try {
            const { server, port, transport } = connection.account;
            on.event('info', 'connecting', { server: port ? `${server}:${port}` : server, transport: transport.toUpperCase() });
            await connection.ua.start();
            const { local, remote } = connection.ua.transport;
            if (remote) on.event('ok', 'linked', { local, remote });
            if (connection === current) await register(connection);
        } catch (error) {
            if (connection === current) retry(connection, reasonOf(error), error.message);
        }
    }

    const reasonOf = ({ message }) => {
        if (/ENOTFOUND|EAI_AGAIN/.test(message)) return 'dns';
        if (/ETIMEDOUT/.test(message)) return 'timeout';
        if (message === 'engine') return 'engine';
        return 'unreachable';
    };

    /** Vuelve a conectar, cada vez más despacio. Con una llamada en marcha espera: el audio puede seguir vivo. */
    function retry(connection, reason, technical = '') {
        clearTimeout(connection.patience);
        clearTimeout(connection.retry);
        const wait = RETRY_MS[Math.min(connection.attempts, RETRY_MS.length - 1)];
        on.event('error', 'registerFailed', { reason, technical });
        on.event('info', 'retrying', { seconds: wait / 1000 });
        setLine({ state: 'failed', reason, retrying: true });
        connection.attempts += 1;
        connection.retry = setTimeout(() => {
            if (connection !== current) return;
            if (session) return retry(connection, reason, technical);
            const { account, attempts } = connection;
            shut(connection);
            start(account, attempts);
        }, wait);
    }

    const lost = connection => connection === current && retry(connection, 'lost');

    function start(account, attempts = 0) {
        current = build(account);
        current.attempts = attempts;
        setLine({ state: 'connecting' });
        open(current);
    }

    function shut(connection) {
        clearTimeout(connection.patience);
        clearTimeout(connection.retry);
        if (connection === current) current = undefined;
        connection.ua.stop().catch(() => {});
    }

    /** Se da de baja antes de cerrar, para que el servidor no siga pasando llamadas a este teléfono. */
    async function leave(connection) {
        clearTimeout(connection.patience);
        clearTimeout(connection.retry);
        if (connection.registerer.state === RegistererState.Registered) {
            await Promise.race([
                new Promise(resolve => connection.registerer.unregister({ requestDelegate: { onAccept: resolve, onReject: resolve } }).catch(resolve)),
                new Promise(resolve => setTimeout(resolve, UNREGISTER_MS))
            ]);
        }
        await connection.ua.stop().catch(() => {});
    }

    function update(changes) {
        call = { ...call, ...changes };
        on.call(call);
    }

    /**
     * Sigue una llamada de principio a fin. SIP.js avisa del final antes que del motivo, así que el cierre se aplaza un
     * instante para que llegue.
     */
    function follow(next, details) {
        session = next;
        call = undefined;
        update({ startedAt: Date.now(), muted: false, held: false, remoteHeld: false, ...details });
        next.delegate = {
            onSessionDescriptionHandler: media => {
                if (session !== next) return;
                const attach = () => session === next && on.audio(media.localMediaStream, media.remoteMediaStream);
                if (media instanceof EngineMedia) media.onReady = attach;
                else media.peerConnection.addEventListener('track', attach);
            },
            onCancel: () => finish(next, 'missed')
        };
        next.stateChange.addListener(state => {
            if (session !== next) return;
            if (state === SessionState.Established) {
                const media = next.sessionDescriptionHandler;
                on.audio(media.localMediaStream, media.remoteMediaStream);
                on.event('ok', 'answered');
                update({ state: 'active', answeredAt: Date.now() });
            } else if (state === SessionState.Terminated) {
                const reason = call.answeredAt ? 'ended' : call.incoming ? 'missed' : 'failed';
                setTimeout(() => finish(next, reason));
            }
        });
    }

    function finish(ended, reason, code) {
        if (session !== ended) return;
        const result = { ...call, reason, code, endedAt: Date.now() };
        const normal = ['ended', 'cancelled', 'rejectedByMe', 'missed'].includes(reason);
        on.event(normal ? 'info' : 'error', 'ended', { reason, technical: code ?? '' });
        session = undefined;
        call = undefined;
        on.audio();
        on.call(undefined);
        on.ended(result);
    }

    function incoming(invitation) {
        const { displayName, uri } = invitation.remoteIdentity;
        const number = decoded(uri.user ?? uri.host);
        if (session) {
            on.event('info', 'waiting', { number });
            invitation.reject({ statusCode: 486 }).catch(() => {});
            on.ended({ incoming: true, number, name: displayName, startedAt: Date.now(), endedAt: Date.now(), reason: 'missed', waiting: true });
            return;
        }
        on.event('info', 'incoming', { number });
        follow(invitation, { incoming: true, number, name: displayName, state: 'ringing' });
    }

    /** El motivo que ve quien llama es corto; el detalle técnico queda en los logs. */
    const report = error => on.event('error', 'callFailed', { technical: `${error?.name ?? 'Error'}: ${error?.message ?? ''}` });

    const media = () => session?.sessionDescriptionHandler;
    const senders = () => media()?.enableSenderTracks(!call.muted && !call.held);

    return {
        get line() {
            return line;
        },
        get call() {
            return call;
        },
        /** Si había otra cuenta, espera a que se dé de baja: las dos comparten el cable con el motor. */
        async connect(account) {
            const mine = ++turn;
            const previous = current;
            current = undefined;
            setLine({ state: 'connecting' });
            if (previous) farewell = leave(previous);
            await farewell;
            if (mine === turn) start(account);
        },
        async disconnect() {
            turn += 1;
            const connection = current;
            current = undefined;
            if (line.state !== 'offline') on.event('info', 'disconnected');
            setLine({ state: 'offline' });
            if (connection) farewell = leave(connection);
            await farewell;
        },
        /** Devuelve false si lo tecleado no es un número ni una dirección. */
        dial(text) {
            if (session || line.state !== 'ready') return false;
            const { ua, account } = current;
            const uri = UserAgent.makeURI(targetUri(text, account.domain) ?? '');
            if (!uri) return false;
            const inviter = new Inviter(ua, uri, { earlyMedia: account.transport !== 'wss', sessionDescriptionHandlerOptions: CONSTRAINTS });
            on.event('info', 'calling', { number: text.trim() });
            follow(inviter, { incoming: false, number: text.trim(), state: 'calling' });
            inviter
                .invite({
                    requestDelegate: {
                        onProgress: ({ message }) => {
                            if (session !== inviter || call.state === 'active') return;
                            if (call.state !== 'alerting') on.event('info', 'alerting');
                            update({ state: 'alerting', early: message.statusCode === 183 && Boolean(message.body) });
                        },
                        onReject: ({ message }) => {
                            const reason = message.statusCode === 487 ? 'cancelled' : (CALL_REASON[message.statusCode] ?? 'rejected');
                            finish(inviter, reason, message.statusCode);
                        }
                    }
                })
                .catch(error => {
                    if (session === inviter) report(error);
                    finish(inviter, failure(error));
                });
            return true;
        },
        answer() {
            const invitation = session;
            if (!call?.incoming || call.state !== 'ringing') return;
            update({ state: 'answering' });
            invitation.accept({ sessionDescriptionHandlerOptions: CONSTRAINTS }).catch(error => {
                if (session === invitation) report(error);
                const reason = failure(error);
                if (invitation.state !== SessionState.Terminated) invitation.reject({ statusCode: reason === 'codec' ? 488 : 480 }).catch(() => {});
                finish(invitation, reason);
            });
        },
        /** Cuelga, cancela o rechaza, según cómo esté la llamada. */
        hangUp() {
            const ending = session;
            if (!ending) return;
            const quiet = () => {};
            if (ending.state === SessionState.Established) {
                ending.bye().catch(quiet);
                finish(ending, 'ended');
            } else if (call.incoming) {
                ending.reject({ statusCode: 603 }).catch(quiet);
                finish(ending, 'rejectedByMe');
            } else {
                ending.cancel().catch(quiet);
                finish(ending, 'cancelled');
            }
        },
        mute(muted) {
            if (!call) return;
            update({ muted });
            senders();
        },
        /**
         * Pone o quita la espera. Cuenta cuando el otro lado la acepta.
         * @param {boolean} held
         */
        async hold(held) {
            const target = session;
            if (call?.state !== 'active' || call.changing) return;
            update({ changing: true });
            const settle = changes => {
                if (session !== target) return;
                update({ changing: false, ...changes });
                senders();
                media()?.enableReceiverTracks(!call.held);
            };
            target.sessionDescriptionHandlerOptionsReInvite = { ...CONSTRAINTS, hold: held };
            await target
                .invite({ requestDelegate: { onAccept: () => (on.event('info', held ? 'held' : 'resumed'), settle({ held })), onReject: () => (on.event('error', 'holdFailed'), settle({})) } })
                .catch(() => settle({}));
        },
        /** Los tonos de «pulse 1»: por el audio y, si la centralita no los admite, por SIP. */
        dtmf(digit) {
            if (call?.state !== 'active') return;
            const byAudio = media()?.sendDtmf(digit);
            on.event('info', 'tone', { path: byAudio ? 'RTP' : 'SIP INFO' });
            if (byAudio) return;
            const body = { contentDisposition: 'render', contentType: 'application/dtmf-relay', content: `Signal=${digit}\r\nDuration=160` };
            session.info({ requestOptions: { body } }).catch(() => {});
        },
        /** Calidad del audio. `previous` es la medida anterior, para calcular el caudal. */
        async stats(previous) {
            const handler = media();
            if (!handler) return undefined;
            return handler instanceof EngineMedia ? engineStats(await handler.stats(), previous) : readStats(handler.peerConnection, previous);
        }
    };
}

function engineStats(stats, previous) {
    if (!stats) return undefined;
    const timestamp = performance.now();
    return {
        ...stats,
        timestamp,
        codec: stats.codec && `${stats.codec} 8 kHz`,
        protocol: 'RTP / UDP',
        kilobits: previous && timestamp > previous.timestamp ? ((stats.bytes - previous.bytes) * 8) / (timestamp - previous.timestamp) : undefined
    };
}
