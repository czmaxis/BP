# Benchmarková sada pro analýzu běhových prostředí (Node.js, Deno, Bun)

Praktická část bakalářské práce: _„Sestavení benchmarkové sady pro analýzu běhových prostředí JavaScriptových aplikací (Node.js, Deno, Bun)“_.

Tento modul implementuje kompletní **Kategorii 5: Doba spuštění (Startup time – `05-startup`)** pro všechna tři srovnávaná běhová prostředí: **Node.js**, **Deno** a **Bun**.

---

## Přehled modulů Kategorie 5 (05-startup)

1. **Varianta A: Minimální studený start (`minimal` – čisté ESM `.mjs`)**
   - Skripty [`node-minimal.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/node-minimal.mjs), [`deno-minimal.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/deno-minimal.mjs) a [`bun-minimal.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/bun-minimal.mjs) pouze vypíší `"ready"` na standardní výstup a okamžitě se ukončí s kódem `0`.
   - Měří čistou inicializační režii virtuálního stroje (V8 vs. JavaScriptCore) a runtime nad identickým formátem čistého ESM JavaScriptu bez aplikační logiky.
2. **Varianta B: Reálný modulární start s čistým ESM JavaScriptem (`realistic` – `.mjs`)**
   - Skripty [`node-realistic.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/node-realistic.mjs), [`deno-realistic.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/deno-realistic.mjs) a [`bun-realistic.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/bun-realistic.mjs) importují řetězec sdílených čistých ESM modulů ([`core/startup-validator.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/core/startup-validator.mjs) -> [`core/startup-schema.mjs`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/core/startup-schema.mjs)), zparsují a zvalidují konfigurační manifest Serverless/Edge brány pomocí regulárních výrazů a vypíší kontrolní součet na `stdout`.
3. **Varianta C: Reálný modulární start s nativním TypeScriptem (`realistic-ts` – `.ts`)**
   - Skripty [`node-realistic.ts`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/node-realistic.ts) (`--experimental-strip-types`), [`deno-realistic.ts`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/deno-realistic.ts) a [`bun-realistic.ts`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/scenarios/05-startup/bun-realistic.ts) importují ekvivalentní TypeScript moduly ([`core/startup-validator.ts`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/core/startup-validator.ts) -> [`core/startup-schema.ts`](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/core/startup-schema.ts)) a izolují tak čistý dopad TypeScript parseru/stripperu oproti Variantě B.

---

## Metodika měření (Warm disk cache, Cold runtime, N = 100)

- **Externí měření:** Doba spuštění se měří z nadřazeného orchestrátoru pomocí `process.hrtime.bigint()` od vyvolání podprocesu (`spawnSync` se `shell: false`) až po jeho úplné ukončení (`exitCode === 0`) a kontrolu `stdout`.
- **Zahřívací fáze:** 3 spuštění nanečisto pro načtení binárek do diskové cache OS (výsledky se zahazují).
- **Měřené iterace:** $N = 100$ samostatných studených startů pro každou variantu a runtime s 12ms pauzou (cooldown) mezi starty.

---

## Rychlé spuštění

```bash
# Plný běh všech 3 prostředí (3 warmup + 100 měřených startů pro každou variantu)
npm start

# Rychlý ověřovací běh všech 3 prostředí (2 warmup + 15 startů)
npm run bench:all:quick

# Samostatné spuštění pro Node.js / Deno / Bun
npm run bench:node
npm run bench:deno
npm run bench:bun

# Vykreslení srovnávací tabulky
npm run compare
```

Detailní přehled všech příkazů naleznete v souboru [COMMANDS.md](file:///f:/unicorn/zdrojaky/BP/5.%20Startup/COMMANDS.md).
