# Softphone SIP

Creado por **Romelio E. Suarez Espinosa**.

Un teléfono SIP como Zoiper: se registra con usuario y contraseña en una centralita o un proveedor, hace llamadas y las recibe. La misma interfaz sale en dos sitios:

| | Transporte | Cómo viaja la voz | Dónde vive |
| --- | --- | --- | --- |
| **Web** | WSS | WebRTC, del navegador al servidor SIP | Estático: vale Netlify, sin backend |
| **App de escritorio** (Electron) | UDP, TCP o WSS | RTP con G.711 por UDP (con WSS, WebRTC) | En el equipo, con un motor en Express |

Un navegador no puede abrir UDP ni TCP, por eso la web solo ofrece WSS. Para usarla, el servidor SIP tiene que admitir WebSocket y WebRTC (en Asterisk, `res_http_websocket` y un endpoint con `webrtc=yes`; suele ser `wss://servidor:8089/ws`).

## Requisitos

| Para | Hace falta |
| --- | --- |
| La web y la app | Node 22.23.4 o superior (22, 24 o 26) y npm |
| Llamar | Una cuenta SIP y un micrófono |
| Las llamadas de prueba | Linux con Kamailio y baresip, y Google Chrome |

La app se ha probado en Debian 13.

## Levantarlo

Desde la carpeta del proyecto. La app usa la interfaz de `playground/`, así que se instalan los dos:

```sh
npm --prefix playground install
npm --prefix desktop install

npm --prefix desktop start      # la app: compila la interfaz y la abre
npm --prefix playground run dev # la web, en http://localhost:4330/es/
```

Sin centralita a mano, `desktop/tests/lab/README.md` monta una de prueba en este equipo.

## Compilarlo

```sh
npm --prefix playground run build   # la web estática, en playground/dist/
npm --prefix desktop run package    # el instalador, en desktop/release/
```

El instalador sale para el sistema en el que se ejecuta: AppImage en Linux, NSIS en Windows y DMG en Mac. Los de Windows y Mac salen sin firmar, así que esos sistemas avisarán al abrirlos.

## Qué hace cada parte

- `component/`: la interfaz. `Softphone.astro` y `softphone.css`; dentro de `client/`:
  - `phone.js`: el teléfono sin pantalla, sobre SIP.js: registro, reintentos, una llamada a la vez, espera, tonos.
  - `account.js`: la cuenta, su validación y su caducidad.
  - `engine-link.js`, `engine-transport.js`, `engine-media.js`, `audio/`: lo que usa cuando hay motor.
  - `directory.js` (contactos e historial), `log.js` (los logs), `trace.js` (el dibujo de la voz), `main.js` (la pantalla).
- `desktop/`: `main.js` (Electron) y `engine/`, el motor:
  - `server.js`: Express y el WebSocket con la ventana.
  - `sip-socket.js`, `sip-wire.js`: la conexión UDP o TCP, las repeticiones por UDP y el cambio de direcciones.
  - `media.js`, `sdp.js`, `g711.js`: el audio.
- `strings/`: todos los textos, en español e inglés.
- `playground/`: un Astro mínimo para verlo y compilarlo.

## Los logs

La pestaña **Logs** junta cada petición SIP con sus respuestas (código, qué significa y cuánto tardó) y los avisos del teléfono: conexión, registro, reintentos, llamadas y errores. Se filtran, se copian y se descargan en un `.log` para mandárselo a quien lleve la centralita. Guarda las últimas 200 entradas en memoria: se pierden al cerrar y al borrarse la cuenta. No llevan la respuesta a la contraseña ni las teclas marcadas; sí números, usuario y direcciones IP.

## La cuenta caduca

Se guarda en `localStorage` (`softphone-config`) y se borra a las 12 de la noche, hora del equipo. Si a esa hora hay una llamada, espera a que termine. Los contactos y el historial (`softphone-directory`) no caducan.

La contraseña está ahí en claro hasta entonces: puede leerla quien use ese navegador, y cualquier script de la misma web.

## Seguridad del motor

Solo escucha en `127.0.0.1`, comprueba `Host` y `Origin`, y pide una clave que cambia en cada arranque, para que ninguna página abierta en el navegador pueda llamar con él. Por UDP solo atiende a la dirección del servidor. La voz se acepta de la primera dirección que hable, y si habla la anunciada en la llamada, manda ella. SIP y RTP por UDP o TCP van **sin cifrar**, como en cualquier teléfono con esos transportes.

## Montarlo en la web

1. Copia `component/` a `src/components/softphone/` y cambia el import de `Icon` por el de la web.
2. Instala `sip.js` y pasa los textos: `<Softphone strings={…} lang={locale} downloadUrl="…" />`.
3. En la CSP, `connect-src` necesita `wss:`, porque el servidor lo escribe cada uno, y `media-src`, `blob: mediastream:`.

## Límites

- Una llamada a la vez: a la segunda se le contesta «ocupado». Sin transferencias ni vídeo.
- Con motor, solo G.711 (PCMA y PCMU). Sin SRTP, TLS ni RTCP.
- Sin servidor TURN: por WSS, detrás de una red muy cerrada puede conectar y no oírse.
- La app tiene que estar abierta para recibir llamadas.

## Pruebas

```sh
npm --prefix playground test
npm --prefix desktop test
npm --prefix desktop run test:calls   # llamadas de verdad; necesita el servidor de prueba en marcha
```

## Dependencias forzadas

Los `overrides` de `playground/package.json` y `desktop/package.json` fuerzan versiones sin vulnerabilidades conocidas de paquetes que llegan a través de `svgo` (Astro) y de `electron-builder`. Se pueden quitar cuando esos paquetes las pidan por su cuenta; `electron-builder` ya lo hace en la versión 27, todavía en alfa.

## Créditos

Diseño y desarrollo: **Romelio E. Suarez Espinosa**.

Usa [SIP.js](https://sipjs.com), [Astro](https://astro.build), [Electron](https://www.electronjs.org), [Express](https://expressjs.com) y [ws](https://github.com/websockets/ws) (MIT), los iconos de [Lucide](https://lucide.dev) (ISC) y las fuentes Manrope y Outfit (OFL 1.1).

## Licencia

[MIT](LICENSE) © 2026 Romelio E. Suarez Espinosa.
