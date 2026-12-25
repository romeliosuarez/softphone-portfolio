const STEP = 5;
const BAR = 3;
const FRAME_MS = 50;

/**
 * La línea del teléfono, dibujada. En reposo es una raya; al conectar la recorre un pulso; en llamada cada barra
 * es un instante: hacia arriba habla el otro, hacia abajo quien usa el teléfono.
 */
export function createTrace(canvas) {
    const pen = canvas.getContext('2d');
    const calm = matchMedia('(prefers-reduced-motion: reduce)');
    let mode = 'offline';
    let sources = [];
    let bars = [];
    let timer;
    let audio;

    const level = ({ analyser, samples }) => {
        analyser.getFloatTimeDomainData(samples);
        const power = samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length;
        return Math.min(1, Math.sqrt(power) * 4);
    };

    function draw() {
        const ratio = devicePixelRatio;
        const { clientWidth: width, clientHeight: height } = canvas;
        if (!width) return;
        if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
            canvas.width = Math.round(width * ratio);
            canvas.height = Math.round(height * ratio);
        }
        const style = getComputedStyle(canvas);
        const [mine, theirs, rest] = ['--sp-trace-mine', '--sp-trace-theirs', '--sp-trace-rest'].map(name => style.getPropertyValue(name));
        const count = Math.ceil(width / STEP);
        const middle = height / 2;
        pen.setTransform(ratio, 0, 0, ratio, 0, 0);
        pen.clearRect(0, 0, width, height);

        if (mode === 'talking') {
            const [local = 0, remote = 0] = sources.map(level);
            bars = [...bars, [local, remote]].slice(-count);
        }
        const now = performance.now();
        for (let index = 0; index < count; index++) {
            const x = index * STEP;
            const [down, up] = mode === 'talking' ? (bars[bars.length - count + index] ?? [0, 0]) : [0, pulse(index / count, now)];
            pen.fillStyle = rest;
            pen.fillRect(x, middle - 1, BAR, 2);
            pen.fillStyle = theirs;
            if (up > 0.02) pen.fillRect(x, middle - 1 - up * (middle - 2), BAR, up * (middle - 2));
            pen.fillStyle = mine;
            const drop = mode === 'talking' ? down : up;
            if (drop > 0.02) pen.fillRect(x, middle + 1, BAR, drop * (middle - 2));
        }
    }

    /** Conectando, un pulso va de lado a lado. Sonando, late desde el centro. */
    function pulse(position, now) {
        if (calm.matches) return 0;
        if (mode === 'connecting') return bell(position - ((now / 1400) % 1.4) + 0.2, 0.05) * 0.5;
        if (mode !== 'ringing') return 0;
        const beat = (now / 1000) % 2.2;
        if (beat > 1.1) return 0;
        return bell(Math.abs(position - 0.5) - beat * 0.5, 0.07) * (1 - beat * 0.7);
    }
    const bell = (distance, width) => Math.exp(-((distance / width) ** 2));

    function run() {
        clearInterval(timer);
        draw();
        const moving = mode === 'talking' || (!calm.matches && (mode === 'connecting' || mode === 'ringing'));
        if (moving) timer = setInterval(draw, FRAME_MS);
    }

    new ResizeObserver(draw).observe(canvas);

    return {
        set(next) {
            if (next === mode) return;
            if (next === 'talking') bars = [];
            mode = next;
            run();
        },
        /** Los dos sonidos que se dibujan: el micrófono y el del otro. */
        listen(context, streams) {
            sources.forEach(({ source }) => source.disconnect());
            audio = context;
            sources = streams.filter(stream => stream?.getAudioTracks().length).map(stream => {
                const analyser = audio.createAnalyser();
                analyser.fftSize = 1024;
                const source = audio.createMediaStreamSource(stream);
                source.connect(analyser);
                return { source, analyser, samples: new Float32Array(analyser.fftSize) };
            });
        }
    };
}
