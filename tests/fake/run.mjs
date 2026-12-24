// Runs the real collector against the fake internet and returns { code, log, data } (data already decrypted).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptJSON } from '../../collector/crypto.mjs';
import { PASSWORD, WALLETS, CAPITAL } from './story.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '../..');
export async function runCollector(dir, env = {}) {
  const out = path.join(dir, 'data.json');
  const child = spawn(process.execPath, ['--import', path.join(here, 'net.mjs'), path.join(root, 'collector/collect.mjs')], {
    cwd: root,
    // only what the collector needs: no real secret or GitHub variable of this machine gets in
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TRACKER_PASSWORD: PASSWORD, WALLETS_JSON: JSON.stringify(WALLETS), CAPITAL_JSON: JSON.stringify(CAPITAL), HISTORY_START: '2026-12-01T00:00:00Z', OUT_DIR: dir, STATE_FILE: path.join(dir, 'state.enc.json'), ALERTS_FILE: path.join(dir, 'alertas.json'), ...env },
  });
  let log = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (x) => { log += x; });
  const code = await new Promise((r) => child.on('close', r));
  return { code, log, data: fs.existsSync(out) ? await decryptJSON(JSON.parse(fs.readFileSync(out, 'utf8')), PASSWORD) : null };
}
