const ROWS = [697, 770, 852, 941];
const COLUMNS = [1209, 1336, 1477];
const KEYS = ['123', '456', '789', '*0#'];

/** Tonos de las teclas, timbre y tono de llamada. Se crea dentro de un clic: antes el navegador no deja sonar. */
export function createSound() {
    let context;
    let ringing;

    function ready() {
        context ??= new AudioContext();
        if (context.state === 'suspended') context.resume();
        return context;
    }

    function tone(frequencies, seconds, { at = 0, volume = 0.08 } = {}) {
        const audio = ready();
        const start = audio.currentTime + at;
        const gain = audio.createGain();
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(volume, start + 0.01);
        gain.gain.setValueAtTime(volume, start + seconds - 0.02);
        gain.gain.linearRampToValueAtTime(0, start + seconds);
        gain.connect(audio.destination);
        frequencies.forEach(frequency => {
            const oscillator = audio.createOscillator();
            oscillator.frequency.value = frequency;
            oscillator.connect(gain);
            oscillator.start(start);
            oscillator.stop(start + seconds);
        });
    }

    function repeat(play, every) {
        stopRinging();
        play();
        ringing = setInterval(play, every);
    }

    function stopRinging() {
        clearInterval(ringing);
        ringing = undefined;
    }

    return {
        ready,
        stopRinging,
        key(value) {
            const row = KEYS.findIndex(keys => keys.includes(value));
            tone([ROWS[row], COLUMNS[KEYS[row].indexOf(value)]], 0.13);
        },
        incoming: () =>
            repeat(() => {
                [0, 0.18, 0.36, 0.54].forEach((at, index) => tone([index % 2 ? 988 : 784], 0.15, { at, volume: 0.12 }));
            }, 2200),
        outgoing: () => repeat(() => tone([425], 1), 4000),
        hungUp: () => [0, 0.3].forEach(at => tone([425], 0.18, { at }))
    };
}
