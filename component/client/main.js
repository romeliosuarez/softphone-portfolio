import { createAccountStore, readAccount, targetUri } from './account.js';
import { createDirectory } from './directory.js';
import { byId, clock, element, fill } from './dom.js';
import { createLog, matches, toText } from './log.js';
import { createPhone } from './phone.js';
import { createSound } from './sound.js';
import { createTrace } from './trace.js';

const RESULT_MS = 3500;
const TICK_MS = 1000;
const COPIED_MS = 2000;
const TABS = ['calls', 'contacts', 'account', 'logs'];
const FACTS = ['codec', 'protocol', 'local', 'remote'];

const root = document.querySelector('[data-softphone]');
if (root) mount(root);

/**
 * Une la pantalla con el teléfono. `window.softphoneEngine` solo existe en la app de escritorio: lo pone su preload.
 * @param {HTMLElement} root
 */
function mount(root) {
    const S = JSON.parse(root.dataset.strings);
    const engine = window.softphoneEngine;
    const transports = engine ? ['udp', 'tcp', 'wss'] : ['wss'];
    const storage = openStorage();
    const accounts = createAccountStore(storage);
    const directory = createDirectory(storage);
    const sound = createSound();
    const trace = createTrace(byId('trace'));
    const pageTitle = document.title;
    const hour = new Intl.DateTimeFormat(S.lang, { hour: '2-digit', minute: '2-digit' });
    const day = new Intl.DateTimeFormat(S.lang, { day: 'numeric', month: 'short' });
    const seconds = new Intl.DateTimeFormat(S.lang, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const decimal = new Intl.NumberFormat(S.lang, { maximumFractionDigits: 1 });

    let result;
    let resultTimer;
    let notification;
    let previousStats;
    let logPending = false;

    const log = createLog(() => {
        if (logPending) return;
        logPending = true;
        requestAnimationFrame(() => {
            logPending = false;
            renderLog();
        });
    });

    const phone = createPhone({
        engineUrl: engine?.url,
        iceServers: JSON.parse(root.dataset.iceServers),
        on: { line: onLine, call: onCall, ended: onEnded, audio: onAudio, sip: log.sip, event: log.event }
    });

    function openStorage() {
        try {
            return window.localStorage;
        } catch {
            return undefined;
        }
    }

    const show = (id, visible) => (byId(id).hidden = !visible);
    const text = (id, value) => {
        const node = byId(id);
        if (node.textContent !== value) node.textContent = value;
    };
    const icon = name => root.querySelector(`[data-icon-source="${name}"] svg`).cloneNode(true);
    const announce = value => text('announce', value);
    const nameOf = ({ number, name }) => directory.find(number)?.name || name || number || S.phone.unknownNumber;

    /** Pinta el estado de la línea y de la llamada. */
    function render() {
        const { line, call } = phone;
        root.dataset.line = line.state;
        root.dataset.call = call ? (call.state === 'active' && call.held ? 'held' : call.state) : 'none';
        text('line', line.state === 'failed' && line.retrying ? S.phone.line.retrying : S.phone.line[line.state]);
        const account = accounts.current;
        text('status-account', account && line.state !== 'offline' ? `${account.username} · ${account.transport.toUpperCase()}` : '');

        const incoming = call?.incoming && call.state === 'ringing';
        show('actions-idle', !call);
        show('actions-ringing', incoming);
        show('actions-call', call && !incoming);
        byId('number').readOnly = Boolean(call);
        ['mute', 'hold'].forEach(id => (byId(id).disabled = call?.state !== 'active'));
        byId('hold').disabled ||= Boolean(call?.changing);
        byId('mute').setAttribute('aria-pressed', String(Boolean(call?.muted)));
        byId('hold').setAttribute('aria-pressed', String(Boolean(call?.held)));
        show('legend', call?.state === 'active');

        if (call) renderCall(call);
        else if (result) {
            text('call-state', result.text);
            text('who', result.who);
            text('detail', result.detail);
        } else {
            text('call-state', '');
            text('who', S.phone.idle[line.state]);
            text('detail', idleDetail(line, account));
        }
        trace.set(call?.state === 'active' ? 'talking' : incoming || call?.state === 'alerting' ? 'ringing' : call || line.state === 'connecting' ? 'connecting' : line.state);
    }

    function idleDetail(line, account) {
        if (line.state === 'failed') return S.failures[line.reason];
        if (line.state === 'offline') return account ? '' : S.phone.idleDetail;
        return account ? `${account.username}@${account.domain}` : '';
    }

    function renderCall(call) {
        const contact = directory.find(call.number);
        const name = nameOf(call);
        text('call-state', S.phone.state[call.state === 'active' && call.held ? 'held' : call.state]);
        text('who', name);
        const parts = [name === call.number ? '' : call.number, contact?.note];
        if (call.state === 'active') parts.unshift(clock((Date.now() - call.answeredAt) / 1000));
        text('detail', parts.filter(Boolean).join(' · '));
    }

    function onLine(line) {
        if (line.state === 'ready') announce(S.announce.ready);
        const failed = line.state === 'failed';
        if (failed) announce(S.failures[line.reason]);
        notice(failed && S.failures[line.reason]);
        renderAccount();
        render();
    }

    /** Cambio en la llamada. El tono de llamada lo pone este teléfono, salvo que la centralita mande el suyo. */
    function onCall(call) {
        if (call) {
            clearTimeout(resultTimer);
            result = undefined;
        }
        const ringing = call?.incoming && call.state === 'ringing';
        const wasRinging = root.dataset.call === 'ringing';
        if (ringing && !wasRinging) startRinging(call);
        else if (!ringing && wasRinging) stopRinging();
        if (call?.state === 'alerting' && !call.early) {
            if (root.dataset.call !== 'alerting') sound.outgoing();
        } else if (!ringing) sound.stopRinging();
        render();
        if (ringing && !wasRinging) byId('answer').focus();
        else if (call?.state === 'active' && root.contains(document.activeElement) === false) byId('hang-up').focus();
    }

    function startRinging(call) {
        const name = nameOf(call);
        sound.incoming();
        engine?.ringing(true);
        document.title = `${S.notification.title}: ${name}`;
        announce(fill(S.announce.incoming, { name }));
        if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
            notification = new Notification(S.notification.title, { body: fill(S.notification.body, { name }), tag: 'softphone' });
            notification.onclick = () => window.focus();
        }
    }

    function stopRinging() {
        sound.stopRinging();
        engine?.ringing(false);
        document.title = pageTitle;
        notification?.close();
        notification = undefined;
    }

    /** Fin de una llamada: historial, aviso y, si dieron las 12 mientras duraba, borrado de la cuenta. */
    function onEnded(call) {
        const { incoming, number, name, startedAt, answeredAt, endedAt, reason, code, waiting } = call;
        directory.addCall({ incoming, number, name, at: startedAt, seconds: answeredAt ? Math.round((endedAt - answeredAt) / 1000) : undefined, missed: incoming && reason === 'missed' });
        renderCalls();
        if (waiting) return;
        if (reason !== 'rejectedByMe' && reason !== 'cancelled') sound.hungUp();
        const plain = S.ended[reason] ?? S.ended.failed;
        tell(reason === 'rejected' && code ? fill(S.ended.code, { text: plain, code }) : plain, nameOf(call), answeredAt ? clock((endedAt - answeredAt) / 1000) : '');
        byId('number').value = '';
        numberChanged();
        if (root.contains(document.activeElement) || document.activeElement === document.body) byId('number').focus({ preventScroll: true });
        checkExpiry();
    }

    /** Enseña un resultado un momento y lo anuncia a los lectores de pantalla. */
    function tell(message, who = '', detail = '') {
        clearTimeout(resultTimer);
        result = who ? { text: message, who, detail } : { text: '', who: message, detail };
        announce(message);
        resultTimer = setTimeout(() => {
            result = undefined;
            render();
        }, RESULT_MS);
        render();
    }

    function onAudio(local, remote) {
        const player = byId('audio');
        if (!local) {
            player.srcObject = null;
            previousStats = undefined;
            renderFacts();
            return;
        }
        if (player.srcObject !== remote) player.srcObject = remote;
        player.play().catch(() => {});
        trace.listen(sound.ready(), [local, remote]);
    }

    function numberChanged() {
        show('erase', byId('number').value !== '' && !phone.call);
    }

    function press(key) {
        sound.key(key);
        if (phone.call) {
            phone.dtmf(key);
            if (phone.call.state === 'active') byId('number').value += key;
            return;
        }
        byId('number').value += key;
        numberChanged();
    }

    function dial(number) {
        sound.ready();
        const account = accounts.current;
        if (phone.line.state !== 'ready') {
            tell(S.ended.noLine);
            if (!account) openTab('account', true);
            return;
        }
        if (!targetUri(number, account?.domain ?? 'x')) return tell(S.ended.badNumber);
        byId('number').value = number;
        if (!phone.dial(number)) return tell(S.ended.badNumber);
        numberChanged();
    }

    byId('dial').addEventListener('submit', event => {
        event.preventDefault();
        if (phone.call) return;
        const number = byId('number').value.trim();
        if (number) return dial(number);
        const last = directory.calls.find(call => !call.incoming);
        if (last) byId('number').value = last.number;
        byId('number').focus();
        numberChanged();
    });
    byId('number').addEventListener('input', numberChanged);
    byId('number').addEventListener('keydown', event => {
        if (phone.call?.state === 'active' && /^[\d*#]$/.test(event.key)) press(event.key);
    });
    byId('erase').addEventListener('click', () => {
        byId('number').value = byId('number').value.slice(0, -1);
        numberChanged();
        if (byId('erase').hidden) byId('number').focus();
    });
    root.querySelector('.sp-keypad').addEventListener('click', event => {
        const key = event.target.closest('button')?.dataset.key;
        if (key) press(key);
    });
    byId('answer').addEventListener('click', () => {
        sound.ready();
        phone.answer();
        byId('hang-up').focus();
    });
    byId('decline').addEventListener('click', phone.hangUp);
    byId('hang-up').addEventListener('click', phone.hangUp);
    byId('mute').addEventListener('click', () => phone.mute(!phone.call.muted));
    byId('hold').addEventListener('click', () => phone.hold(!phone.call.held));

    /**
     * Abre una pestaña.
     * @param {string} name
     * @param {boolean} [focus] Lleva el foco al primer campo de la cuenta.
     */
    function openTab(name, focus = false) {
        TABS.forEach(tab => {
            const selected = tab === name;
            byId(`tab-${tab}`).setAttribute('aria-selected', String(selected));
            byId(`tab-${tab}`).tabIndex = selected ? 0 : -1;
            show(`panel-${tab}`, selected);
        });
        if (name === 'logs') renderLog();
        if (focus && name === 'account') byId('server').focus();
    }

    root.querySelector('.sp-tabs').addEventListener('click', event => {
        const tab = event.target.closest('[role="tab"]');
        if (tab) openTab(tab.id.replace('sp-tab-', ''));
    });
    root.querySelector('.sp-tabs').addEventListener('keydown', event => {
        const index = TABS.findIndex(tab => byId(`tab-${tab}`) === document.activeElement);
        const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: TABS.length - 1 }[event.key];
        if (next === undefined || index < 0) return;
        event.preventDefault();
        const tab = TABS[(next + TABS.length) % TABS.length];
        openTab(tab);
        byId(`tab-${tab}`).focus();
    });

    const form = byId('account');

    function notice(message) {
        text('account-notice', message || '');
        show('account-notice', Boolean(message));
    }

    function setError(prefix, field, message) {
        byId(`${prefix}${field}`).setAttribute('aria-invalid', String(Boolean(message)));
        text(`${prefix}${field}-error`, message ?? '');
    }

    function transportChanged() {
        const direct = form.elements.transport.value === 'wss';
        show('path-field', direct);
        byId('port').placeholder = direct ? S.account.portHintWss : S.account.portHint;
    }

    function fillAccount(account) {
        const names = ['server', 'username', 'password', 'path', 'displayName'];
        names.forEach(name => (form.elements[name].value = account?.[name] ?? (name === 'path' ? '/ws' : '')));
        form.elements.port.value = account?.port ?? '';
        form.elements.authUser.value = account && account.authUser !== account.username ? account.authUser : '';
        form.elements.domain.value = account && account.domain !== account.server ? account.domain : '';
        if (account && !account.secure && account.transport === 'wss') form.elements.server.value = `ws://${account.server}`;
        form.elements.transport.value = account && transports.includes(account.transport) ? account.transport : transports[0];
        transportChanged();
    }

    function renderAccount() {
        const saved = accounts.expiresAt !== undefined;
        const connected = phone.line.state !== 'offline';
        text('connect', connected ? S.account.reconnect : S.account.connect);
        show('disconnect', connected);
        show('forget', saved);
        renderExpiry();
    }

    function renderExpiry() {
        const left = accounts.expiresAt - Date.now();
        if (!(left > 0)) return text('expiry', S.account.expiry);
        const minutes = Math.max(1, Math.ceil(left / 60_000));
        const parts = [
            [Math.floor(minutes / 60), 'hour'],
            [minutes % 60, 'minute']
        ].filter(([amount]) => amount);
        const time = parts.map(([amount, unit]) => new Intl.NumberFormat(S.lang, { style: 'unit', unit, unitDisplay: 'short' }).format(amount)).join(' ');
        text('expiry', fill(S.account.expiryLeft, { time }));
    }

    /** Conecta. Los permisos se piden aquí, con el clic, para que contestar luego sea inmediato. */
    function connect(account) {
        sound.ready();
        navigator.mediaDevices
            ?.getUserMedia({ audio: true })
            .then(stream => stream.getTracks().forEach(track => track.stop()))
            .catch(() => notice(S.ended.microphone));
        if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
        phone.connect(account);
    }

    form.addEventListener('submit', event => {
        event.preventDefault();
        const { account, errors = {} } = readAccount(Object.fromEntries(new FormData(form)), transports);
        ['server', 'port', 'username', 'password', 'domain'].forEach(field => setError('', field, errors[field] && S.account.errors[errors[field]]));
        if (errors.domain) byId('more').open = true;
        if (!account) return form.querySelector('[aria-invalid="true"]').focus();
        if (phone.call) phone.hangUp();
        accounts.save(account);
        fillAccount(account);
        notice();
        connect(account);
    });
    form.addEventListener('input', event => {
        if (event.target.getAttribute('aria-invalid') === 'true') setError('', event.target.id.replace('sp-', ''));
    });
    form.addEventListener('change', transportChanged);
    byId('show-password').addEventListener('click', event => {
        const visible = byId('password').type === 'password';
        byId('password').type = visible ? 'text' : 'password';
        event.currentTarget.setAttribute('aria-pressed', String(visible));
    });
    byId('disconnect').addEventListener('click', () => {
        phone.hangUp();
        phone.disconnect();
        byId('connect').focus();
    });
    byId('forget').addEventListener('click', () => forget(S.account.forgotten));

    /** Borra la cuenta y sale. Los logs se vacían otra vez al final, porque la baja también lleva el usuario. */
    async function forget(message) {
        phone.hangUp();
        accounts.clear();
        fillAccount();
        const goodbye = phone.disconnect();
        notice(message);
        openTab('account');
        log.clear();
        await goodbye;
        if (phone.line.state === 'offline') log.clear();
    }

    /** Borra la cuenta si ya pasó la medianoche y no hay llamada. */
    function checkExpiry() {
        if (accounts.expired && !phone.call) forget(S.account.expired);
    }

    function action(name, label, onClick) {
        const button = element('button', { className: 'sp-icon-btn', type: 'button', 'aria-label': label, title: label }, icon(name));
        button.addEventListener('click', onClick);
        return button;
    }

    function renderCalls() {
        const { calls } = directory;
        show('calls-empty', !calls.length);
        show('clear-calls', calls.length);
        const today = new Date().toDateString();
        byId('calls').replaceChildren(
            ...calls.map(call => {
                const kind = call.missed ? 'missed' : call.incoming ? 'incoming' : 'outgoing';
                const name = nameOf(call);
                const date = new Date(call.at);
                const when = date.toDateString() === today ? hour.format(date) : `${day.format(date)}, ${hour.format(date)}`;
                const detail = [S.calls[kind], name === call.number ? '' : call.number, call.seconds === undefined ? '' : clock(call.seconds)];
                const row = element(
                    'li',
                    { className: `sp-item sp-item-${kind}` },
                    element('span', { className: 'sp-badge' }, icon(`phone-${kind}`)),
                    element('div', { className: 'sp-item-text' }, element('strong', { text: name }), element('span', { text: detail.filter(Boolean).join(' · ') })),
                    element('time', { text: when, datetime: date.toISOString() })
                );
                const tools = element('div', { className: 'sp-item-tools' });
                if (!directory.find(call.number)) tools.append(action('user-plus', fill(S.calls.save, { name }), () => editContact({ number: call.number, name: call.name ?? '' })));
                tools.append(action('phone', fill(S.calls.callBack, { name }), () => dial(call.number)));
                row.append(tools);
                return row;
            })
        );
    }

    function renderContacts() {
        const { contacts } = directory;
        show('contacts-empty', !contacts.length && byId('contact-form').hidden);
        byId('contacts').replaceChildren(
            ...contacts.map(contact => {
                const { name, number, note } = contact;
                return element(
                    'li',
                    { className: 'sp-item' },
                    element('span', { className: 'sp-badge', text: [...name][0].toUpperCase(), 'aria-hidden': 'true' }),
                    element('div', { className: 'sp-item-text' }, element('strong', { text: name }), element('span', { text: [number, note].filter(Boolean).join(' · ') })),
                    element(
                        'div',
                        { className: 'sp-item-tools' },
                        action('trash-2', fill(S.contacts.remove, { name }), () => {
                            directory.remove(number);
                            refresh();
                            byId('add-contact').focus();
                        }),
                        action('pencil', fill(S.contacts.edit, { name }), () => editContact(contact)),
                        action('phone', fill(S.contacts.call, { name }), () => dial(number))
                    )
                );
            })
        );
    }

    const refresh = () => {
        renderCalls();
        renderContacts();
        render();
    };

    const contactForm = byId('contact-form');
    let editing;

    function editContact(contact = {}) {
        editing = contact.number;
        openTab('contacts');
        contactForm.hidden = false;
        ['name', 'number', 'note'].forEach(field => (contactForm.elements[field].value = contact[field] ?? ''));
        ['name', 'number'].forEach(field => setError('contact-', field));
        renderContacts();
        byId('contact-name').focus();
    }

    function closeContact() {
        contactForm.hidden = true;
        renderContacts();
        byId('add-contact').focus();
    }

    contactForm.addEventListener('submit', event => {
        event.preventDefault();
        const contact = Object.fromEntries([...new FormData(contactForm)].map(([key, value]) => [key, value.trim()]));
        setError('contact-', 'name', contact.name ? '' : S.account.errors.required);
        setError('contact-', 'number', !contact.number ? S.account.errors.required : targetUri(contact.number, 'x') ? '' : S.ended.badNumber);
        const wrong = contactForm.querySelector('[aria-invalid="true"]');
        if (wrong) return wrong.focus();
        if (editing) directory.remove(editing);
        directory.put(contact);
        closeContact();
        refresh();
    });
    byId('add-contact').addEventListener('click', () => editContact());
    byId('cancel-contact').addEventListener('click', closeContact);
    byId('clear-calls').addEventListener('click', () => {
        directory.clearCalls();
        renderCalls();
    });

    let filter = 'all';
    const rows = new Map();

    /** Texto de un aviso en el idioma de la página, con su detalle técnico. */
    function sentence({ name, values }) {
        const reason = { registerFailed: S.failures, ended: S.ended }[name]?.[values.reason];
        const text = fill(S.logs.events[name], { ...values, reason });
        return values.technical ? `${text} (${values.technical})` : text;
    }

    const codeText = code => S.logs.codes[code] ?? S.logs.codes[`${Math.floor(code / 100)}xx`] ?? '';
    const block = (title, content) => [element('p', { className: 'sp-log-title', text: title }), element('pre', { text: content, tabindex: '0', role: 'region', 'aria-label': title })];

    function eventRow(entry) {
        const node = element('li', { className: `sp-entry sp-event sp-kind-${entry.kind}` }, element('span', { className: 'sp-mark' }), element('span', { className: 'sp-event-text', text: sentence(entry) }), element('time', { text: seconds.format(entry.at) }));
        return { node };
    }

    /** Fila de una petición SIP, que se abre para leerla entera. */
    function messageRow(entry) {
        const badge = element('span', { className: 'sp-reply' });
        const summary = element(
            'summary',
            {},
            icon(entry.outgoing ? 'arrow-up-right' : 'arrow-down-left'),
            element('span', { className: 'sp-hidden', text: entry.outgoing ? S.logs.sent : S.logs.received }),
            element('strong', { text: entry.method }),
            element('span', { className: 'sp-target', text: entry.target }),
            badge,
            element('time', { text: seconds.format(entry.at) })
        );
        const body = element('div', { className: 'sp-log-body' });
        if (entry.text) body.append(...block(entry.outgoing ? S.logs.sent : S.logs.received, entry.text));
        return { node: element('li', { className: `sp-entry${entry.outgoing ? ' sp-out' : ''}` }, element('details', {}, summary, body)), badge, body, shown: 0 };
    }

    /** Pone en su petición las respuestas que hayan llegado, sin cerrar lo que se está leyendo. */
    function addReplies(row, { replies, method, at }) {
        const last = replies.at(-1);
        row.badge.textContent = last ? `${last.code} ${last.reason}` : method === 'ACK' ? '' : S.logs.waiting;
        row.badge.className = `sp-reply sp-kind-${last?.kind ?? 'waiting'}`;
        replies.slice(row.shown).forEach(reply => {
            const title = [`${S.logs.reply} ${reply.code}`, codeText(reply.code), `${reply.at - at} ms`].filter(Boolean).join(' · ');
            row.body.append(...block(title, reply.text));
        });
        row.shown = replies.length;
    }

    /** Pone al día la lista. Lo nuevo se añade arriba y lo demás no se mueve: así no se cierra lo que se está leyendo. */
    function renderLog() {
        if (byId('panel-logs').hidden) return;
        const { entries } = log;
        const list = byId('log');
        const alive = new Set(entries.map(entry => entry.id));
        rows.forEach(({ node }, id) => {
            if (alive.has(id)) return;
            node.remove();
            rows.delete(id);
        });
        let visible = 0;
        entries.toReversed().forEach(entry => {
            let row = rows.get(entry.id);
            if (!row) {
                row = entry.type === 'event' ? eventRow(entry) : messageRow(entry);
                rows.set(entry.id, row);
                list.prepend(row.node);
            }
            if (row.version !== entry.version) {
                row.version = entry.version;
                if (entry.type === 'sip') addReplies(row, entry);
            }
            row.node.hidden = !matches(entry, filter);
            if (!row.node.hidden) visible += 1;
        });
        show('log-empty', !visible);
        text('log-empty', entries.length ? S.logs.emptyFilter : S.logs.empty);
        ['copy-log', 'save-log', 'clear-log'].forEach(id => (byId(id).disabled = !entries.length));
    }

    byId('log-filter').addEventListener('change', event => {
        filter = event.target.value;
        renderLog();
    });

    const wholeLog = () => toText(log.entries, sentence);
    let copiedTimer;
    let lastCopied = '';

    /**
     * Dice si se copió. VoiceOver calla un aviso idéntico al anterior: el espacio final lo hace distinto.
     * @param {boolean} ok
     */
    function reportCopy(ok) {
        clearTimeout(copiedTimer);
        let message = ok ? S.logs.copied : S.logs.copyFailed;
        if (message === lastCopied) message += '\u00A0';
        lastCopied = message;
        text('copy-status', message);
        copiedTimer = setTimeout(() => text('copy-status', ''), COPIED_MS);
    }

    byId('copy-log').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(wholeLog());
            reportCopy(true);
        } catch {
            reportCopy(false);
        }
    });
    byId('save-log').addEventListener('click', () => {
        const url = URL.createObjectURL(new Blob([wholeLog()], { type: 'text/plain' }));
        element('a', { href: url, download: `softphone-${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.log` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });
    byId('clear-log').addEventListener('click', log.clear);

    /** Datos del audio. Por RTP sin RTCP no se puede medir la ida y vuelta: esa fila se esconde. */
    function renderFacts(stats) {
        show('audio-facts', Boolean(stats));
        if (!stats) return;
        const milliseconds = value => (value === undefined ? undefined : `${decimal.format(value)} ms`);
        const values = {
            ...Object.fromEntries(FACTS.map(name => [name, S.logs.candidates[stats[name]] ?? stats[name]])),
            rate: stats.kilobits === undefined ? undefined : `${decimal.format(stats.kilobits)} kbit/s`,
            jitter: milliseconds(stats.jitter),
            lost: stats.received === undefined ? undefined : fill(S.logs.lost, { lost: Math.max(0, stats.lost ?? 0), total: stats.received + Math.max(0, stats.lost ?? 0) }),
            roundTrip: milliseconds(stats.roundTrip)
        };
        Object.entries(values).forEach(([name, value]) => {
            const node = root.querySelector(`[data-fact="${name}"]`);
            node.hidden = name === 'roundTrip' && value === undefined;
            node.lastElementChild.textContent = value ?? '–';
        });
    }

    /** Una vez por segundo: caducidad, duración y calidad del audio. */
    async function tick() {
        checkExpiry();
        renderExpiry();
        if (phone.call?.state !== 'active') return;
        renderCall(phone.call);
        const stats = await phone.stats(previousStats).catch(() => undefined);
        if (!stats || phone.call?.state !== 'active') return;
        previousStats = stats;
        renderFacts(stats);
    }

    root.querySelectorAll('[data-transport]').forEach(node => (node.hidden = !transports.includes(node.dataset.transport)));
    show('transports', Boolean(engine));
    show('web-only', !engine);
    const expiredBefore = accounts.expired;
    const account = accounts.load();
    fillAccount(account);
    refresh();
    renderAccount();
    openTab(account ? 'calls' : 'account');
    if (expiredBefore) notice(S.account.expired);
    setInterval(tick, TICK_MS);
    document.addEventListener('visibilitychange', () => !document.hidden && checkExpiry());
    if (!engine) addEventListener('beforeunload', event => phone.call && event.preventDefault());
    addEventListener('pagehide', phone.hangUp);
    engine?.onClosing?.(async () => {
        phone.hangUp();
        await phone.disconnect();
    });
    root.classList.add('sp-ready');
    if (account && transports.includes(account.transport)) phone.connect(account);
}
