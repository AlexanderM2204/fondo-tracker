---
name: verify
description: "Check that the fondo tracker's numbers and page are right: runs the made-up trades with known answers, the real collector end to end, and the page at phone width. Use after any change to collector/ or docs/index.html, and before asking Alex to approve a push to main."
---
Nothing here uses real wallets, passwords or the network: `tests/fake/` is a made-up fund served by a fake internet.

1. **Numbers**: `node --test "tests/*.test.mjs"`. Average cost, partial sales, bridges, missing prices, perps, and the whole
   collector against `EXPECT` in `tests/fake/story.mjs`.
2. **Page**: `node tests/page.mjs <scratch folder>`. Opens the real page at 390 and 320 px with that fund, goes through every
   tab, compares the figures shown, and fails on sideways scroll, cut numbers, NaN or JavaScript errors.
   Look at the screenshots too (`390-resumen.png` first): the script does not see ugly.
3. **Try to break what changed**: add the case to the tests with an answer worked out by hand *before* running it. For a bug,
   first see the new test fail on the old code.
4. **If what is saved in the state changed** (`S.*`, `state.*`): run the old collector and then the new one on the same folder
   (`runCollector` in `tests/fake/run.mjs`). The live tracker always starts from a state written by the previous version.
5. Report what ran, the result line of each and the screenshot. A failure is reported with its output.

Never change an expected number to make a test pass without redoing the sum by hand and saying why it changed.
This does not prove the live figures match the exchanges: for that, compare the page with Hyperliquid and the explorers.
