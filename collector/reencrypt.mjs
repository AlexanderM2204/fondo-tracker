// Re-encrypts state.enc.json and docs/data.json with a new password.
// Usage: OLD_PASSWORD=... node collector/reencrypt.mjs [state file] [data file]
// The new password is asked in the terminal without echo (or read from NEW_PASSWORD).
import fs from 'node:fs';
import readline from 'node:readline';
import { encryptJSON, decryptJSON } from './crypto.mjs';

const pos = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--secret');
const files = [pos[0] || 'state.enc.json', pos[1] || 'docs/data.json'];
const OLD = process.env.OLD_PASSWORD;
if (!OLD) { console.error('Falta OLD_PASSWORD'); process.exit(1); }

function ask(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.startsWith(q)) rl.output.write(q); };
    rl.question(q, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}
let NEW = process.env.NEW_PASSWORD;
if (!NEW) {
  NEW = await ask('Nueva contraseña: ');
  const again = await ask('Repetila: ');
  if (NEW !== again) { console.error('No coinciden'); process.exit(1); }
}
if (!NEW || NEW.length < 8) { console.error('Usá al menos 8 caracteres'); process.exit(1); }
for (const f of files) {
  const plain = await decryptJSON(JSON.parse(fs.readFileSync(f, 'utf8')), OLD);
  fs.writeFileSync(f, JSON.stringify(await encryptJSON(plain, NEW)));
  console.log('Recifrado:', f);
}
// --secret owner/repo: also saves the same password as the TRACKER_PASSWORD secret (via gh, from stdin).
const si = process.argv.indexOf('--secret');
if (si > 0) {
  const { spawnSync } = await import('node:child_process');
  const gh = process.env.GH_BIN || 'gh';
  const r = spawnSync(gh, ['secret', 'set', 'TRACKER_PASSWORD', '--repo', process.argv[si + 1]], { input: NEW, stdio: ['pipe', 'inherit', 'inherit'] });
  if (r.status !== 0) { console.error('No se pudo guardar el secret TRACKER_PASSWORD'); process.exit(1); }
  console.log('Secret TRACKER_PASSWORD guardado en', process.argv[si + 1]);
}
