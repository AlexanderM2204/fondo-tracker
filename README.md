# Fondo tracker

Tracker de solo lectura del portfolio del fondo. Un proceso de GitHub Actions lee cada 10 minutos las direcciones públicas del fondo (Hyperliquid y trade[XYZ], Ethereum, Base, Arbitrum, BSC, Robinhood Chain, HyperEVM, Elysium y Solana), publica los datos cifrados (`data.json`) junto con la página de `docs/`, que los descifra en el navegador con la contraseña.

- Las direcciones y la contraseña están en los *secrets* del repositorio, no en el código.
- Los datos publicados están cifrados (AES-GCM, clave derivada con PBKDF2). Los logs del workflow no muestran direcciones ni saldos.
- Se actualiza cada 10 minutos. Los precios históricos se refrescan una vez por hora.
- La página se publica directo desde el workflow (GitHub Pages con fuente "GitHub Actions"); el estado cifrado vive en la rama `estado`, que se sobrescribe en cada corrida para que el repo no crezca.
- Para forzar una actualización: pestaña Actions → "Actualizar tracker" → Run workflow.

## Archivos
- `collector/collect.mjs`: arma todo (NAV, tokens, perps, historial, aportes, costo promedio, historial del NAV).
- `collector/lib/`: fuentes de datos (`hyperliquid.mjs`, `evm.mjs`, `solana.mjs`), precios (`tokens.mjs`) y metadatos de tokens (`meta.mjs`).
- `collector/tokens-es.json`: nombre, categoría, resumen en español y links de cada token. Tiene prioridad sobre lo automático. Lo escribe una persona o Claude: no se genera solo. Cuando el fondo compra un token nuevo, la página muestra la descripción automática (en inglés, de GeckoTerminal o CoinGecko, si hay) y el log un aviso hasta que se agregue acá.
- `collector/ajustes.json` (opcional): correcciones manuales. Ejemplo:
  ```json
  {
    "inicio": "2026-11-01T00:00:00Z",
    "movimientos": { "<hash de la transacción>": "aporte | retiro | interno | ignorar" },
    "aportes": [{ "fecha": "2026-11-21", "usd": 1000, "nota": "Aporte en efectivo" }]
  }
  ```
- `docs/index.html`: la página (GitHub Pages).
- `tests/`: operaciones inventadas con resultado conocido. `node --test "tests/*.test.mjs"` prueba los números y `node tests/page.mjs` la página a ancho de celular. No usan datos reales ni internet.

## Cómo se calcula
- **NAV**: saldos de todas las redes + valor de las cuentas de perps (incluye staking y vaults). Se ignoran tokens sin precio confiable o con valor menor a USD 1. Si el fondo compró un token que ninguna fuente valúa, cuenta como 0 y la página lo muestra como "Sin precio", con lo que costó.
- **PnL por token**: costo promedio ponderado; una venta realiza contra ese promedio y no lo cambia. Un puente que llega como otro activo es una venta por lo que llegó; si llega el mismo token es un pase, y lo que se quedó el puente va a "Puentes". Un retiro o un depósito en un protocolo realiza al precio del momento. El gas cuenta siempre, también el de aprobaciones y transacciones fallidas.
- **Control de la suma**: tokens + perps + puentes y protocolos + recompensas y entradas sin identificar = NAV − aportes. Lo que no cierre se muestra aparte como "Sin explicar".
- **Aportes netos**: entradas menos salidas desde/hacia direcciones fuera del fondo. Los pases entre las wallets o redes del propio fondo (puentes) se detectan emparejando una salida y una entrada de valor parecido dentro de 48 h y no cuentan.
- **Historial**: Hyperliquid por API; Solana por RPC; redes EVM por Blockscout cuando responde, si no por logs de RPC y, en Base, HyperEVM y Elysium, recorriendo el saldo nativo con RPC de archivo. Base y BSC no tienen una API pública gratuita de historial: ahí se muestran saldos, y los movimientos nativos se infieren.
