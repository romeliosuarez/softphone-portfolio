import { EmitterImpl, TransportState } from 'sip.js';

/** El transporte de SIP.js cuando hay motor: lo que él mandaría por WebSocket sale por UDP o TCP. */
export class EngineTransport {
    onConnect;
    onDisconnect;
    onMessage;
    state = TransportState.Disconnected;
    stateChange = new EmitterImpl();

    constructor(logger, { link, server, port, transport, alias }) {
        this.link = link;
        this.target = { server, port, transport, alias };
        this.protocol = transport.toUpperCase();
    }

    async connect() {
        if (this.isConnected()) return;
        this.move(TransportState.Connecting);
        this.link.onSip = text => this.isConnected() && this.onMessage?.(text);
        this.link.onClosed = reason => this.lose(new Error(reason));
        try {
            const { local, remote } = await this.link.request('open', this.target);
            this.local = local;
            this.remote = remote;
        } catch (error) {
            this.move(TransportState.Disconnected);
            throw error;
        }
        this.move(TransportState.Connected);
        this.onConnect?.();
    }

    async disconnect() {
        if (this.state === TransportState.Disconnected) return;
        this.move(TransportState.Disconnecting);
        await this.link.request('close').catch(() => {});
        this.move(TransportState.Disconnected);
        this.onDisconnect?.();
    }

    lose(error) {
        if (!this.isConnected()) return;
        this.move(TransportState.Disconnected);
        this.onDisconnect?.(error);
    }

    move(state) {
        if (state === this.state) return;
        this.state = state;
        this.stateChange.emit(state);
    }

    dispose() {
        return this.disconnect();
    }

    isConnected() {
        return this.state === TransportState.Connected;
    }

    async send(text) {
        if (!this.isConnected()) throw new Error('Not connected.');
        this.link.sendSip(text);
    }
}
