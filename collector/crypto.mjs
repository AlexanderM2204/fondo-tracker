// AES-GCM encryption with a PBKDF2 key. The browser uses the same scheme to decrypt.
const enc = new TextEncoder();
const ITER = 250000;

async function keyFrom(password, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptJSON(obj, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFrom(password, salt);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
  const b64 = (u) => Buffer.from(u).toString('base64');
  return { v: 1, iter: ITER, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}

export async function decryptJSON(box, password) {
  const u = (s) => new Uint8Array(Buffer.from(s, 'base64'));
  const key = await keyFrom(password, u(box.salt));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u(box.iv) }, key, u(box.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
