# Handoff para Claude Code

Contexto: tracker de solo lectura para el fondo de Alex, para que lo vean él y unos 10 inversores (sin cuotapartes: todos ven el fondo completo).

**Leé primero `SPEC.md` (qué tiene que hacer) y abrí `design/mockup-v2.html` (cómo se tiene que ver).** El código actual es la v1: el recolector y el cifrado sirven de base, pero la página `docs/index.html` se reemplaza por la v2 del mockup, y el recolector se amplía con lo que pide SPEC.md (logos, links, resúmenes en español, posiciones cerradas, costo promedio, aportes netos, historial desde el día 0).

## Qué hay
- `collector/collect.mjs`: corre en GitHub Actions cada hora. Lee Hyperliquid (posiciones abiertas, incluidas las de acciones en trade[XYZ]; spot; staking; vaults; fills desde el día 0), las redes EVM (Ethereum, Base, Arbitrum, Robinhood Chain, Elysium y HyperEVM vía Blockscout o RPC; BSC vía RPC) y Solana (RPC público + precios y metadatos de Jupiter). Escribe `docs/data.json` y `state.enc.json`, los dos cifrados.
- `collector/crypto.mjs`: AES-GCM con clave PBKDF2. La página usa el mismo esquema.
- `docs/index.html`: la página (GitHub Pages). Pide la contraseña y descifra en el navegador.
- `collector/index.template.html`: fuente de la página (el CSS se inserta al armar `docs/index.html`).
- `.github/workflows/update.yml`: cron horario + ejecución manual.

## Secrets del repo (Settings → Secrets and variables → Actions)
- `TRACKER_PASSWORD`: la contraseña que elija Alex.
- `WALLETS_JSON`:
  [{"id":"hl","label":"Hyperliquid","address":"0x…","type":"evm"},{"id":"evm","label":"EVM","address":"0x…","type":"evm"},{"id":"sol","label":"Solana","address":"…","type":"solana"}]

## Pasos
0. Implementar la v2 según SPEC.md, probando el recolector localmente con las wallets reales antes de publicar.
1. `gh repo create fondo-tracker --public --source . --push`
2. Cargar los dos secrets con `gh secret set`.
3. Activar Pages: rama `main`, carpeta `/docs`.
4. Correr el workflow a mano (`gh workflow run "Actualizar tracker"`) y revisar el log.
5. Probar el recolector localmente con las direcciones reales (exportando las dos variables de entorno) y descifrar `docs/data.json` para comparar cada saldo con Hyperliquid, Jupiter y los exploradores.

## Puntos a verificar (no se pudieron probar con datos reales)
- Las URLs de Blockscout de Elysium y HyperEVM son suposiciones; si fallan, buscar la correcta o usar RPC.
- Blockscout de Robinhood Chain puede pedir API key.
- Límites de uso del RPC público de Solana y de lite-api.jup.ag en la primera corrida (hasta 1.500 transacciones).
- Clasificación de acciones tokenizadas (xStocks, Ondo, Robinhood) en el bloque "Acciones tokenizadas".
- Los logs del repo son públicos: no imprimir direcciones ni saldos.

## Estado v2 (implementada)
- Recolector modular en `collector/lib/`. Fuentes que funcionan sin claves:
  - Hyperliquid: API pública. Las cuentas "unified" descuentan el `hold` de USDC (es el margen de perps, ya incluido en `accountValue`).
  - Ethereum: Blockscout. Base, Arbitrum y Robinhood Chain: Blockscout está detrás de Cloudflare, así que se usan RPC públicos (saldos por Multicall3 sobre la lista de tokens de CoinGecko; historial por logs de `Transfer`, de a 30.000 bloques en Arbitrum y Robinhood).
  - HyperEVM y Elysium: logs + recorrido del saldo nativo con RPC de archivo (los swaps en Elysium se pagan en HYPE nativo, que no deja logs). Explorador de Elysium: `https://elysium.kinetiq.xyz` (detrás de un checkpoint de Vercel para bots; funciona en el navegador).
  - BSC: sin historial público gratis; solo saldos.
  - Solana: RPC público + Jupiter.
- La primera corrida en Actions puede dejar el historial de Arbitrum y Robinhood "en progreso"; se completa solo en las corridas siguientes (hay un aviso en la página mientras tanto).
- Pases entre wallets/redes del fondo (Relay, puente de Hyperliquid, HL → HyperEVM) se detectan emparejando salida y entrada de valor parecido dentro de 48 h. Correcciones manuales en `collector/ajustes.json` (ver README).
