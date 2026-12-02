// Re-encrypts state.enc.json and docs/data.json with a new password.
// Usage: OLD_PASSWORD=... node collector/reencrypt.mjs [state file] [data file]
// The new password is asked in the terminal without echo (or read from NEW_PASSWORD).
import fs from 'node:fs';
import readline from 'node:readline';
import { encryptJSON, decryptJSON } from './crypto.mjs';

const files = [process.argv[2] || 'state.enc.json', process.argv[3] || 'docs/data.json'];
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
