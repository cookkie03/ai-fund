# Frontend Design Rules

## Design authority
- Impeccable is the primary design authority.
- Figma is the source of approved design references.
- 21st.dev is the component discovery library.
- shadcn/ui is the foundational component system.
- Taste is used for visual exploration, not as a
  mandatory style for operational screens.

## Product design
- Design a professional trading terminal.
- Prioritize information density and readability.
- Use tabular numerals for financial values.
- Use consistent colors for PnL and order status.
- Minimize unnecessary animations.
- Support responsive layouts and keyboard navigation.
- Avoid generic SaaS dashboard aesthetics.

## Trading-specific UX
- Always show the active broker account; accounts are selectable.
- Never expose a paper/live mode: an account is paper or live only by its
  credentials (see PRODUCT.md).
- Display connection and market-data freshness.
- Handle loading, empty, error and stale-data states.
- Make order execution and risk controls explicit.
- Never use mock data in production interfaces.

## Quality assurance
- Run Impeccable critique and audit.
- Verify layouts with Playwright.
- Capture screenshots at desktop and mobile sizes.
- Fix visual inconsistencies before completing tasks.
## Pagine del cockpit (decise il 2026-11-20)
Sei pagine, un solo design system. Dettaglio in `PRODUCT.md`. L'idea del **collega jolly** pervade tutta la UI: l'utente lavora sullo stesso materiale degli agenti, con le stesse letture e scritture via Runtime.
1. **Assistente** (home): chat con il Bridge agent, pari dell'utente. Si progetta ora la UI/UX; l'agente si implementa dopo nel Runtime.
2. **Ufficio**: agenti, loro chat (lettura e scrittura) e stream dei tool chiamati.
3. **Terminale**: pagina moderna e densa su TradingView lightweight-charts, ambiente principale del Technical Analyst: prezzo, volumi, indicatori e disegni condivisi agenti/utente; ordini aperti e pendenti; agenti attivi sullo strumento; watchlist condivisa e modificabile. Niente order book.
4. **Notizie**: l'ambiente news degli agenti, con gli stessi tool: leggere, filtrare, selezionare e inviare notizie agli agenti.
5. **Portafoglio**: statistiche, esposizione, allocazione, posizioni, trade; metriche e vincoli di rischio che il portafoglio deve rispettare.
6. **Configurazioni**: agenti, modelli, prompt, schedule, budget, provider, account, DB, salute del Runtime.

Direzione visiva: lo standard di ogni genere eseguito al livello dei migliori prodotti, componenti moderni e belli da applicazione professionale, senza metafore. L'input dell'utente è un parere che gli agenti pesano; il Risk Gate resta sovrano.

## Workflow Impeccable
1. `shape`: un brief per pagina (job, dati reali dal Runtime, stati, interazioni), in `.impeccable/` come surface brief.
2. Riferimenti di qualità (non da copiare): Terminale come TradingView e IBKR TWS; Assistente e Ufficio come app di Claude, Linear e Slack; Portafoglio professionale nelle informazioni e moderno nell'uso (Revolut, Trade Republic, ma più densi). Niente giro di direzioni con metafore.
   Ordine: shell comune + Terminale per primi.
3. Sistema condiviso: shell, token e componenti shadcn una volta sola, poi le pagine.
4. Build in codice pagina per pagina (le superfici operative sono code-led), con i gap di backend chiusi prima della pagina che li usa.
5. Per ogni pagina: `critique`, `audit`, screenshot Playwright desktop e mobile, finish review.
6. A fine build: `DESIGN.md` dal codice costruito (documenter).

## Prima build e rifinitura (2026-11-21)
- Claude Opus 5.5 e GPT 6.1 Terra hanno eseguito lo stesso handoff di shell e Terminale. Luca ha scelto la build di Opus (branch `claude/cockpit-frontend-opus-54052e`, da unire solo con il suo ok).
- La build è professionale ma non ancora bella. Segue una rifinitura "Apple-like", senza liquid glass:
  - livelli al posto di grigio piatto e linee di 1 px: la barra laterale arretra, il contenuto avanza, più spazio;
  - gerarchia tipografica: prezzo grande e protagonista, etichette che arretrano;
  - grafico quieto: linee sottili, griglia appena visibile, niente etichette sovrapposte, colore solo dove serve;
  - movimento morbido su transizioni, hover e pannelli;
  - pulsanti, tabelle e badge degli agenti curati, mai di default.
