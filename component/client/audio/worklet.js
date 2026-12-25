import { createJitterBuffer } from './jitter-buffer.js';

const FRAME = 160;

registerProcessor(
    'softphone-capture',
    class extends AudioWorkletProcessor {
        frame = new Int16Array(FRAME);
        filled = 0;

        process([[samples]]) {
            samples?.forEach(sample => {
                this.frame[this.filled++] = Math.max(-1, Math.min(1, sample)) * 32_767;
                if (this.filled < FRAME) return;
                this.port.postMessage(this.frame);
                this.filled = 0;
            });
            return true;
        }
    }
);

registerProcessor(
    'softphone-playback',
    class extends AudioWorkletProcessor {
        buffer = createJitterBuffer();
        position = FRAME;

        constructor() {
            super();
            this.port.onmessage = ({ data }) => this.buffer.push(data.sequence, data.samples);
        }

        /** Suena lo que entrega el búfer. El tamaño manda el paquete: hay centralitas que mandan 10 o 30 ms en vez de 20. */
        process(inputs, [[output]]) {
            for (let index = 0; index < output.length; index++) {
                if (this.position >= (this.frame?.length ?? FRAME)) {
                    this.frame = this.buffer.pull();
                    this.position = 0;
                }
                output[index] = (this.frame?.[this.position] ?? 0) / 32_768;
                this.position += 1;
            }
            return true;
        }
    }
);
