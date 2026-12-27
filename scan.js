/* ============================================================
   Escanear precio con la cámara
   Lee el precio de una etiqueta con OCR (Tesseract.js) dentro del
   propio teléfono y lo muestra convertido con las tasas de la app.
   - Nada se envía a un servidor: el OCR corre en un Web Worker.
   - El lector (~7 MB) se descarga solo la primera vez que se abre
     el escáner, desde /vendor/tesseract (mismo dominio), y queda
     guardado para usarse sin conexión.
   Usa funciones de app.js (rates, setAmount, setCurrency, ...).
   ============================================================ */
(() => {
    'use strict';

    const VENDOR = new URL('/vendor/tesseract/', location.href).href;
    const SHEET_ID = 'scan-sheet';
    const LOOP_DELAY_MS = 350;      // pausa entre lecturas en vivo
    const FRAME_W = 0.84;           // recuadro: fracción del ancho de la vista
    const FRAME_H = 0.42;           // recuadro: fracción del alto de la vista
    // Pasadas de lectura, en orden; se para en la primera que da un precio claro.
    // - 'red': canal rojo con contraste estirado. Las etiquetas de colores
    //   (naranja, amarillo, rojo) quedan casi blancas y los números oscuros
    //   resaltan; con esto se leyó bien la etiqueta "REF 3,99" naranja.
    // - 'luma': gris normal, para etiquetas blancas o con letras de color.
    // Tesseract lee mejor letras medianas que gigantes, por eso se reduce.
    const PASSES = [
        { channel: 'red', psm: '6', width: 640 },
        { channel: 'red', psm: '6', width: 1100 },
        { channel: 'luma', psm: '3', width: 640 },
        { channel: 'luma', psm: '3', width: 1200 },
    ];

    const el = (id) => document.getElementById(id);

    let ocr = null;                 // worker de Tesseract
    let ocrPromise = null;
    let stream = null;
    let isOpen = false;
    let paused = false;
    let busy = false;
    let loopTimer = null;
    let photoMode = false;
    let priceCur = 'usd';           // moneda elegida para el precio leído
    let candidates = [];            // precios encontrados en la última lectura confirmada
    let selected = 0;
    let pendingKey = null;          // para confirmar una lectura en vivo hay que verla dos veces

    const fmt2 = new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const SYM = { usd: '$', eur: '€', bs: 'Bs' };

    const setStatus = (msg) => {
        const s = el('scan-status');
        if (!s) return;
        s.textContent = msg || '';
        s.classList.toggle('hidden', !msg);
    };

    // ── Carga perezosa del OCR ──────────────────────────────────
    const loadScript = (src) => new Promise((resolve, reject) => {
        if (window.Tesseract) { resolve(); return; }
        const sc = document.createElement('script');
        sc.src = src;
        sc.onload = resolve;
        sc.onerror = () => reject(new Error('No se pudo cargar el lector'));
        document.head.appendChild(sc);
    });

    const getOcr = () => {
        if (ocr) return Promise.resolve(ocr);
        if (ocrPromise) return ocrPromise;
        ocrPromise = (async () => {
            setStatus('Preparando el lector… (solo la primera vez)');
            await loadScript(`${VENDOR}tesseract.min.js?v=7.0.0`);
            const w = await window.Tesseract.createWorker('eng', 1, {
                workerPath: `${VENDOR}worker.min.js`,
                corePath: `${VENDOR}core`,
                langPath: `${VENDOR}lang`,
                gzip: true,
                logger: (m) => {
                    if (!isOpen || !m || typeof m.progress !== 'number') return;
                    if (/loading|initializ/i.test(m.status || '') && m.progress < 1) {
                        setStatus(`Preparando el lector… ${Math.round(m.progress * 100)}%`);
                    }
                },
            });
            ocr = w;
            return w;
        })().catch((err) => { ocrPromise = null; throw err; });
        return ocrPromise;
    };

    // ── Lectura de precios en el texto ──────────────────────────
    // "1.250,50" → 1250.5 · "12,99" → 12.99 · "1,250.50" → 1250.5 · "1.250" → 1250
    const parsePrice = (raw) => {
        const s = raw.replace(/[^\d.,]/g, '').replace(/^[.,]+|[.,]+$/g, '');
        if (!s) return NaN;
        const last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
        if (last === -1) return Number(s);
        const decimals = s.length - last - 1;
        const both = s.includes('.') && s.includes(',');
        const repeated = (s.match(/[.,]/g) || []).length > 1;
        if (!both && (decimals === 3 || repeated)) return Number(s.replace(/[.,]/g, ''));
        return Number(`${s.slice(0, last).replace(/[.,]/g, '')}.${s.slice(last + 1)}`);
    };

    const detectCurrency = (text) => {
        if (/b\s*s/i.test(text)) return 'bs';
        if (/€|eur/i.test(text)) return 'eur';
        if (/\$|usd|ref/i.test(text)) return 'usd';
        return null;
    };

    const NUMBER_RE = /\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/g;

    // Busca precios palabra por palabra. Cada número suma puntos por tamaño de
    // letra, símbolo de moneda y decimales, y por estar cerca del punto de
    // interés (el centro del recuadro o donde se tocó la foto).
    // size: { w, h } de la imagen leída · focus: { x, y } relativo (0..1)
    const extractPrices = (data, size, focus = { x: 0.5, y: 0.5 }) => {
        const lines = [];
        (data.blocks || []).forEach((b) => (b.paragraphs || []).forEach((p) => (p.lines || []).forEach((l) => lines.push(l))));
        const found = [];
        lines.forEach((line) => {
            const cur = detectCurrency(line.text || '');
            const words = line.words && line.words.length ? line.words : [line];
            words.forEach((word) => {
                const text = word.text || '';
                const box = word.bbox || line.bbox;
                (text.match(NUMBER_RE) || []).forEach((m) => {
                    const value = parsePrice(m);
                    if (!Number.isFinite(value) || value <= 0 || value >= 1e9) return;
                    const digits = m.replace(/\D/g, '').length;
                    const decimals = /[.,]\d{2}$/.test(m);
                    const height = box ? Math.max(1, box.y1 - box.y0) : 1;
                    let score = height * (Math.max(20, word.confidence || line.confidence || 50) / 100);
                    if (cur) score *= 1.6;
                    if (decimals) score *= 1.4;
                    if (digits === 1) score *= 0.5;
                    if (digits >= 8 && !decimals) score *= 0.2; // códigos de barra
                    if (box && size && size.w && size.h) {
                        const dx = ((box.x0 + box.x1) / 2) / size.w - focus.x;
                        const dy = ((box.y0 + box.y1) / 2) / size.h - focus.y;
                        const d = Math.sqrt(dx * dx + dy * dy);
                        score *= 1 / (1 + (d * 3) ** 2);
                    }
                    found.push({ value, cur, score, decimals });
                });
            });
        });
        const seen = new Set();
        const top = found.reduce((m, c) => Math.max(m, c.score), 0);
        return found
            .filter((c) => c.score >= top * 0.25) // lo muy pequeño o dudoso no se ofrece
            .sort((a, b) => b.score - a.score)
            .filter((c) => { const k = c.value.toFixed(2); if (seen.has(k)) return false; seen.add(k); return true; })
            .slice(0, 3);
    };

    // ── Conversión con las tasas de la app ─────────────────────
    const appRates = () => {
        try { if (typeof rates === 'function') return rates(); } catch (e) { /* app.js no listo */ }
        return null;
    };

    const curOf = (c) => c.cur || priceCur;

    const renderResult = () => {
        const box = el('scan-result');
        const useBtn = el('scan-use');
        if (!box) return;
        const c = candidates[selected];
        if (useBtn) useBtn.disabled = !c;
        if (!c) {
            box.innerHTML = `<p class="scan-hint" id="scan-hint">${photoMode
                ? '<strong>Toca el precio en la foto</strong> y lo leo.'
                : '<strong>Pon el precio dentro del recuadro amarillo</strong> y espera un momento. No hace falta tocar nada.'}</p>`;
            return;
        }
        const r = appRates() || {};
        const cur = curOf(c);
        let main = '';
        let sub = '';
        let alt = '';
        if (cur === 'bs') {
            const usd = r.bcv > 0 ? c.value / r.bcv : 0;
            main = `$ ${fmt2.format(usd)}`;
            sub = `Bs ${fmt2.format(c.value)} ÷ ${fmt2.format(r.bcv || 0)} (BCV)`;
            if (r.binance > 0) alt = `En USDT (P2P): ${fmt2.format(c.value / r.binance)}`;
        } else {
            const rate = cur === 'eur' ? r.euro : r.bcv;
            main = `Bs ${fmt2.format(c.value * (rate || 0))}`;
            sub = `${SYM[cur]} ${fmt2.format(c.value)} × ${fmt2.format(rate || 0)} (BCV${cur === 'eur' ? ' €' : ''})`;
            if (cur === 'usd' && r.binance > 0) alt = `A tasa P2P: Bs ${fmt2.format(c.value * r.binance)}`;
        }
        const chips = candidates.length > 1
            ? `<div class="scan-chips" role="group" aria-label="Otros números leídos">${candidates.map((x, i) =>
                `<button type="button" class="scan-chip${i === selected ? ' is-selected' : ''}" data-i="${i}">${SYM[curOf(x)]} ${fmt2.format(x.value)}</button>`).join('')}</div>`
            : '';
        box.innerHTML = `
            <p class="scan-main">${main}</p>
            <p class="scan-sub">${sub}</p>
            ${alt ? `<p class="scan-alt">${alt}</p>` : ''}
            ${chips}`;
    };

    // ── Imagen a leer ───────────────────────────────────────────
    // Recorta lo que está dentro del recuadro, considerando que el video se
    // muestra con object-fit: cover.
    const grabFrame = () => {
        const video = el('scan-video');
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh) return null;
        const view = el('scan-view').getBoundingClientRect();
        const scale = Math.max(view.width / vw, view.height / vh);
        const shownW = view.width / scale;
        const shownH = view.height / scale;
        const sw = shownW * FRAME_W;
        const sh = shownH * FRAME_H;
        const sx = (vw - sw) / 2;
        const sy = (vh - sh) / 2;
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(sw);
        canvas.height = Math.round(sh);
        canvas.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        return canvas;
    };

    // Reduce la imagen y la pasa a gris (canal rojo o luminancia) con el
    // contraste estirado entre el 1% más oscuro y el 1% más claro.
    const prepare = (src, srcW, srcH, maxW, channel) => {
        const scale = Math.min(3, maxW / srcW);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(srcW * scale);
        canvas.height = Math.round(srcH * scale);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const px = img.data;
        const n = px.length / 4;
        const gray = new Uint8Array(n);
        const hist = new Uint32Array(256);
        for (let i = 0; i < n; i++) {
            const r = px[i * 4];
            const v = channel === 'red' ? r : (r * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
            gray[i] = v;
            hist[gray[i]]++;
        }
        const cut = n * 0.01;
        let lo = 0;
        let hi = 255;
        for (let acc = 0, v = 0; v < 256; v++) { acc += hist[v]; if (acc > cut) { lo = v; break; } }
        for (let acc = 0, v = 255; v >= 0; v--) { acc += hist[v]; if (acc > cut) { hi = v; break; } }
        const k = 255 / Math.max(1, hi - lo);
        for (let i = 0; i < n; i++) {
            const v = Math.max(0, Math.min(255, (gray[i] - lo) * k));
            px[i * 4] = v; px[i * 4 + 1] = v; px[i * 4 + 2] = v;
        }
        ctx.putImageData(img, 0, 0);
        return canvas;
    };

    // Un precio "claro" trae símbolo de moneda o decimales; con eso basta
    const isClear = (found) => found.length && (found[0].cur || !Number.isInteger(found[0].value));

    const recognize = async (src, srcW, srcH, focus) => {
        const w = await getOcr();
        let best = [];
        for (const pass of PASSES) {
            await w.setParameters({ tessedit_pageseg_mode: pass.psm });
            const canvas = prepare(src, srcW, srcH, pass.width, pass.channel);
            const { data } = await w.recognize(canvas, {}, { text: true, blocks: true });
            const found = extractPrices(data, { w: canvas.width, h: canvas.height }, focus);
            if (isClear(found)) return found;
            if (!best.length) best = found;
        }
        return best;
    };

    // En una foto entera el precio es una parte chica y el lector se pierde
    // entre tantas cosas. Al tocar el precio se lee solo un recuadro alrededor
    // del toque, como si se hubiera apuntado con la cámara.
    const TAP_W = 0.55;     // ancho del recuadro: fracción del ancho de la foto
    const TAP_RATIO = 0.5;  // alto = ancho × esto

    const tapToRegion = (img, clientX, clientY) => {
        const box = img.getBoundingClientRect();
        const W = img.naturalWidth;
        const H = img.naturalHeight;
        const scale = Math.min(box.width / W, box.height / H); // object-fit: contain
        const offX = (box.width - W * scale) / 2;
        const offY = (box.height - H * scale) / 2;
        const x = (clientX - box.left - offX) / scale;
        const y = (clientY - box.top - offY) / scale;
        if (x < 0 || y < 0 || x > W || y > H) return null;
        const w = Math.min(W, Math.round(W * TAP_W));
        const h = Math.min(H, Math.round(w * TAP_RATIO));
        const sx = Math.max(0, Math.min(W - w, Math.round(x - w / 2)));
        const sy = Math.max(0, Math.min(H - h, Math.round(y - h / 2)));
        return {
            sx, sy, w, h,
            focus: { x: (x - sx) / w, y: (y - sy) / h }, // dónde se tocó, dentro del recuadro
            // posición del recuadro en pantalla, relativa a la vista
            view: { left: offX + sx * scale, top: offY + sy * scale, width: w * scale, height: h * scale },
        };
    };

    const readRegion = async (img, r) => {
        const canvas = document.createElement('canvas');
        canvas.width = r.w;
        canvas.height = r.h;
        canvas.getContext('2d').drawImage(img, r.sx, r.sy, r.w, r.h, 0, 0, r.w, r.h);
        return recognize(canvas, r.w, r.h, r.focus);
    };

    // ── Lectura continua ────────────────────────────────────────
    const scheduleNext = () => {
        clearTimeout(loopTimer);
        if (isOpen && !paused && !photoMode && stream) loopTimer = setTimeout(tick, LOOP_DELAY_MS);
    };

    const tick = async () => {
        if (!isOpen || paused || photoMode || busy || document.hidden) { scheduleNext(); return; }
        const frame = grabFrame();
        if (!frame) { scheduleNext(); return; }
        busy = true;
        try {
            const found = await recognize(frame, frame.width, frame.height);
            if (!isOpen || paused || photoMode) return;
            setStatus(LIVE_STATUS);
            const top = isClear(found) ? found[0] : null;
            const key = top ? top.value.toFixed(2) : null;
            // Un precio con decimales (3,99) se acepta a la primera; uno sin
            // decimales tiene que salir igual en dos lecturas seguidas.
            if (top && (top.decimals || key === pendingKey)) {
                candidates = found;
                selected = 0;
                freeze();
                renderResult();
            }
            pendingKey = key;
        } catch (err) {
            setStatus(navigator.onLine ? 'No se pudo preparar el lector. Intenta de nuevo.' : 'Sin conexión: el lector se descarga la primera vez que se usa.');
            paused = true;
            updatePauseBtn();
        } finally {
            busy = false;
            scheduleNext();
        }
    };

    const LIVE_STATUS = 'Buscando el precio…';

    // Al encontrar un precio la imagen se congela para que se pueda leer con calma
    const freeze = () => {
        paused = true;
        clearTimeout(loopTimer);
        el('scan-video').pause();
        setStatus('');
        el('scan-view').classList.add('is-found');
        updatePauseBtn();
    };

    const resume = () => {
        paused = false;
        el('scan-view').classList.remove('is-found');
        resetResult();
        el('scan-video').play().catch(() => {});
        setStatus(ocr ? LIVE_STATUS : 'Preparando el lector… (solo la primera vez)');
        updatePauseBtn();
        scheduleNext();
    };

    const startCamera = async () => {
        const video = el('scan-video');
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setStatus('Tu navegador no permite usar la cámara aquí. Usa una foto.');
            return false;
        }
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
            });
        } catch (err) {
            stream = null;
            setStatus(err && err.name === 'NotAllowedError'
                ? 'Sin permiso para la cámara. Actívalo en el navegador o usa una foto.'
                : 'No se pudo abrir la cámara. Usa una foto.');
            return false;
        }
        if (!isOpen) { stopCamera(); return false; } // se cerró mientras pedía permiso
        video.srcObject = stream;
        try { await video.play(); } catch (e) { /* autoplay: muted ya lo permite */ }
        return true;
    };

    const stopCamera = () => {
        clearTimeout(loopTimer);
        if (stream) stream.getTracks().forEach((t) => t.stop());
        stream = null;
        const video = el('scan-video');
        if (video) video.srcObject = null;
    };

    const updatePauseBtn = () => {
        const btn = el('scan-pause');
        if (!btn) return;
        btn.querySelector('span').textContent = photoMode ? 'Volver a la cámara' : (paused ? 'Escanear otro' : 'Pausar');
        btn.classList.toggle('is-selected', paused && !photoMode);
    };

    const showPhoto = (on) => {
        photoMode = on;
        el('scan-video').classList.toggle('hidden', on);
        el('scan-photo').classList.toggle('hidden', !on);
        el('scan-view').classList.toggle('is-photo', on);
        el('scan-view').classList.remove('is-found');
        el('scan-tap').classList.add('hidden');
        updatePauseBtn();
    };

    const resetResult = () => {
        candidates = [];
        selected = 0;
        pendingKey = null;
        renderResult();
    };

    const open = async () => {
        isOpen = true;
        paused = false;
        showPhoto(false);
        resetResult();
        setStatus('Abriendo la cámara…');
        getOcr().catch(() => {
            setStatus(navigator.onLine ? 'No se pudo preparar el lector. Intenta de nuevo.' : 'Sin conexión: el lector se descarga la primera vez que se usa.');
        });
        const ok = await startCamera();
        if (ok && isOpen) {
            if (ocr) setStatus(LIVE_STATUS);
            scheduleNext();
        }
    };

    const close = () => {
        isOpen = false;
        stopCamera();
    };

    const onPhoto = async (file) => {
        if (!file) return;
        stopCamera();
        showPhoto(true);
        resetResult();
        const img = el('scan-photo');
        const url = URL.createObjectURL(file);
        // Una foto entera trae demasiadas cosas; se pide tocar el precio
        img.onload = () => {
            setStatus('Toca el precio en la foto');
            URL.revokeObjectURL(url);
        };
        img.src = url;
    };

    const useAmount = () => {
        const c = candidates[selected];
        if (!c) return;
        try {
            if (typeof setCurrency === 'function') setCurrency(curOf(c));
            if (typeof setAmount === 'function') setAmount(Math.round(c.value * 100) / 100);
            if (typeof closeOverlay === 'function') closeOverlay(SHEET_ID);
            if (typeof showToast === 'function') showToast(`Monto: ${SYM[curOf(c)]} ${fmt2.format(c.value)}`);
        } catch (e) { /* si la app cambió, al menos no rompe */ }
    };

    const setup = () => {
        if (!el(SHEET_ID)) return;
        // Ganchos de app.js para abrir/cerrar hojas
        try {
            if (typeof openHooks === 'object') openHooks[SHEET_ID] = () => { open(); };
            if (typeof closeHooks === 'object') closeHooks[SHEET_ID] = close;
        } catch (e) { return; }

        el('scan-cur').addEventListener('click', (e) => {
            const b = e.target.closest('button[data-cur]');
            if (!b) return;
            priceCur = b.dataset.cur;
            el('scan-cur').querySelectorAll('button').forEach((x) => x.classList.toggle('is-selected', x === b));
            // La moneda elegida manda sobre la que se adivinó por el símbolo
            candidates.forEach((c) => { c.cur = null; });
            renderResult();
        });

        el('scan-result').addEventListener('click', (e) => {
            const b = e.target.closest('.scan-chip');
            if (!b) return;
            selected = Number(b.dataset.i) || 0;
            renderResult();
        });

        el('scan-pause').addEventListener('click', async () => {
            if (photoMode) {
                showPhoto(false);
                paused = false;
                resetResult();
                updatePauseBtn();
                if (await startCamera()) { setStatus(ocr ? LIVE_STATUS : 'Preparando el lector… (solo la primera vez)'); scheduleNext(); }
                return;
            }
            if (paused) { resume(); return; }
            paused = true;
            clearTimeout(loopTimer);
            el('scan-video').pause();
            setStatus('En pausa');
            updatePauseBtn();
        });

        el('scan-file').addEventListener('change', (e) => {
            onPhoto(e.target.files && e.target.files[0]);
            e.target.value = '';
        });

        el('scan-use').addEventListener('click', useAmount);

        el('scan-photo').addEventListener('click', async (e) => {
            const img = el('scan-photo');
            if (!photoMode || busy || !img.naturalWidth) return;
            const r = tapToRegion(img, e.clientX, e.clientY);
            if (!r) return;
            const mark = el('scan-tap');
            Object.assign(mark.style, {
                left: `${r.view.left}px`, top: `${r.view.top}px`, width: `${r.view.width}px`, height: `${r.view.height}px`,
            });
            mark.classList.remove('hidden');
            busy = true;
            setStatus('Leyendo…');
            try {
                const found = await readRegion(img, r);
                candidates = found;
                selected = 0;
                setStatus(found.length ? '' : 'No leí un precio ahí. Toca justo sobre el número.');
            } catch (err) {
                setStatus('No se pudo leer la foto.');
            } finally {
                busy = false;
            }
            renderResult();
        });

        // Al salir de la app se apaga la cámara; al volver se enciende de nuevo
        document.addEventListener('visibilitychange', async () => {
            if (!isOpen || photoMode) return;
            if (document.hidden) stopCamera();
            else if (!stream && await startCamera()) scheduleNext();
        });
    };

    // Para pruebas
    window.__bainasScan = { parsePrice, extractPrices, tapToRegion, readRegion };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup);
    else setup();
})();