- Riferimenti di rifinitura: Robinhood Legend (il più vicino), app Borsa di macOS, Linear (redesign recente), Raycast, Things 3, Finder e pannelli di Xcode.
- Il grafico resta TradingView lightweight-charts con lightweight-charts-drawing: cambia solo lo stile.
- Stato unico del grafico (approvato): ticker, timeframe, indicatori, disegni con autore e stato, note vivono nel Runtime. UI e agenti leggono e scrivono lo stesso stato con comandi ed eventi; la libreria è solo una vista.
- Flusso: varianti di direzione servite a Luca sul Mac, poi applicazione a shell e Terminale, critique, audit e aggiornamento di `DESIGN.md`.

### Stile scelto: Legend (2026-11-21)

Tra tre varianti — A Calma ispirata a Linear, B Legend ispirata a Robinhood Legend e C Borsa ispirata a macOS — Luca ha scelto B Legend. Ha approvato il risultato applicato: «così va bene». Il commit è `3167eac` sul branch `claude/cockpit-frontend-opus-54052e`, non ancora unito.

Il fondo è quasi nero. I moduli sono tessere grafite separate da 10 px. Il prezzo è grande, a 30 px. I controlli sono segmentati, gli avatar degli autori sono pieni e il grafico è senza griglia.

Il layout funziona come VS Code. La watchlist si nasconde con Ctrl/⌘ B, il pannello attività con Ctrl/⌘ Alt B e gli ordini con Ctrl/⌘ J. I pannelli si ridimensionano trascinando lo spazio tra le tessere. Il layout resta salvato nel browser.

I raggi sono concentrici: 12 px per la tessera, 8 px per il controllo, 6 px per l'elemento e 4 px per il tag. I cerchi sono riservati agli avatar e ai pallini di stato. Il sistema completo è descritto in `DESIGN.md` sul branch della build.

## Demo statica pubblica (2026-12-06)

La demo GitHub Pages riusa la stessa UI e lo stesso `RuntimeClient` tipizzato, ma sostituisce il trasporto HTTP con `DemoRuntimeClient` (`frontend/src/lib/runtime/demo-client.ts`). Il dataset sintetico vive in `frontend/src/lib/runtime/demo-data.ts`: risponde a tutte le letture `/v1/read/*`, ai comandi `/v1/commands/*` e a `/v1/health` senza rete. Il client demo è selezionato solo con `VITE_DEMO=1`, impostato da `npm run build:demo` (`vite build --mode demo`).

- **Isolamento**: in demo nessun `fetch`, `EventSource`, credenziale o endpoint interno viene usato; i comandi modificano solo lo stato in memoria e le query vengono invalidate localmente al posto dell'SSE.
- **Routing**: la build demo usa `HashRouter` e base `/ai-fund/`, così refresh e link diretti funzionano su Pages senza fallback server. La build normale resta su `BrowserRouter` e base `/`.
- **Etichette**: badge demo fisso, account «DEMO · paper account» e pulsante di reset che svuota cache e storage e ricarica lo stato iniziale.
- **Deploy**: `.github/workflows/pages.yml` pubblica solo da `main`; la CI esegue anche `npm run build:demo` su ogni pull request.

La demo non è un ambiente di produzione e non dimostra il funzionamento del Runtime o del broker.

## Accesso (2026-12-06)

Fuori dalla demo, `App` passa da `AuthProvider` (`src/app/auth/`): `/v1/auth/status` decide tra la schermata di creazione password, quella di accesso e il cockpit. Un 401 dall'API riporta all'accesso; "Log out" sta nel menu dell'account. La build demo non mostra login.

