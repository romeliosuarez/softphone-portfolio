/** G.711 (ITU-T): el códec que entiende cualquier centralita. 8 kHz, un byte por muestra. */
const BIAS = 0x84;
const CLIP = 32_635;

function encodeUlaw(sample) {
    const sign = sample < 0 ? 0x80 : 0;
    const magnitude = Math.min(Math.abs(sample), CLIP) + BIAS;
    const exponent = 31 - Math.clz32(magnitude) - 7;
    const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
    return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function decodeUlaw(byte) {
    const value = ~byte & 0xff;
    const magnitude = (((value & 0x0f) << 3) + BIAS) << ((value >> 4) & 0x07);
    return value & 0x80 ? BIAS - magnitude : magnitude - BIAS;
}

function encodeAlaw(sample) {
    const sign = sample >= 0 ? 0x80 : 0;
    const magnitude = Math.min(sample >= 0 ? sample : -sample - 1, 32_767);
    const exponent = magnitude < 256 ? 0 : 31 - Math.clz32(magnitude) - 7;
    const mantissa = (magnitude >> (exponent === 0 ? 4 : exponent + 3)) & 0x0f;
    return (sign | (exponent << 4) | mantissa) ^ 0x55;
}

function decodeAlaw(byte) {
    const value = byte ^ 0x55;
    const exponent = (value >> 4) & 0x07;
    const base = ((value & 0x0f) << 4) + 8;
    const magnitude = exponent === 0 ? base : (base + 0x100) << (exponent - 1);
    return value & 0x80 ? magnitude : -magnitude;
}

const ULAW = Int16Array.from({ length: 256 }, (_, byte) => decodeUlaw(byte));
const ALAW = Int16Array.from({ length: 256 }, (_, byte) => decodeAlaw(byte));

const codec = (name, payloadType, encodeSample, table, silence) => ({
    name,
    payloadType,
    silence,
    encode: samples => Buffer.from(Uint8Array.from(samples, encodeSample)),
    decode: bytes => Int16Array.from(bytes, byte => table[byte])
});

/** En el orden en que se ofrecen. */
export const CODECS = [codec('PCMA', 8, encodeAlaw, ALAW, 0xd5), codec('PCMU', 0, encodeUlaw, ULAW, 0xff)];
