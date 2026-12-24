// Opens the real page (docs/index.html) at phone width with the made-up fund, walks through it like a person would and
// compares what it shows with the answers in fake/story.mjs. Leaves a screenshot of every tab.
//   node tests/page.mjs [folder for the screenshots]      exit code 0 = all good
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCollector } from './fake/run.mjs';
import { EXPECT, NOW, PASSWORD } from './fake/story.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), docs = path.join(root, 'docs');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'fondo-capturas')); fs.mkdirSync(shots, { recursive: true });
const load = () => { const r = createRequire(import.meta.url); try { return r('playwright'); } catch { return r(path.join(execSync('npm root -g').toString().trim(), 'playwright')); } };
let chromium; try { ({ chromium } = load()); } catch { console.error('Falta Playwright (npm i -g playwright && npx playwright install chromium)'); process.exit(2); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fondo-')), run = await runCollector(tmp, { FRESH_START: '1' });
if (!run.data) { console.error(run.log); process.exit(1); }
const TYPE = { '.html': 'text/html', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((q, s) => {
  const p = new URL(q.url, 'http://x').pathname, f = p === '/data.json' ? path.join(tmp, 'data.json') : path.join(docs, path.normalize(p === '/' ? '/index.html' : p));
  if (!f.startsWith(docs) && !f.startsWith(tmp) || !fs.existsSync(f)) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'content-type': TYPE[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(s);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

let bad = 0;
const ok = (c, msg) => { console.log(`${c ? 'ok   ' : 'FALLA'} ${msg}`); if (!c) bad++; };
const browser = await chromium.launch();
try {
  for (const width of [390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'es-AR' });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.route((u) => u.origin !== new URL(url).origin, (r) => r.abort()); // fonts and logos of other sites: not needed
    await page.clock.setFixedTime(NOW + 60e3);
    await page.goto(url);
    const text = async (sel) => (await page.locator(sel).innerText()).replace(/[\s\u00a0]+/g, ' ');
    const has = (t, want, msg) => ok(t.includes(want), `${width}px · ${msg}: ${want}${t.includes(want) ? '' : `  (dice: ${t.slice(0, 260)})`}`);
    const shot = (n) => page.screenshot({ path: path.join(shots, `${width}-${n}.png`), fullPage: true });
    const fits = async (n) => { const w = await page.evaluate(() => document.documentElement.scrollWidth); ok(w <= width, `${width}px · ${n}: entra en el ancho (${w})`); };
    // text cut short ("US$ 13.8…") or running out of its box: tables may scroll sideways, everything else has to fit
    const cut = async (n) => { const l = await page.evaluate(() => [...document.querySelectorAll('.kpi .val,.stat .val,.kv .v,.num,.chip,.seg,.cell .v')].filter((e) => e.offsetParent && !e.closest('.tw,svg') && (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline' || e.getBoundingClientRect().right > innerWidth + 1)).map((e) => e.textContent.trim().slice(0, 40))); ok(!l.length, `${width}px · ${n}: ningún número cortado${l.length ? ' → ' + l.join(' | ') : ''}`); };

    await page.fill('#pw', 'otra-clave'); await page.click('#gateBtn');
    await page.waitForFunction(() => document.getElementById('gateErr').textContent); has(await text('#gateErr'), 'Contraseña incorrecta', 'contraseña equivocada');
    await page.fill('#pw', PASSWORD); await page.click('#gateBtn'); await page.waitForSelector('#app:not([hidden])');

    const kpi = await text('#kpis');
    has(kpi, 'US$ 13.855', 'NAV'); has(kpi, '+41,4%', 'rendimiento (4.055 / 9.800)'); has(kpi, '+4.055', 'PnL'); has(kpi, 'US$ 10.000', 'capital aportado');
    has(kpi, 'tokens +3.766', 'PnL de tokens'); has(kpi, 'perps +294', 'PnL de perps');
    // against the market: 9.800 at 4% a year from 2/12 = +19; the made-up S&P has no price, and the Treasury shows anyway
    has(kpi, 'US$ 4.036 más que los bonos del Tesoro (+19)', 'contra el Tesoro, sin precio del S&P');
    // a fund that loses can beat the S&P, never the Treasury: each comparison says its own (−3.000 against −3.400 and +80)
    const versus = async (fund, sp, tb) => { await page.evaluate(([fund, sp, tb]) => { globalThis.__keep ||= [D.pnl, D.perf]; D = { ...D, pnl: fund, perf: { ...D.perf, bench: { ...D.perf.bench, SP500: { usd: sp, pct: sp / 98 } }, umbral: { ...D.perf.umbral, usd: tb } } }; renderKpis(); }, [fund, sp, tb]); return text('#kpis'); };
    const lost = await versus(-3000, -3400, 80);
    has(lost, 'US$ 400 más que el S&P', 'fondo en pérdida contra el S&P'); has(lost, 'US$ 3.080 menos que los bonos del Tesoro (+80)', 'fondo en pérdida contra el Tesoro');
    await fits('contra el mercado'); await cut('contra el mercado'); await page.locator('#kpis').screenshot({ path: path.join(shots, `${width}-mercado.png`) });
    has(await versus(80.2, 80, 80), 'igual que el S&P', 'mismo resultado');
    await page.evaluate(() => { D = { ...D, pnl: globalThis.__keep[0], perf: globalThis.__keep[1] }; renderKpis(); });
    const pnl = await text('#pnlBars');
    has(pnl, '+4.190', 'PnL de TOKA'); has(pnl, '−400', 'pérdida del token sin precio'); has(pnl, 'Sin precio', 'token sin precio, dicho'); has(pnl, '−5', 'costo de puentes');
    ok(!pnl.includes('Sin explicar'), `${width}px · nada queda sin explicar`);
    has((await page.locator('#warnList').textContent()), 'TOKB en Base no tiene precio', 'aviso de datos');
    for (const m of ['pnl', 'perf', 'nav']) { await page.click(`#metric [data-m=${m}]`); ok((await page.locator('#svg path').count()) > 0, `${width}px · gráfico "${m}" dibujado`); }
    ok(!(await page.locator('#svg').innerHTML()).includes('NaN'), `${width}px · gráfico sin NaN`);
    await page.click('#cal [data-day="2026-12-14"]'); // +1.200 of price, −10 of the bridge, −3 of gas
    has(await text('#drawer'), '+1.187,00', 'detalle del 14/12'); await fits('detalle del día'); await cut('detalle del día'); await shot('dia');
    await page.click('#dClose');

    for (const tab of ['resumen', 'tokens', 'perps', 'historial', 'capital', 'redes', 'glosario']) {
      await page.click(`#tabs [data-tab=${tab}]`); if (tab === 'glosario') await page.waitForSelector('.glterm');
      await fits(tab); await cut(tab); await shot(tab);
      ok(!/NaN|undefined|Infinity|\bnull\b/.test(await page.locator(`[data-view=${tab}]`).innerText()), `${width}px · ${tab}: sin NaN ni undefined`);
      if (tab === 'tokens') {
        const row = await text('#posTable tr[data-tok=TOKA]'); has(row, '25,00', 'costo promedio de TOKA'); has(row, '+1.690', 'realizado'); has(row, '+2.500', 'no realizado');
        await page.locator('#posTable tr[data-tok=TOKB]').click(); has(await text('#drawer'), 'cuenta como 0 en el NAV', 'ficha del token sin precio'); await fits('ficha'); await cut('ficha'); await shot('ficha'); await page.click('#dClose');
      }
      if (tab === 'perps') { const t = await text('[data-view=perps]'); has(t, '64.000', 'salida del cierre parcial'); has(t, '+100', 'resultado abierto'); }
    }
    ok(!errors.length, `${width}px · sin errores de JavaScript${errors.length ? ': ' + errors.join(' | ') : ''}`);
    await page.close();
  }
} finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${bad ? bad + ' FALLAS' : 'Todo bien'} · capturas en ${shots}`);
process.exit(bad ? 1 : 0);
