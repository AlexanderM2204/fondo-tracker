# Fondo tracker

Read-only tracker of Alex's fund, seen by Alex and about 10 investors. Talk to Alex in the language they write in; the page is in Rioplatense Spanish.
`README.md` has the files and how each number is calculated, `HANDOFF.md` notes on each data source, `SPEC.md` the original spec.

## Rules
- **Never push to `main` without Alex's explicit yes.** The workflow runs from `main` every 10 minutes: a push is live for the investors within minutes.
- The repo and its Actions logs are public. Never log, commit or put in a finding an address, a balance or an amount. Those go only in the encrypted data (`warnings.push`, not `warn`).
- The password, wallets and capital are in GitHub Secrets (`TRACKER_PASSWORD`, `WALLETS_JSON`, `CAPITAL_JSON`). Don't ask for them in chat.
- Don't run the workflow from another branch: it would publish that branch's page and overwrite the live state.

## How it works
- `.github/workflows/update.yml` runs `collector/collect.mjs`, which reads the public sources, writes `docs/data.json` and `state.enc.json` (both encrypted) and publishes `docs/`. The state lives in the `estado` branch, one commit that is overwritten.
- No npm packages: plain Node 22 and one HTML file. `docs/index.html` is edited by hand; there is no build.
- A `grave` finding holds the run (the page keeps the last good data); an `aviso` publishes. Both can email Alex: see `collector/lib/checks.mjs`.

## Before saying a change is done
Run the `verify` skill (`.claude/skills/verify`).

## Traps
- Tokens + perps + bridges and protocols + rewards and unknown entries = NAV − contributions. What does not add up is `pnlSplit.sinExplicar`: look for the cause, don't hide it in another line.
- A token no source prices counts as 0 in the NAV and is shown as "Sin precio". Never value it at what the fund paid.
- A bridge into the same token is a move; into another token it is a sale. Wrapping (ETH ↔ WETH) is neither.
- Every transaction the fund signs costs gas, even failed ones and approvals. Gas that is not read turns up as a withdrawal.
- The collector always starts from a state written by the previous version: changes to what is stored need a one-time repair.
- Day limits are Buenos Aires midnight (UTC−3).
