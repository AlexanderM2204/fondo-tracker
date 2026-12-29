// Solana answering "not there yet" or not answering: the transaction is read later, never lost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ME, finish, slowSolana, solanaWallet, state } from './fake/solana.mjs';

test('transacción que el servidor todavía no tiene, o que no contesta: queda para después, no se pierde', async () => {
  const S = state();
  slowSolana(100, { lag: 1 }); await finish(solanaWallet({ id: 'sol', address: ME }, S, {}));
  const r = await finish(solanaWallet({ id: 'sol', address: ME }, S, {}));
  assert.equal(r.events.filter((e) => e.type === 'swap').length, 2, 'compras leídas'); assert.equal(r.unread, false);
  const D = state(); // the server is down for transactions during several runs, then comes back
  for (let i = 0; i < 2; i++) { slowSolana(100, { txDown: true }); assert.equal((await finish(solanaWallet({ id: 'sol', address: ME }, D, {}))).unread, true); }
  slowSolana(100); assert.equal((await finish(solanaWallet({ id: 'sol', address: ME }, D, {}))).events.filter((e) => e.type === 'swap').length, 2);
  // one that never appears is given up in the end, and said
  const N = state(); for (let i = 0; i < 5; i++) { slowSolana(100, { lag: 1e9 }); await finish(solanaWallet({ id: 'sol', address: ME }, N, {})); }
  assert.equal(N.pending.length, 0); assert.equal(N.sigs.sig1.unreadable, true);
});
