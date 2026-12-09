# Trading Agent Dashboard

Local read-only dashboard for desktop and mobile. The launcher checks `/health`
before starting the service, so the command is safe to repeat:

```bash
cd ~/trading-agent
./openbb-ui/openbb-ui
```

Open `http://localhost:8765`. The dashboard exposes only:

- `GET /` — responsive interface;
- `GET /health` and `GET /api/health` — health check;
- `GET /api/dashboard` — read model;
- no mutating endpoints.

The database and OpenBB are not yet connected to the read model: the state
`unreachable` or `not connected` is explicit and does not represent simulated data.
