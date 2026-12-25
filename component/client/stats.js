/**
 * Resume `getStats()` en lo que enseña el panel. Firefox no publica el transporte: allí se busca el par marcado `selected`.
 * @param {RTCPeerConnection} connection
 * @param {object} [previous] La medida anterior, para calcular el caudal.
 */
export async function readStats(connection, previous) {
    const reports = [...(await connection.getStats()).values()];
    const byId = id => reports.find(report => report.id === id);
    const transport = reports.find(report => report.type === 'transport');
    const pair = byId(transport?.selectedCandidatePairId) ?? reports.find(report => report.type === 'candidate-pair' && report.selected);
    const inbound = reports.find(report => report.type === 'inbound-rtp' && report.kind === 'audio');
    const local = byId(pair?.localCandidateId);
    const remote = byId(pair?.remoteCandidateId);
    const codec = byId(inbound?.codecId);
    const seconds = previous ? (inbound?.timestamp - previous.timestamp) / 1000 : 0;

    return {
        timestamp: inbound?.timestamp,
        bytes: inbound?.bytesReceived,
        local: local?.candidateType,
        remote: remote?.candidateType,
        protocol: local?.protocol?.toUpperCase(),
        codec: codec && `${codec.mimeType.split('/')[1]} ${codec.clockRate / 1000} kHz`,
        roundTrip: pair?.currentRoundTripTime === undefined ? undefined : pair.currentRoundTripTime * 1000,
        jitter: inbound?.jitter === undefined ? undefined : inbound.jitter * 1000,
        received: inbound?.packetsReceived,
        lost: inbound?.packetsLost,
        kilobits: seconds > 0 ? ((inbound.bytesReceived - previous.bytes) * 8) / 1000 / seconds : undefined
    };
}
