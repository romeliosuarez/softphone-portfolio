import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, session, shell } from 'electron';
import { startEngine } from './engine/server.js';

/** Puerto fijo: el navegador guarda la configuración por dirección, y con otra no la encontraría al volver a abrir. */
const PORT = 47_360;
const GOODBYE_MS = 2000;
const here = import.meta.dirname;

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let window;
let engine;

if (app.requestSingleInstanceLock()) {
    app.on('second-instance', () => {
        window?.restore();
        window?.focus();
    });
    app.on('window-all-closed', () => app.quit());
    app.whenReady().then(start);
} else {
    app.quit();
}

/**
 * Arranca el motor y abre la ventana. Al cerrarla se deja un momento para colgar, o el otro lado seguiría con la llamada
 * abierta. Minimizada no se frena, para que siga sonando.
 */
async function start() {
    const ui = path.join(here, 'ui');
    engine = await startEngine({ ui, port: PORT }).catch(() => startEngine({ ui }));
    Menu.setApplicationMenu(null);

    const ours = url => URL.canParse(url) && new URL(url).origin === engine.url;
    const wanted = new Set(['media', 'notifications', 'clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler((contents, permission, done) => done(wanted.has(permission) && ours(contents.getURL())));
    session.defaultSession.setPermissionCheckHandler((contents, permission, origin) => wanted.has(permission) && ours(origin));

    window = new BrowserWindow({
        width: 1080,
        height: 780,
        minWidth: 380,
        minHeight: 600,
        show: false,
        backgroundColor: '#0d1522',
        webPreferences: {
            preload: path.join(here, 'preload.cjs'),
            sandbox: true,
            backgroundThrottling: false
        }
    });
    window.once('ready-to-show', () => window.show());
    window.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('https://')) shell.openExternal(url);
        return { action: 'deny' };
    });
    window.webContents.on('will-navigate', (event, url) => {
        if (!ours(url)) event.preventDefault();
    });

    let leaving = false;
    window.on('close', event => {
        if (leaving) return;
        leaving = true;
        event.preventDefault();
        window.hide();
        window.webContents.send('closing');
        const end = () => window.isDestroyed() || window.destroy();
        ipcMain.once('closed', end);
        setTimeout(end, GOODBYE_MS);
    });

    ipcMain.on('engine', event => {
        event.returnValue = ours(event.senderFrame.url) ? { url: `${engine.url.replace('http', 'ws')}/engine?token=${engine.token}` } : undefined;
    });
    ipcMain.on('ringing', (event, ringing) => {
        window.flashFrame(Boolean(ringing));
        if (ringing && window.isMinimized()) window.restore();
    });

    await window.loadURL(`${engine.url}${app.getLocale().startsWith('es') ? '/es/' : '/'}`);
}
