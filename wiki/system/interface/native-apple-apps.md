---
title: App native macOS e iOS
type: build
tags:
  - frontend
  - architecture
created: 2026-12-22T00:00:00.000Z
updated: 2026-12-22T00:00:00.000Z
status: draft
priority: low
area: software
related:
  - '[[system/interface/frontend-module]]'
  - '[[system/interface/observability-dashboard]]'
confidence: medium
---

# App native macOS e iOS

> Studio della issue #77. **Idea per il futuro: oggi non si costruisce nulla.** I prototipi richiedono Xcode su un Mac e passano a una issue separata.

## Deciso da Luca (2026-12-22)

- Oggi al cockpit web non manca niente per telefono e Mac.
- Prima viene il **cockpit web installato come app** (PWA).
- Se si faranno app native, macOS e iOS partono insieme.
- I prototipi partono solo quando nome, icona e API sono stabili.

## Fattibilità

È fattibile: il Runtime espone già comandi, letture ed eventi via HTTP, e la logica finanziaria è tutta lì.

| Tema | Scelta proposta |
|---|---|
| iOS | SwiftUI |
| macOS | SwiftUI, con AppKit solo dove SwiftUI non basta (per esempio tabelle molto dense o finestre particolari) |
| Codice condiviso | client HTTP, eventi, modelli e formati in un unico pacchetto Swift; schermate diverse per piattaforma |
| Grafici | da provare nel prototipo: è l'incognita maggiore, perché il cockpit usa una libreria web |
| Liquid Glass | i componenti standard lo adottano da soli; Apple consiglia di [usarlo con misura](https://developer.apple.com/documentation/technologyoverviews/adopting-liquid-glass) sui controlli propri. Quindi navigazione e comandi, mai tabelle, prezzi e grafici |
| Sistemi precedenti | materiali standard al posto di Liquid Glass; versione minima da fissare all'avvio |

Non è in contrasto con la scelta «niente liquid glass» del cockpit web: riguarda solo le app native.

## Che cosa fa ogni piattaforma

| Capacità | PWA | iOS | macOS |
|---|---|---|---|
| Letture, chat, approvazioni, halt | ✅ | ✅ | ✅ |
| Avvisi | web push, da costruire | push Apple, da costruire | push Apple, da costruire |
| Più finestre, menu, scorciatoie di sistema | in parte | no | ✅ |
| Widget e Live Activities | no | solo se utili | solo widget |
| Sblocco con Face ID o Touch ID per azioni sui soldi | da valutare | ✅ | ✅ |

Su iPhone e iPad le notifiche web funzionano [dalla versione 16.4](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), solo se il cockpit è aggiunto alla schermata Home e dopo un tocco dell'utente. Oggi il cockpit non è ancora installabile: non ho trovato il file manifest né un service worker.

## Contratti richiesti al Runtime

| Serve | Oggi | Manca |
|---|---|---|
| Comandi e letture | `/v1/commands/*`, `/v1/read/*`, per conto sotto `/acct/{id}` | schema pubblicato e regola di compatibilità tra versioni |
| Eventi | flusso con ripresa dall'ultimo evento ricevuto | niente per l'app aperta; con l'app chiusa servono le push |
| Accesso | cookie del browser | sessione per dispositivo, con nome e revoca |
| Notifiche | posta interna del cockpit | invio push e registrazione dei dispositivi |
| Doppio tocco o rete instabile | alcuni comandi sono idempotenti | verificare ogni comando che muove capitale |

## Regole

- **Sicurezza:** nessun accesso al database, nessuna chiave del broker sul dispositivo. La sessione sta nel Keychain. Risk Gate, limiti e approvazioni restano nel Runtime.
- **Senza rete:** si vedono gli ultimi dati, con l'ora e l'avviso «non aggiornato». Nessun comando si mette in coda: un ordine inviato in ritardo è pericoloso.
- **Notifiche:** testo generico sullo schermo bloccato, senza importi. Una notifica apre la schermata; non esegue da sola un'azione sui soldi.
- **Collegamenti:** gli stessi indirizzi aprono la stessa vista su web e app.
- **Accessibilità:** VoiceOver, testo ingrandito, contrasto, movimento ridotto; guadagni e perdite mai distinti solo dal colore.

## Piano

1. **PWA:** cockpit installabile (con #76), poi notifiche se servono.
2. **Condizione di avvio**, tutta soddisfatta: nome e icona approvati (#73, #76); contratti della tabella stabili, cioè nessuna modifica incompatibile per due release minori; un bisogno scritto da Luca che la PWA non copre.
3. **Prototipi** macOS e iOS con dati finti: panoramica, conversazione, approvazione, un grafico.
4. **Decisione di Luca** sui prototipi. Solo dopo, app in sola lettura, poi comandi, poi notifiche.

**Mantenimento:** due piattaforme in più da provare a ogni cambio di API e a ogni nuova versione annuale dei sistemi Apple. L'iscrizione al programma sviluppatori costa [99 USD l'anno](https://developer.apple.com/support/compare-memberships) e serve per TestFlight, App Store e per distribuire l'app Mac firmata e notarizzata. Non stimo le ore di sviluppo: dipendono dal prototipo dei grafici.

## Limiti dello studio

Nessun prototipo è stato costruito. Da ricontrollare all'avvio nella documentazione Apple: versioni minime delle API, regole dell'App Store per app finanziarie, disponibilità di widget e Live Activities.
