// Automatic checks run on every update. Each finding has a level:
//   'grave' -> this run is not published (the page and the state stay as in the last good run) and Alex is emailed
//   'aviso' -> the run is published; Alex is emailed only if it persists (see below)
// The alert history lives in alertas.json (in the "estado" branch). It holds only check ids and times, never
// amounts or addresses, because the repository is public. Messages printed to the log follow the same rule.
//
// Email policy (every email is a failed workflow run, so they must be rare and mean something):
//  - grave: emailed when it appears (after `notifyAfter` runs if set), then at most every 6 hours while it lasts;
//  - aviso: emailed only after it has been active for 3 runs in a row (30 minutes), then at most once a day;
//  - what a network left half read explains by itself (see waitForReading): emailed after 6 runs (an hour);
//  - a check that comes and goes does not count as new each time: when it was emailed in the last day, it is not
//    emailed again just because it disappeared for a run and came back.
import fs from 'node:fs';
import { log } from './http.mjs';

const REMIND_MS = { grave: 6 * 3600e3, aviso: 24 * 3600e3 };
const AFTER = { grave: 1, aviso: 3 };
const MEMORY_MS = 48 * 3600e3; // how long a resolved check's last email is remembered

export function loadAlerts(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { checks: {} }; }
}

// Records this run's findings, decides whether Alex must be emailed, and writes the file.
// Returns { notify, grave }.
export function settleAlerts(file, prev, findings, now = Date.now()) {
  const checks = {};
  const recent = Object.fromEntries(Object.entries(prev.recent || {}).filter(([, t]) => now - t < MEMORY_MS));
  let notify = false;
  for (const f of findings) {
    const p = prev.checks?.[f.id];
    const last = Math.max(p?.lastNotified || 0, recent[f.id] || 0);
    const c = { level: f.level, since: p?.since || now, count: (p?.count || 0) + 1, lastNotified: last, msg: f.msg };
    const due = now - last >= REMIND_MS[f.level];
    const escalated = p && p.level !== 'grave' && f.level === 'grave';
    if (c.count >= (f.notifyAfter || AFTER[f.level]) && (due || escalated)) { notify = true; c.lastNotified = now; }
    checks[f.id] = c;
  }
  for (const [id, p] of Object.entries(prev.checks || {})) {
    if (checks[id]) continue;
    log(`Control resuelto: ${id}`);
    if (p.lastNotified) recent[id] = Math.max(recent[id] || 0, p.lastNotified);
  }
  for (const id of Object.keys(checks)) delete recent[id];
  fs.writeFileSync(file, JSON.stringify({ lastRun: now, checks, recent }, null, 1));
  const grave = findings.some((f) => f.level === 'grave');
  for (const f of findings) log(`CONTROL ${f.level.toUpperCase()} [${f.id}] ${f.msg}`);
  if (!findings.length) log('Controles: todo en orden');
  return { notify, grave };
}

// A network with moves still to be read (its public server is slow or down) looks as if balances changed on their own. A
// grave finding still holds the page, but it fixes itself when the server answers: it is emailed only if it lasts an hour.
const WAIT = 6, FROM_READING = /^(ajuste-dia|salto-resultado|resultado-sin-clasificar)$|^(?:salida-no-rastreada|entrada-no-rastreada|token-sin-compra|retiro|protocolo):(.+)$/;
export const waitForReading = (findings, unread) => findings.map((f) => { const m = FROM_READING.exec(f.id); return unread.size && m && (m[1] || unread.has(m[2])) ? { ...f, notifyAfter: Math.max(WAIT, f.notifyAfter || 0) } : f; });

// count of consecutive runs a check has been active (0 if it was not active in the previous run)
export const activeRuns = (prev, id) => prev.checks?.[id]?.count || 0;
