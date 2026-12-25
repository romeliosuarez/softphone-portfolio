import { CODECS } from './g711.js';

const OPPOSITE = { sendrecv: 'sendrecv', sendonly: 'recvonly', recvonly: 'sendonly', inactive: 'inactive' };
const DIRECTIONS = Object.keys(OPPOSITE);

/**
 * Lee de un SDP lo que hace falta para el audio. Lo escribe el otro lado, así que un puerto o una dirección imposibles no se
 * aceptan. La dirección `0.0.0.0` es la forma antigua de poner en espera.
 * @param {string} text
 * @returns {object | undefined} `undefined` si no hay ningún audio que sepamos usar.
 */
export function parseSdp(text) {
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex(line => line.startsWith('m=audio '));
    if (start < 0) return undefined;
    const next = lines.findIndex((line, index) => index > start && line.startsWith('m='));
    const media = lines.slice(start, next < 0 ? undefined : next);
    const session = lines.slice(0, lines.findIndex(line => line.startsWith('m=')));
    const [, port, profile, ...payloads] = media[0].slice(2).split(' ');
    const address = [...media, ...session].find(line => line.startsWith('c='))?.split(' ')[2]?.split('/')[0];
    const codecs = payloads.map(payload => CODECS.find(codec => codec.payloadType === Number(payload))).filter(Boolean);
    const events = media.find(line => /^a=rtpmap:\d+ telephone-event\/8000/i.test(line));
    const direction = [...media, ...session].map(line => line.slice(2)).find(value => DIRECTIONS.includes(value)) ?? 'sendrecv';
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535 || !/^[\w.:-]+$/.test(address ?? '')) return undefined;
    if (profile !== 'RTP/AVP' || !codecs.length) return undefined;
    return {
        address,
        port: Number(port),
        codec: codecs[0],
        eventPayload: events && Number(/\d+/.exec(events)[0]),
        direction: address === '0.0.0.0' ? 'inactive' : direction
    };
}

/** La dirección que nos toca a nosotros: lo contrario de lo que pide el otro, recortado si estamos en espera. */
export function answerDirection(remote, held) {
    const ours = OPPOSITE[remote];
    if (!held) return ours;
    return ours === 'sendrecv' || ours === 'sendonly' ? 'sendonly' : 'inactive';
}

/**
 * Escribe nuestro SDP.
 * @returns {string}
 */
export function buildSdp({ id, version, address, port, codecs = CODECS, eventPayload = 101, direction }) {
    const family = address.includes(':') ? 'IP6' : 'IP4';
    return [
        'v=0',
        `o=- ${id} ${version} IN ${family} ${address}`,
        's=-',
        `c=IN ${family} ${address}`,
        't=0 0',
        `m=audio ${port} RTP/AVP ${[...codecs.map(codec => codec.payloadType), eventPayload].filter(value => value !== undefined).join(' ')}`,
        ...codecs.map(codec => `a=rtpmap:${codec.payloadType} ${codec.name}/8000`),
        ...(eventPayload === undefined ? [] : [`a=rtpmap:${eventPayload} telephone-event/8000`, `a=fmtp:${eventPayload} 0-15`]),
        'a=ptime:20',
        `a=${direction}`,
        ''
    ].join('\r\n');
}
