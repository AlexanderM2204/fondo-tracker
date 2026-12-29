# Notas de fuentes de datos

Lo que sigue vigente del traspaso inicial. Cómo trabajar en el repo está en `CLAUDE.md`; los archivos y los cálculos, en `README.md`.

- **Hyperliquid**: API pública. Las cuentas "unified" descuentan el `hold` de USDC (es el margen de perps, ya incluido en `accountValue`). El funding de más de unos 8 días viene agrupado: una fila por día y mercado, con fecha 00:00 UTC de ese día, la suma del día y `nSamples` pagos; los más nuevos vienen de a uno.
- **Ethereum, Base, Arbitrum, Robinhood Chain**: Blockscout cuando responde (a veces lo frena Cloudflare). Si no, RPC públicos: saldos por Multicall3 sobre la lista de tokens de CoinGecko, e historial por logs de `Transfer` (Arbitrum y Robinhood, de a 30.000 bloques) o recorriendo los saldos con un nodo de archivo (Ethereum y Base).
- **HyperEVM y Elysium**: logs + recorrido del saldo nativo con RPC de archivo (los swaps en Elysium se pagan en HYPE nativo, que no deja logs). Explorador de Elysium: `https://elysium.kinetiq.xyz` (detrás de un checkpoint para bots; funciona en el navegador).
- **BSC**: sin historial público gratis; saldos, y lo que se ve recorriéndolos con un nodo de archivo.
- **Solana**: RPC público + Jupiter. A veces el RPC tarda más de 10 s por pedido (29/12): se lee primero la wallet y después sus cuentas de a 4. Una transacción recién hecha puede volver vacía (`null`): no es que no exista, se vuelve a pedir. **Tron**: TronGrid.
- **Órdenes limit y DCA de Jupiter** (Solana): los tokens pasan a una bóveda, una sola por wallet, y al cancelar vuelven firmados por la wallet y la bóveda. El tracker la reconoce con esa primera vuelta y desde ahí la lee como una cuenta más: poner o sacar una orden no es un movimiento y la ejecución es una venta. Hasta la primera cancelación, una orden se ve como retiro. Las órdenes del sistema viejo (V1, programa `j1o2q…`) se ven como depósito en un protocolo. Docs: https://developers.jup.ag/docs/trigger
- Los movimientos entre wallets y redes del fondo (Relay, puente de Hyperliquid, HL → HyperEVM) se detectan emparejando salida y entrada de valor parecido dentro de 48 h (`collector/lib/pairs.mjs`). Correcciones manuales en `collector/ajustes.json` (ver README).
- Formato de `WALLETS_JSON`: `[{"id":"hl","label":"Hyperliquid","address":"…","type":"evm"}]`, con `type` igual a `evm`, `solana` o `tron`.
