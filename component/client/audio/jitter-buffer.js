const START = 3;
const MAX = 12;

/**
 * Los paquetes de voz llegan a destiempo y a veces desordenados. Guarda unos pocos (60 ms) antes de sonar y los
 * entrega en orden; si falta uno repite el anterior más bajo, que se nota menos que un corte.
 */
export function createJitterBuffer() {
    const frames = new Map();
    let next;
    let playing = false;
    let last;
    let missing = 0;

    const after = (a, b) => ((a - b) & 0xffff) < 0x8000;

    return {
        get size() {
            return frames.size;
        },
        /**
         * Guarda un paquete. Lo que llega tarde se tira, un salto grande en la cuenta es que la fuente empezó de nuevo, y si se
         * acumula demasiado retraso se salta lo más viejo.
         * @param {number} sequence
         * @param {Int16Array} samples
         */
        push(sequence, samples) {
            if (next !== undefined && Math.min((sequence - next) & 0xffff, (next - sequence) & 0xffff) > 100) {
                frames.clear();
                playing = false;
                next = undefined;
            }
            if (playing && !after(sequence, next)) return;
            frames.set(sequence, samples);
            if (!playing && (next === undefined || !after(sequence, next))) next = sequence;
            while (frames.size > MAX) {
                frames.delete(next);
                next = (next + 1) & 0xffff;
            }
        },
        /** Los siguientes 20 ms, o `undefined` si toca silencio. */
        pull() {
            if (!playing) {
                if (frames.size < START) return undefined;
                playing = true;
            }
            const frame = frames.get(next);
            frames.delete(next);
            next = (next + 1) & 0xffff;
            if (frame) {
                missing = 0;
                last = frame;
                return frame;
            }
            missing += 1;
            if (missing <= 3 && last) {
                last = last.map(sample => sample * 0.5);
                return last;
            }
            if (!frames.size) playing = false;
            return undefined;
        }
    };
}
