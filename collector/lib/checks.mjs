// Automatic checks run on every update. Each finding has a level:
//   'grave' -> this run is not published (the page and the state stay as in the last good run) and Alex is emailed
//   'aviso' -> the run is published, but Alex is emailed so someone looks at it
// The alert history lives in alertas.json (in the "estado" branch). It holds only check ids and times, never
// amounts or addresses, because the repository is public. Messages printed to the log follow the same rule.
import fs from 'node:fs';
import { log } from './http.mjs';

const REMIND_MS = 6 * 3600e3; // a problem that persists is reported again every 6 hours

export function loadAlerts(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { checks: {} }; }
}

// Records this run's findings, decides whether Alex must be emailed, and writes the file.
// Returns { notify, grave }.
export function settleAlerts(file, prev, findings, now = Date.now()) {
  const checks = {};
  let notify = false;
  for (const f of findings) {
    const p = prev.checks?.[f.id];
    const c = { level: f.level, since: p?.since || now, count: (p?.count || 0) + 1, lastNotified: p?.lastNotified || 0, msg: f.msg };
    const due = now - c.lastNotified >= REMIND_MS; // also true when it was never reported (lastNotified 0)
    const escalated = p && p.level !== 'grave' && f.level === 'grave';
    if (c.count >= (f.notifyAfter || 1) && (due || escalated)) { notify = true; c.lastNotified = now; }
    checks[f.id] = c;
  }
  const resolved = Object.keys(prev.checks || {}).filter((id) => !checks[id]);
  for (const id of resolved) log(`Control resuelto: ${id}`);
  fs.writeFileSync(file, JSON.stringify({ lastRun: now, checks }, null, 1));
  const grave = findings.some((f) => f.level === 'grave');
  for (const f of findings) log(`CONTROL ${f.level.toUpperCase()} [${f.id}] ${f.msg}`);
  if (!findings.length) log('Controles: todo en orden');
  return { notify, grave };
}

// count of consecutive runs a check has been active (0 if it was not active in the previous run)
export const activeRuns = (prev, id) => prev.checks?.[id]?.count || 0;
