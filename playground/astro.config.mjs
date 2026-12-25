import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';

/** El componente vive fuera de esta carpeta: sus dependencias se buscan en este `node_modules`. */
const module = path => fileURLToPath(new URL(`./node_modules/${path}`, import.meta.url));

/**
 * `DESKTOP=1` deja la interfaz dentro de la app de escritorio. En la CSP, `connect-src` admite cualquier servidor cifrado,
 * porque lo escribe cada uno, y los de este equipo.
 */
export default defineConfig({
    server: { port: 4330 },
    markdown: { syntaxHighlight: false },
    outDir: process.env.DESKTOP ? '../desktop/ui' : './dist',
    security: {
        csp: {
            directives: [
                "default-src 'self'",
                "img-src 'self' data:",
                "font-src 'self' data:",
                "media-src 'self' blob: mediastream:",
                "object-src 'none'",
                "base-uri 'self'",
                "connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*"
            ],
            scriptDirective: { resources: ["'self'"] }
        }
    },
    vite: {
        resolve: {
            alias: [
                { find: /^@lucide\/astro$/, replacement: module('@lucide/astro') },
                { find: /^sip\.js$/, replacement: module('sip.js/lib/index.js') }
            ]
        },
        server: { fs: { allow: ['..'] } }
    }
});
