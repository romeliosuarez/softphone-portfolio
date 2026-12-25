/**
 * Llamadas de verdad por un servidor SIP (Kamailio) contra otro teléfono (baresip). Ver `tests/lab/README.md`.
 * @file
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';
import path from 'node:path';
import puppeteer from '../../playground/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import { startEngine } from '../engine/server.js';

const SHOTS = process.env.SHOTS;
const only = process.argv[2];
const engine = await startEngine({ ui: path.join(import.meta.dirname, '../ui') });
const browser = await puppeteer.launch({
    executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
    args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
});
const problems = [];
const step = text => console.log('✓', text);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function open({ desktop }) {
    const page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(9000);
    await page.setViewport({ width: 1100, height: 800 });
    page.on('pageerror', error => problems.push(error.message));
    page.on('console', message => message.type() === 'error' && problems.push(message.text()));
    if (desktop) {
        await page.evaluateOnNewDocument(url => (window.softphoneEngine = { url, ringing: on => (window.rang = on || window.rang) }), `${engine.url.replace('http', 'ws')}/engine?token=${engine.token}`);
    }
    await page.goto(`${engine.url}/es/`);
    await page.waitForSelector('.sp-ready');
    return page;
}

const id = name => `#sp-${name}`;
const text = (page, name) => page.$eval(id(name), node => node.textContent.trim());
const click = (page, name) => page.locator(id(name)).click();
const call = (page, state) => page.waitForSelector(`[data-call="${state}"]`);
const line = (page, state) => page.waitForSelector(`[data-line="${state}"]`);
const says = (page, name, part) => page.waitForFunction((selector, part) => document.querySelector(selector).textContent.includes(part), {}, id(name), part);
const shot = (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png` });

async function account(page, { transport, server = '127.0.0.1', port = '5080', user, password = 'secret' }) {
    await click(page, 'tab-account');
    if (transport) await page.click(`[data-transport="${transport}"]`);
    await page.evaluate(() => (document.querySelector('#sp-more').open = true));
    for (const [name, value] of Object.entries({ server, port, username: user, password, domain: 'lab.test', ...(transport ? {} : { path: '/' }) })) {
        await page.$eval(id(name), (node, value) => (node.value = value), value);
    }
    await click(page, 'connect');
}

async function dial(page, number) {
    await page.$eval(id('number'), (node, value) => (node.value = value), number);
    await click(page, 'dial-button');
}

/** Frecuencia y volumen de lo que suena en el altavoz de la página. */
const heard = page =>
    page.evaluate(async () => {
        const context = new AudioContext({ sampleRate: 8000 });
        const analyser = context.createAnalyser();
        analyser.fftSize = 2048;
        context.createMediaStreamSource(document.querySelector('#sp-audio').srcObject).connect(analyser);
        const bins = new Float32Array(analyser.frequencyBinCount);
        let best = { level: -Infinity };
        for (let i = 0; i < 25; i++) {
            await new Promise(resolve => setTimeout(resolve, 60));
            analyser.getFloatFrequencyData(bins);
            const level = Math.max(...bins);
            if (level > best.level) best = { level, hertz: (bins.indexOf(level) * 8000) / analyser.fftSize };
        }
        await context.close();
        return { level: Number.isFinite(best.level) ? best.level : -200, hertz: best.hertz };
    });

/** Una orden para baresip por su puerto de control. */
function baresip(command, params = '') {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ command, params });
        const socket = net.connect(4444, '127.0.0.1', () => socket.write(`${body.length}:${body},`));
        let answer = '';
        socket.on('data', data => {
            answer += data;
            if (!answer.includes('"response":true')) return;
            socket.destroy();
            resolve(answer);
        });
        socket.on('error', reject);
    });
}

