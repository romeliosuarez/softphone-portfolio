import workletUrl from './audio/worklet.js?worker&url';

const RATE = 8000;

/** El audio de SIP.js cuando hay motor: micrófono y altavoz en el navegador, RTP y G.711 en el motor. */
export class EngineMedia {
    localMediaStream = new MediaStream();
    remoteMediaStream = new MediaStream();

    constructor(link) {
        this.link = link;
    }

    static factory = link => () => new EngineMedia(link);

    start() {
        this.ready ??= this.open();
        return this.ready;
    }

    async open() {
        const microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        microphone.getTracks().forEach(track => this.localMediaStream.addTrack(track));
        this.context = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
        await this.context.audioWorklet.addModule(workletUrl);
        const { media } = await this.link.request('media.open');
        this.media = media;
        if (this.closed) return this.release();

        const capture = new AudioWorkletNode(this.context, 'softphone-capture', { channelCount: 1, channelCountMode: 'explicit' });
        capture.port.onmessage = ({ data }) => this.link.sendVoice(media, data);
        this.context.createMediaStreamSource(this.localMediaStream).connect(capture).connect(this.context.destination);

        const playback = new AudioWorkletNode(this.context, 'softphone-playback', { numberOfInputs: 0, outputChannelCount: [1] });
        this.link.listen(media, (sequence, samples) => playback.port.postMessage({ sequence, samples }));
        const output = this.context.createMediaStreamDestination();
        playback.connect(output);
        output.stream.getTracks().forEach(track => this.remoteMediaStream.addTrack(track));
        this.onReady?.();
    }

    hasDescription(contentType) {
        return contentType === 'application/sdp';
    }

    async getDescription(options) {
        await this.start();
        if (this.closed) throw new Error('closed');
        const hold = Boolean(options?.hold);
        const remote = this.remoteOffer;
        this.remoteOffer = undefined;
        this.offering = !remote;
        const { sdp, tones } = await (remote
            ? this.link.request('media.answer', { media: this.media, sdp: remote, hold: Boolean(this.held) })
            : this.link.request('media.offer', { media: this.media, hold }));
        if (!sdp) throw new Error('codec');
        if (remote) this.tones = tones;
        else this.wanted = hold;
        return { body: sdp, contentType: 'application/sdp' };
    }

    /** La propuesta del otro, o su respuesta a la nuestra. La espera cuenta cuando él la acepta, no al pedirla. */
    async setDescription(sdp) {
        if (!this.offering) {
            this.remoteOffer = sdp;
            return;
        }
        this.offering = false;
        const { ok, tones } = await this.link.request('media.accept', { media: this.media, sdp });
        if (!ok) throw new Error('codec');
        this.held = this.wanted;
        this.tones = tones;
    }

    async rollbackDescription() {
        this.offering = false;
        this.remoteOffer = undefined;
    }

    /** Devuelve false si el otro lado no los entiende por el audio. */
    sendDtmf(digits) {
        if (!this.tones) return false;
        this.link.request('media.dtmf', { media: this.media, digits }).catch(() => {});
        return true;
    }

    enableSenderTracks(on) {
        this.localMediaStream.getTracks().forEach(track => (track.enabled = on));
    }

    enableReceiverTracks(on) {
        this.remoteMediaStream.getTracks().forEach(track => (track.enabled = on));
    }

    async stats() {
        if (this.media === undefined || this.closed) return undefined;
        return (await this.link.request('media.stats', { media: this.media })).stats;
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.release();
    }

    release() {
        this.localMediaStream.getTracks().forEach(track => track.stop());
        if (this.context?.state !== 'closed') this.context?.close();
        if (this.media === undefined) return;
        this.link.unlisten(this.media);
        this.link.request('media.close', { media: this.media }).catch(() => {});
    }
}
