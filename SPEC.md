# Especificación del tracker (v2)

Objetivo: un portfolio tracker de solo lectura, profesional, limpio y fácil de leer, para que Alex y los inversores del fondo (unos 10) vean todo el fondo. Inspirado en Octav Pro, CoinStats, DeBank y Hyperdash. No hay cuotapartes: todos ven el fondo completo.

**Referencia de diseño:** `design/mockup-v2.html` (datos de ejemplo). La página real tiene que verse y comportarse igual, con datos reales. `docs/index.html` es la v1 y se reemplaza.

## Wallets
| id | Dirección | Dónde buscar |
|---|---|---|
| hl | (en el secret `WALLETS_JSON`) | Hyperliquid (perps, spot, staking, vaults), HyperEVM, Elysium **y además** Ethereum, Base, Arbitrum, BSC, Robinhood Chain (tiene gas y fondos sueltos) |
| evm | (en el secret `WALLETS_JSON`) | Todas las redes EVM de arriba, más su cuenta de Hyperliquid si tuviera |
| sol | (en el secret `WALLETS_JSON`) | Solana |

Las transferencias entre estas tres wallets son internas: no cuentan como aporte ni retiro.

## Pestañas

### 1. Resumen
- KPIs: **NAV** (valor total en USD) con cambio 24h; **PnL total** (NAV − aportes netos) y %; **variación 7 días**; **PnL perps** (realizado + abierto); **aportes netos** (entradas − salidas externas).
- Gráfico con selector **NAV / PnL acumulado** y períodos **7D, 1M, 3M, Todo**, con tooltip al pasar el dedo o el mouse.
- Distribución: dona por bloque (acciones tokenizadas, cripto on-chain, cuenta de perps, reserva en stables) y barras por red con el color de cada red.
- Principales tenencias (top 6, tocables) y calendario de PnL diario (navegable por mes).

### 2. Tokens
- Una fila por token, **agregando todas las redes** (con badges de cada red).
- Columnas: logo, símbolo, nombre, categoría, redes, precio, 24h, cantidad, valor, % del NAV, costo promedio, PnL ($ y %).
- Filtro por bloque. Tocar una fila abre la **ficha del token**.

### 3. Ficha del token (panel lateral)
- Logo grande, nombre, símbolo, categoría.
- Precio y 24h, valor en el fondo, costo promedio, PnL.
- **Resumen en español** de qué es el token (2–3 oraciones).
- Botones: **sitio web, X, gráfico, explorador**.
- Tenencia por red y movimientos de ese token.

### 4. Perps
- Stats: PnL realizado, PnL abierto, trades ganadores (cantidad y %), funding + fees.
- **Posiciones abiertas:** mercado (con logo), venue (Hyperliquid o trade[XYZ] y otros HIP-3), lado y leverage, tamaño, exposición, margen, entrada, precio actual, PnL ($ y % sobre margen), precio de liquidación con barra de distancia (verde > 40%, amarillo 20–40%, rojo < 20%), funding acumulado, fecha de apertura.
- **Posiciones cerradas:** mercado, lado y leverage, tamaño, **entrada promedio, salida promedio**, movimiento %, PnL bruto, fees + funding, **PnL neto**, apertura → cierre.

### 5. Historial
- Todas las transacciones de las 3 wallets, de todas las redes, **desde el día 0**.
- Tipos: perps (abrir/cerrar long/short), swaps (token que sale → token que entra), entradas, salidas, aportes.
- Cada fila: fecha, red (badge), tipo, detalle con logos, PnL si aplica, fee, link al explorador.
- Filtros por tipo y buscador por token. Paginado ("ver más").

### 6. Redes y wallets
- Tabla por red: valor, % del NAV, tokens.
- Tarjeta por wallet: dirección (con link al explorador), valor, redes.