const scenarios = {
    async desktop() {
        const page = await open({ desktop: true });
        for (const transport of ['udp', 'tcp']) {
            await account(page, { transport, user: '100' });
            await line(page, 'ready');
            step(`${transport}: registrado con usuario y contraseña`);
            await dial(page, '200');
            await call(page, 'active');
            const sound = await heard(page);
            assert.ok(Math.abs(sound.hertz - 500) < 15 && sound.level > -50, JSON.stringify(sound));
            step(`${transport}: llamada hecha, se oye su tono de ${Math.round(sound.hertz)} Hz`);
            await wait(1200);
            await click(page, 'tab-logs');
            await page.waitForFunction(() => /kbit/.test(document.querySelector('[data-fact="rate"]').textContent));
            const facts = await page.$$eval('[data-fact]:not([hidden])', nodes => nodes.map(node => node.textContent.trim().replace(/\s+/g, ' ')).join(' | '));
            console.log('  ', facts);
            assert.match(facts, /Perdidos ?0 de \d+/);
            await shot(page, `llamada-${transport}`);
            if (process.env.HEARD) execFileSync('python3', [process.env.HEARD], { stdio: 'inherit' });
            await click(page, 'hold');
            await call(page, 'held');
            const quiet = await heard(page);
            assert.ok(quiet.level < sound.level - 30, JSON.stringify(quiet));
            await click(page, 'hold');
            await call(page, 'active');
            assert.ok((await heard(page)).level > -50);
            step(`${transport}: en espera calla y al volver se oye`);
            await page.click('[data-key="5"]');
            await click(page, 'mute');
            assert.equal(await page.$eval(id('mute'), node => node.getAttribute('aria-pressed')), 'true');
            await click(page, 'hang-up');
            await call(page, 'none');
        }
        const log = await page.$$eval('#sp-log pre', nodes => nodes.map(node => node.textContent).join('\n'));
        assert.match(log, /SIP\/2\.0\/TCP 127\.0\.0\.1/);
        assert.doesNotMatch(log, /response="[0-9a-f]/);
        step('los mensajes se ven y la respuesta a la contraseña va tapada');
        const rows = await page.$$eval('#sp-log > li', nodes => nodes.map(node => (node.querySelector('summary') ?? node).textContent.replace(/\s+/g, ' ')));
        for (const part of [/REGISTER.*401/, /REGISTER.*200 OK/, /INVITE.*200 OK/, /Cuenta registrada/, /Llamada en espera/, /Tono enviado por RTP/]) assert.ok(rows.some(row => part.test(row)), `${part}\n${rows.join('\n')}`);
        await page.evaluate(() => [...document.querySelectorAll('#sp-log details')].find(node => /INVITE/.test(node.textContent)).setAttribute('open', ''));
        await shot(page, 'logs');
        await dial(page, '999');
        await says(page, 'call-state', 'Ese número no existe');
        assert.equal(await page.$$eval('#sp-log details[open]', nodes => nodes.length), 1);
        await page.click('#sp-log-filter [value="errors"]');
        await page.waitForFunction(() => [...document.querySelectorAll('#sp-log > li:not([hidden])')].every(node => /404|no existe/.test(node.textContent)));
        assert.ok((await page.$$('#sp-log > li:not([hidden])')).length >= 2);
        await page.evaluate(() => (navigator.clipboard.writeText = async value => void (window.copied = value)));
        await click(page, 'copy-log');
        await says(page, 'copy-status', 'Copiado');
        assert.match(await page.evaluate(() => window.copied), /# Conectando con 127\.0\.0\.1:5080 por UDP[^]*>>>\nREGISTER[^]*<<<\nSIP\/2\.0 401/);
        await click(page, 'clear-log');
        await page.waitForFunction(() => !document.querySelector('#sp-log > li'));
        step('logs: cada petición con su respuesta, avisos, filtro, copiar y vaciar');
    },

    async incoming() {
        const page = await open({ desktop: true });
        await account(page, { transport: 'udp', user: '100' });
        await line(page, 'ready');
        await click(page, 'tab-contacts');
        await click(page, 'add-contact');
        await page.type(id('contact-name'), 'Ana Contreras');
        await page.type(id('contact-number'), '200');
        await page.type(id('contact-note'), 'Prefiere que la llamen por la tarde');
        await page.keyboard.press('Enter');
        await baresip('dial', '100@lab.test');
        await call(page, 'ringing');
        assert.equal(await text(page, 'who'), 'Ana Contreras');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'sp-answer');
        assert.equal(await page.evaluate(() => window.rang), true);
        await wait(300);
        await shot(page, 'entrante');
        await click(page, 'answer');
        await call(page, 'active');
        const sound = await heard(page);
        assert.ok(Math.abs(sound.hertz - 500) < 15, JSON.stringify(sound));
        step('entrante: sale el contacto, se contesta y se oye');
        await baresip('hangup');
        await call(page, 'none');
        await says(page, 'call-state', 'Llamada terminada');
        step('cuelga el otro y el teléfono se entera');
        await wait(500);
        await baresip('dial', '100@lab.test');
        await call(page, 'ringing');
        await baresip('hangup');
        await says(page, 'call-state', 'Llamada perdida');
        await click(page, 'tab-calls');
        assert.equal(await page.$$eval('.sp-item-missed', nodes => nodes.length), 1);
        step('si cuelga antes, queda como perdida');
        await shot(page, 'historial');
    },

    async failures() {
        const page = await open({ desktop: true });
        await click(page, 'connect');
        assert.equal(await text(page, 'server-error'), 'Falta este dato.');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'sp-server');
        await account(page, { transport: 'udp', user: '101', password: 'mala' });
        await says(page, 'account-notice', 'no acepta');
        await account(page, { transport: 'tcp', user: '101', port: '5999' });
        await says(page, 'account-notice', 'No se puede conectar');
        await account(page, { transport: 'udp', user: '101', server: 'no-existe.invalid' });
        await says(page, 'account-notice', 'No existe ningún servidor');
        step('contraseña mala, puerto cerrado y nombre inexistente, cada uno con su aviso');
        await account(page, { transport: 'udp', user: '101' });
        await line(page, 'ready');
        await dial(page, '999');
        await says(page, 'call-state', 'Ese número no existe');
        step('número inexistente');
        await page.reload();
        await line(page, 'ready');
        await page.evaluate(() => {
            const saved = JSON.parse(localStorage.getItem('softphone-config'));
            localStorage.setItem('softphone-config', JSON.stringify({ ...saved, expiresAt: Date.now() + 2500 }));
        });
        await page.reload();
        await line(page, 'ready');
        await dial(page, '200');
        await call(page, 'active');
        await wait(3500);
        assert.equal(await page.$eval('[data-softphone]', node => node.dataset.call), 'active');
        await click(page, 'hang-up');
        await says(page, 'account-notice', 'Son más de las 12');
        assert.equal(await page.evaluate(() => localStorage.getItem('softphone-config')), null);
        await line(page, 'offline');
        assert.equal(await page.$eval(id('password'), node => node.value), '');
        step('caduca: espera a que acabe la llamada y borra la cuenta');
    },

    /** Un servidor hecho a mano, para lo que uno normal no manda. */
    async odd() {
        const server = dgram.createSocket('udp4');
        await new Promise(resolve => server.bind(0, '127.0.0.1', resolve));
        const seen = [];
        const field = (text, name) => new RegExp(`^${name}: (.*)$`, 'im').exec(text)[1];
        let phone;
        server.on('message', (data, from) => {
            const text = data.toString();
            if (!text.trim()) return;
            seen.push(text);
            phone = from;
            const same = tag => `Via: ${field(text, 'Via')}\r\nFrom: ${field(text, 'From')}\r\nTo: ${field(text, 'To')}${/;tag=/.test(field(text, 'To')) ? '' : `;tag=${tag}`}\r\nCall-ID: ${field(text, 'Call-ID')}\r\nCSeq: ${field(text, 'CSeq')}\r\n`;
            const answer = extra => server.send(`SIP/2.0 200 OK\r\n${same('s')}${extra}`, from.port, from.address);
            if (text.startsWith('REGISTER')) answer(`Contact: ${field(text, 'Contact').replace(/;expires=\d+/, '')};expires=${/expires[:=] ?0/i.test(text) ? 0 : 300}\r\nContent-Length: 0\r\n\r\n`);
            else if (text.startsWith('INVITE')) {
                const sdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 40002 RTP/AVP 8\r\n';
                answer(`Contact: <sip:s@127.0.0.1:${server.address().port}>\r\nContent-Type: application/sdp\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`);
            } else if (/^(BYE|INFO)/.test(text)) answer('Content-Length: 0\r\n\r\n');
        });
        const arrives = async pattern => {
            for (let i = 0; i < 40; i++) {
                const found = seen.find(text => pattern.test(text));
                if (found) return found;
                await wait(100);
            }
            assert.fail(`no llegó ${pattern}`);
        };
        const page = await open({ desktop: true });
        await page.evaluate(() => (document.querySelector('#sp-display-name').value = 'Ana "la" \\ X'));
        await account(page, { transport: 'udp', port: String(server.address().port), user: '100' });
        await line(page, 'ready');
        await page.waitForFunction(() => /Contact: <sip:100@127\.0\.0\.1:\d+;/.test(document.querySelector('#sp-log').textContent) || (document.querySelector('#sp-tab-logs').click(), false));
        assert.match(field(seen[0], 'From'), /^"Ana \\"la\\" \\\\ X" </);
        step('un nombre con comillas no rompe el registro');

        await dial(page, '200');
        await call(page, 'active');
        await page.click('[data-key="7"]');
        assert.match(await arrives(/^INFO/), /Signal=7/);
        step('si el otro no admite tonos por el audio, van por SIP');
        await page.reload();
        await arrives(/^BYE/);
        step('al recargar o cerrar, cuelga');

        await line(page, 'ready');
        server.send(`INVITE sip:100@lab.test SIP/2.0\r\nVia: SIP/2.0/UDP 127.0.0.1:${server.address().port};branch=z9hG4bKodd\r\nMax-Forwards: 70\r\nFrom: <sip:%25ff%25fe@lab.test>;tag=o\r\nTo: <sip:100@lab.test>\r\nCall-ID: odd\r\nCSeq: 1 INVITE\r\nContact: <sip:s@127.0.0.1:${server.address().port}>\r\nContent-Length: 0\r\n\r\n`, phone.port, phone.address);
        await call(page, 'ringing');
        assert.equal(await text(page, 'who'), '%ff%fe');
        await click(page, 'decline');
        step('un número ilegible suena igual');

        const before = seen.length;
        await click(page, 'tab-account');
        await click(page, 'connect');
        await wait(100);
        await line(page, 'ready');
        assert.ok(seen.slice(before).some(message => message.startsWith('REGISTER') && /expires[:=] ?0/i.test(message)));
        step('al reconectar, da de baja lo anterior');
        await click(page, 'forget');
        await wait(600);
        await click(page, 'tab-logs');
        await wait(100);
        assert.equal(await page.$$eval('#sp-log > li', nodes => nodes.length), 0);
        step('al borrar la cuenta no queda nada en los logs');
        server.close();
    },

    async web() {
        const [a, b] = [await open({}), await open({})];
        assert.equal(await a.$eval(id('transports'), node => node.hidden), true);
        await account(a, { user: '300', server: 'ws://127.0.0.1', port: '5081' });
        await account(b, { user: '301', server: 'ws://127.0.0.1', port: '5081' });
        await Promise.all([line(a, 'ready'), line(b, 'ready')]);
        step('web: dos navegadores registrados por WebSocket, sin motor');
        await dial(a, '301');
        await call(b, 'ringing');
        await call(a, 'alerting');
        await b.bringToFront();
        await click(b, 'answer');
        await Promise.all([call(a, 'active'), call(b, 'active')]);
        for (const page of [a, b]) {
            await page.bringToFront();
            assert.ok((await heard(page)).level > -60);
        }
        step('web: se oyen los dos');
        await click(b, 'hold');
        await call(b, 'held');
        await click(b, 'hold');
        await call(b, 'active');
        await click(b, 'hang-up');
        await call(a, 'none');
        await a.bringToFront();
        await dial(a, '301');
        await call(b, 'ringing');
        await b.bringToFront();
        await click(b, 'decline');
        await says(a, 'call-state', 'Han rechazado');
        step('web: espera, colgar y rechazar');
    }
};

