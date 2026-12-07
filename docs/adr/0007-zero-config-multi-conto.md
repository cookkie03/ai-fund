# ADR 0007: Zero configurazione, setup dal browser e più conti in un processo

Stato: accettata da Luca il 2026-12-06. Sostituisce in parte l'[ADR 0003](0003-runtime-unico-writer-event-driven.md) (un Runtime per conto) e l'[ADR 0006](0006-configurazione-versionata.md) (segreti in file, `office.toml` come default).

## Contesto

Oggi per avviare il prodotto bisogna scrivere un `.env` (chiavi del broker e dell'LLM, URL del conto, token API, porta) e a volte `config/office.toml`. Senza le chiavi del broker il motore non parte. Un conto in più richiede un altro container con un altro `.env`. Il cockpit permette di cambiare alcune impostazioni e di salvare le chiavi, ma la configurazione resta sparsa su quattro livelli.

Luca vuole un prodotto centrato sul frontend: si lancia un comando, si apre il browser, si configura tutto da lì.

## Decisione

1. **Un solo container, un solo comando.** Il motore serve anche il frontend compilato. Spariscono nginx, il container `cockpit` e `TRADING_AGENT_API_TOKEN`. L'unico stato è il volume dati:
   ```bash
   docker run -d -p 3000:8765 -v ai-fund:/data ai-fund
   ```
2. **Nessun file di configurazione.** `.env`, `.env.example` e `config/office.toml` vengono eliminati. I default di fabbrica vivono nel codice (`OfficeSettings`), tutto il resto nel DB.
3. **Primo avvio guidato.** Se nel volume non c'è ancora un utente, il motore parte in modalità setup e il browser mostra la procedura guidata: creazione della password, poi del primo conto.
4. **Accesso con password.** Login dal browser con cookie di sessione. Nel DB si salva solo l'hash della password. **Recupero:** chi ha accesso alla macchina crea un file vuoto `reset-password` nel volume e riavvia; il cockpit chiede una password nuova e il file viene rimosso. La CLI dentro il container usa un token interno generato al primo avvio e salvato nel volume, mai mostrato all'utente.
5. **Conto.** Un conto ha un nome ed è definito dal broker: tipo (oggi Alpaca), URL e chiavi. Ogni conto ha poi i **propri** endpoint LLM (uno o più, con nome, URL e chiave), le **proprie** credenziali dei vendor dati quando servono, le proprie impostazioni, i propri prompt e i propri limiti di rischio, che partono dai default e sono gestiti da chi usa il conto.
6. **Più conti in un solo processo, un DB per conto.** Un DB di controllo (`/data/control.db`: utente, conti, connessioni) e un file SQLite per conto (`/data/accounts/<id>/office.db`) con lo schema attuale invariato. Un supervisore tiene un Runtime per conto: l'isolamento del rischio voluto dall'ADR 0003 resta, senza container e porte in più. Le API diventano `/v1/accounts/{id}/…`. Resta SQLite: un solo processo scrive, nessun servizio in più, backup come copia di file. PostgreSQL torna in discussione solo con più processi o più macchine.
7. **Segreti cifrati nel DB di controllo.** Le chiavi di broker, LLM e vendor sono cifrate con una chiave generata al primo avvio e salvata nel volume (`/data/master.key`, 0600), esclusa dai backup del DB. Le chiavi sono in sola scrittura dal cockpit: si vedono solo le ultime 4 cifre.
8. **Applicazione delle modifiche: pulsante «Riavvia conto».** Chiavi, connessioni e impostazioni `restart` si salvano subito. Il cockpit mostra cosa aspetta e un pulsante per ricostruire solo quel conto (broker, LLM, vendor) senza fermare gli altri. Un conto con configurazione incompleta resta visibile ma fermo, con l'indicazione di cosa manca.
9. **Strato vendor standard.** Un'interfaccia `Vendor` nostra: ogni vendor dichiara i tipi di dato che fornisce, le credenziali che gli servono e come si esegue una richiesta. OpenBB è un'implementazione che porta con sé tutti i suoi vendor (Yahoo compreso, senza adapter diretti duplicati) e tutti i suoi comandi. Alpaca news, RSS e i vendor futuri non presenti in OpenBB si aggiungono nello stesso modo. Per ogni conto e tipo di dato si sceglie il vendor dal cockpit.
10. **Migrazione.** Al primo avvio della nuova versione, se esiste il DB attuale (`/data/trading-agent.db`), la procedura guidata propone di adottarlo come primo conto. Le chiavi si reinseriscono dal browser: nessun import da `.env`.

## One user per account, 2026-12-07

Un login corrisponde a un conto: ogni persona si registra con username, password e le **proprie**
credenziali broker. Il broker distingue un conto dall'altro. La tabella `users` ha `account_id`;
gli utenti esistenti senza legame vengono associati al primo conto (id più basso) all'avvio.
La registrazione (`POST /v1/auth/signup`) crea conto e utente insieme, avvia il conto e apre la
sessione; username, nome del conto e chiave broker già presenti danno 409. Dopo il login una
sessione vede e opera solo sul proprio conto: elenco, dettagli, `/acct/{id}/...` e rotte legacy
sono filtrati; creare un secondo conto da una sessione è 403. Il token interno della CLI resta
amministratore e vede tutti i conti. Eliminare il proprio conto elimina anche i suoi utenti e le
loro sessioni. Il conto `Principale` (`acc_1`) resta di proprietà dell'utente esistente.

## Alternative scartate

- **Token mostrato nei log al primo avvio** al posto della password: più semplice, ma scomodo e facile da perdere.
- **Nessun accesso** perché il cockpit è solo sulla tailnet: nessuna protezione se la porta viene esposta per errore.
- **Password leggibile in un file del volume:** comoda, ma la legge chiunque abbia il volume o un suo backup.
- **`account_id` in tutto lo schema in un solo DB:** già scartato nell'ADR 0003. Un file per conto lascia lo schema invariato e isola i dati.
- **PostgreSQL:** un container in più e la riscrittura di `storage/office_db.py` (circa 2.400 righe di SQL), senza un beneficio con un solo processo che scrive.
- **Applicazione a caldo di ogni modifica:** Luca preferisce decidere lui quando riavviare un conto.
- **`.env` e `office.toml` conservati come default di fabbrica:** due fonti di verità e possibili fraintendimenti.

## Piano a fette

1. Container unico: il motore serve il frontend; Dockerfile multi-stage; via nginx e token.
2. DB di controllo, setup, login, file di reset, token interno della CLI.
3. Conti e connessioni: API, segreti cifrati, supervisore multi-conto, `/v1/accounts/{id}/…`, «Riavvia conto», adozione del DB esistente.
4. Eliminazione di `.env`, `.env.example`, `office.toml` e delle letture di variabili d'ambiente per la configurazione.
5. Strato vendor standard, con OpenBB, Alpaca news e RSS come implementazioni e credenziali per conto.
6. Frontend: procedura guidata, login, selettore del conto, pagine Connessioni e vendor.