## Fuentes de datos (todas públicas)
- **Hyperliquid** (`https://api.hyperliquid.xyz/info`): `clearinghouseState` (con `dex` para cada dex de `perpDexs`, incluido trade[XYZ]), `spotClearinghouseState`, `delegatorSummary`, `userVaultEquities`, `userFillsByTime` (desde 0, paginado), `userFunding`, `portfolio`, `allMids`, `spotMetaAndAssetCtxs`.
- **EVM**: Blockscout v2 (`/api/v2/addresses/{a}`, `/token-balances`, `/token-transfers`, `/transactions`) para Ethereum, Base, Arbitrum, Robinhood Chain, Elysium y HyperEVM si existe. BSC por RPC (o Etherscan v2 con key gratis si Alex la crea).
- **Solana**: RPC (`getBalance`, `getTokenAccountsByOwner` con Token y Token-2022, `getSignaturesForAddress`, `getTransaction`). Precios y metadatos: Jupiter (`lite-api.jup.ag/price/v3`, `/tokens/v2/search`, que trae `icon`).
- **Logos, sitio web, X y descripción**: Jupiter (`icon`), Blockscout (`icon_url`), CoinGecko (`/coins/{plataforma}/contract/{address}` y `/coins/{id}`: `image`, `links.homepage`, `links.twitter_screen_name`, `description.en`), DexScreener (`info.imageUrl`, `info.websites`, `info.socials`). Logos de Hyperliquid: `https://app.hyperliquid.xyz/coins/{COIN}.svg`. Cachear todo en el estado.
- **Resumen en español**: archivo `collector/tokens-es.json` con `{ "SIMBOLO o address": { "desc": "...", "web": "...", "x": "..." } }`. Tiene prioridad sobre lo automático. Escribirlo para cada token que tenga el fondo, en lenguaje simple (ver el tono del mockup), y completar los nuevos cuando aparezcan (si falta, mostrar la descripción automática recortada y marcarlo en los avisos).

## Cálculos
- **NAV** = Σ valor spot de todas las redes + accountValue de cada cuenta de perps + staking + vaults. Ignorar tokens sin precio confiable (spam): exigir precio de Blockscout/Jupiter/CoinGecko o liquidez ≥ USD 5.000 en DexScreener, y valor ≥ USD 1.
- **Aportes netos**: entradas menos salidas desde/hacia direcciones que no son las 3 del fondo, valuadas al precio del momento (stablecoins a 1). Las transferencias entre las 3 wallets no cuentan.
- **PnL total** = NAV − aportes netos. **PnL acumulado** del gráfico = NAV(t) − aportes netos acumulados(t).
- **Costo promedio spot**: promedio ponderado de compras (swaps donde el token entra), valuadas por el lado de stablecoin o con el precio histórico del token que sale (CoinGecko `market_chart/range` o DexScreener). Las ventas reducen cantidad sin cambiar el costo promedio. PnL = (precio − costo) × cantidad.
- **Posiciones cerradas de perps**: reconstruir desde los fills. Una posición va desde que el tamaño sale de 0 hasta que vuelve a 0 (o cambia de signo). Entrada = promedio ponderado de fills que abren; salida = promedio de fills que cierran; PnL bruto = Σ `closedPnl`; fees = Σ `fee`; funding = Σ `userFunding` entre apertura y cierre.
- **Historial del NAV desde el día 0**: reconstruir saldos diarios desde las transacciones y valuarlos con precios históricos diarios. Para Hyperliquid usar `portfolio` (`accountValueHistory`). Guardar después un punto por hora.
- **PnL diario** = NAV fin del día − NAV fin del día anterior − aportes netos del día.

## Acceso y privacidad
- Una contraseña compartida para todos (la elige Alex). Datos cifrados (AES-GCM + PBKDF2) como en la v1.
- Direcciones y contraseña en GitHub Secrets. Los logs del repo son públicos: no imprimir direcciones ni saldos.
- Etapa 2 opcional: acceso individual por mail.

## Criterios de aceptación
1. El NAV coincide (±1%) con la suma de lo que muestran Hyperliquid, Jupiter/Phantom y los exploradores para las 3 wallets.
2. Las posiciones abiertas coinciden con la app de Hyperliquid (incluidas las de trade[XYZ]).
3. El historial de perps coincide con el "Trade History" de Hyperliquid.
4. Todos los tokens del fondo tienen logo, resumen en español y links que abren bien.
5. Se ve bien en celular (390 px de ancho) sin scroll horizontal de la página.
