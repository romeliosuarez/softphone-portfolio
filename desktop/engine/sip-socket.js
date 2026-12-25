import dgram from 'node:dgram';
import { resolveSrv, lookup } from 'node:dns/promises';
import net from 'node:net';
import { createFramer, createRetransmitter, header, rewriteHeaders } from './sip-wire.js';

const DEFAULT_PORT = 5060;
const CONNECT_MS = 8000;
const CLOSE_MS = 2000;
const KEEP_ALIVE_MS = 25_000;

/** A dónde hablar: el puerto escrito manda; sin puerto se mira el registro SRV del dominio y, si no hay, 5060. */
export async function resolveServer({ server, port, transport }) {
    let host = server;
    let chosen = port;
    if (!port && !net.isIP(server)) {
        const records = await resolveSrv(`_sip._${transport}.${server}`).catch(() => []);
        const [best] = records.sort((a, b) => a.priority - b.priority || b.weight - a.weight);
        if (best) ({ name: host, port: chosen } = best);
    }
    const { address, family } = await lookup(host, { verbatim: false });
    return { address, family, port: chosen || DEFAULT_PORT };
}

/** Con qué dirección propia se sale hacia el servidor: la que elija el sistema para esa ruta. */
function localAddress({ address, family, port }) {
    return new Promise((resolve, reject) => {
        const probe = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
        probe.once('error', reject);
        probe.connect(port, address, () => {
            resolve(probe.address().address);
            probe.close();
        });
    });
}

/**
 * La conexión con el servidor SIP por UDP o TCP. `alias` es el nombre inventado con el que firma el navegador,
 * que no sabe su dirección: aquí se cambia por la real al salir y se deshace al entrar. `onWire(sale, texto)` recibe
 * los mensajes tal como viajan, para los logs.
 */
export async function openSipSocket({ server, port, transport, alias, onMessage, onClose, onWire = () => {} }) {
    const remote = await resolveServer({ server, port, transport });
    const address = await localAddress(remote);
    const link = transport === 'tcp' ? await openTcp(remote) : await openUdp(remote);
    const bracket = value => (value.includes(':') ? `[${value}]` : value);
    const own = `${bracket(address)}:${link.localPort}`;
    let contact = own;
    let closed = false;

    const retransmitter = createRetransmitter(data => link.write(data));
    const keepAlive = setInterval(() => link.write('\r\n\r\n'), KEEP_ALIVE_MS);

    link.listen(
        text => {
            retransmitter.received(text);
            if (text.trim()) onWire(false, text);
            learnContact(text);
            const known = contact === own ? [own] : [own, contact];
            onMessage(rewriteHeaders(text, line => known.reduce((result, value) => result.replaceAll(value, alias), line)));
        },
        reason => {
            if (closed) return;
            stop();
            link.close();
            onClose(reason);
        }
    );

    /**
     * El servidor dice desde dónde nos ve (`received` y `rport`). Tras un router, esa es la dirección que sirve para que nos
     * llame, y llega ya en la primera respuesta, antes de repetir el registro con la contraseña.
     */
    function learnContact(text) {
        if (!text.startsWith('SIP/2.0 ')) return;
        const via = header(text, 'via', 'v') ?? '';
        if (!via.includes(own)) return;
        const seenPort = /;\s*rport=(\d+)/i.exec(via)?.[1];
        const seenAddress = /;\s*received=([^;,\s]+)/i.exec(via)?.[1] ?? bracket(address);
        if (seenPort) contact = `${seenAddress}:${seenPort}`;
    }

    function stop() {
        closed = true;
        clearInterval(keepAlive);
        retransmitter.stop();
    }

    return {
        address,
        local: own,
        remote: `${bracket(remote.address)}:${remote.port}`,
        send(text) {
            const out = rewriteHeaders(text, line => line.replaceAll(alias, /^(contact|m)\s*:/i.test(line) ? contact : own));
            onWire(true, out);
            link.write(out);
            if (transport === 'udp') retransmitter.sent(out);
        },
        close() {
            if (closed) return;
            stop();
            link.close();
        }
    };
}

/** UDP conectado a la dirección del servidor: el sistema descarta lo que mande cualquier otro. */
function openUdp(remote) {
    return new Promise((resolve, reject) => {
        const socket = dgram.createSocket(remote.family === 6 ? 'udp6' : 'udp4');
        socket.once('error', reject);
        socket.connect(remote.port, remote.address, () => {
            socket.off('error', reject);
            resolve({
                localPort: socket.address().port,
                write: data => socket.send(data, () => {}),
                listen(onText, onEnd) {
                    socket.on('message', data => data.length > 4 && onText(data.toString('utf8')));
                    socket.on('error', error => onEnd(error.code ?? 'closed'));
                },
                close: () => socket.close()
            });
        });
    });
}

/** TCP con límite de espera. Al cerrar deja salir lo pendiente, como la baja del registro. */
function openTcp(remote) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ port: remote.port, host: remote.address });
        const timer = setTimeout(() => socket.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), CONNECT_MS);
        socket.once('error', error => {
            clearTimeout(timer);
            reject(error);
        });
        socket.once('connect', () => {
            clearTimeout(timer);
            socket.setNoDelay(true);
            resolve({
                localPort: socket.localPort,
                write: data => socket.writable && socket.write(data),
                listen(onText, onEnd) {
                    const framer = createFramer(onText);
                    let reason = 'closed';
                    socket.on('data', data => {
                        if (!framer.push(data)) socket.destroy();
                    });
                    socket.on('error', error => (reason = error.code ?? reason));
                    socket.on('close', () => onEnd(reason));
                },
                close() {
                    socket.end();
                    setTimeout(() => socket.destroy(), CLOSE_MS).unref();
                }
            });
        });
    });
}
