/* ============================================================
   Ruteo por dominio
   - bainas.app          → landing (solo la raíz)
   - app.bainas.app      → la app
   - *.workers.dev       → la app (enlace viejo, sigue funcionando)
   Todo lo demás se sirve tal cual desde los estáticos.
   ============================================================ */

const LANDING_HOST = 'bainas.app';

/* ── Comentarios de la app → correo del dueño ──
   Usa el binding FEEDBACK_MAIL (Cloudflare Email Service, ver wrangler.jsonc).
   Si el dominio aún no está listo para enviar, responde 503 y la app abre el
   correo del usuario como plan B. */
const FEEDBACK_TO = 'j.e.carrasquel86@gmail.com';
const FEEDBACK_FROM = { email: 'comentarios@bainas.app', name: 'Bainas App' };
const FEEDBACK_KINDS = { idea: 'Idea', problema: 'Problema', otro: 'Comentario' };
const FEEDBACK_MAX = 2000;

/* ── Digital Asset Links para la app de Android (TWA en Google Play) ──
   Sin esto, la app abre con barra de navegador arriba. Huellas SHA-256:
   - upload: la llave con la que se firma el .aab que se sube a Play.
   - Agregar aquí la huella de "Firma de apps de Google Play" (Play Console →
     Prueba y lanza → Configuración → Integridad de la app) al crear la app. */
const ANDROID_PACKAGE = 'app.bainas.twa';
const ANDROID_FINGERPRINTS = [
    '2B:5F:45:04:69:35:43:B6:D9:BE:75:52:90:71:B8:9C:97:07:EC:FB:0D:6A:32:8B:35:98:9F:A6:B9:BD:B8:AC',
];
const assetLinks = () => new Response(JSON.stringify([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: ANDROID_FINGERPRINTS },
}]), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } });

const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

const allowedOrigin = (origin) => {
    if (!origin) return false;
    try {
        const h = new URL(origin).hostname;
        return h === LANDING_HOST || h.endsWith(`.${LANDING_HOST}`) || h.endsWith('.workers.dev')
            || h === 'localhost' || h === '127.0.0.1';
    } catch { return false; }
};

const clean = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);

async function handleFeedback(request, env) {
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
    if (!allowedOrigin(request.headers.get('Origin'))) return json({ ok: false, error: 'origin' }, 403);

    let data;
    try { data = await request.json(); } catch { return json({ ok: false, error: 'json' }, 400); }

    // Campo trampa: los humanos no lo ven; si viene lleno es un bot. Se responde "ok" sin enviar.
    if (clean(data.website, 200)) return json({ ok: true });

    const message = clean(data.message, FEEDBACK_MAX);
    if (message.length < 3) return json({ ok: false, error: 'empty' }, 400);
    const contact = clean(data.contact, 120);
    const kind = FEEDBACK_KINDS[data.kind] || FEEDBACK_KINDS.otro;
    const version = clean(data.version, 20);

    if (!env.FEEDBACK_MAIL) return json({ ok: false, error: 'not_configured' }, 503);

    const firstLine = message.split('\n')[0].slice(0, 60);
    const text = [
        `Nuevo mensaje desde Bainas (${kind}):`,
        '',
        message,
        '',
        '──────────',
        `Contacto: ${contact || '(no dejó)'}`,
        `Versión: ${version || '?'}`,
        `País: ${request.cf?.country || '?'}`,
        `Navegador: ${clean(request.headers.get('User-Agent'), 300)}`,
        `Fecha: ${new Date().toISOString()}`,
    ].join('\n');

    const msg = {
        from: FEEDBACK_FROM,
        to: FEEDBACK_TO,
        subject: `[Bainas] ${kind}: ${firstLine}`,
        text,
    };
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) msg.replyTo = contact;

    try {
        await env.FEEDBACK_MAIL.send(msg);
        return json({ ok: true });
    } catch (err) {
        console.error('feedback send failed', err?.code, err?.message);
        return json({ ok: false, error: err?.code || 'send_failed' }, 503);
    }
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        if (url.pathname === '/api/feedback') return handleFeedback(request, env);
        if (url.pathname === '/.well-known/assetlinks.json') return assetLinks();

        if (url.hostname === `www.${LANDING_HOST}`) {
            url.hostname = LANDING_HOST;
            return Response.redirect(url.toString(), 301);
        }

        if (url.hostname === LANDING_HOST && (url.pathname === '/' || url.pathname === '/index.html')) {
            return env.ASSETS.fetch(new Request(new URL('/landing', url), request));
        }

        const res = await env.ASSETS.fetch(request);

        // Los enlaces *.workers.dev siguen funcionando, pero no deben salir en
        // Google como copia de app.bainas.app.
        if (url.hostname.endsWith('.workers.dev')) {
            const out = new Response(res.body, res);
            out.headers.set('X-Robots-Tag', 'noindex');
            return out;
        }
        return res;
    },
};