const chosen = only ? { [only]: scenarios[only] } : scenarios;
let failed = false;
for (const [name, run] of Object.entries(chosen)) {
    await run().catch(async error => {
        failed = true;
        console.error('✗', name, error.message.split('\n').slice(0, 6).join('\n'));
        for (const context of browser.browserContexts()) for (const page of await context.pages()) {
            console.error('  ', await page.evaluate(async () => { const r = document.querySelector('[data-softphone]'); return r && `${r.dataset.line}/${r.dataset.call} · ${r.querySelector('.sp-screen').innerText.replace(/\n/g, ' | ')} · ${document.querySelector('#sp-account-notice').textContent}\n${(document.querySelector('#sp-tab-logs').click(), await new Promise(done => setTimeout(done, 200)), [...document.querySelectorAll('#sp-log li')].slice(0, 8).map(node => node.textContent.slice(0, 160).trim().replace(/\s+/g, ' ')).join('\n'))}`; }).catch(() => ''));
        }
    });
    for (const context of browser.browserContexts()) if (context !== browser.defaultBrowserContext()) await context.close();
}
await browser.close();
await engine.close();
if (problems.length) console.error('Errores en la consola:\n', [...new Set(problems)].join('\n '));
process.exit(failed || problems.length ? 1 : 0);
