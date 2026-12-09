# Security Review: Secrets Path & Storage (`storage/secrets.py`)

## Security Analysis and Checks

1. **Secrets placement**: The secrets (API keys, broker credentials) are stored outside the repository and the SQLite database, in the default path `~/.config/trading-agent/secrets.env` (or redefinable via the `TRADING_AGENT_SECRETS_PATH` environment variable). This ensures that no accidental commit can include keys in version control.
2. **Strict file permissions (`0600`)**: When creating or writing the `secrets.env` file, the code explicitly applies `0600` permissions (`os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)`), preventing read or write access by users other than the process owner.
3. **Atomic write**: Updates happen by first writing to a temporary file (`.tmp` in the same directory) and atomically replacing the destination file (`tmp.replace(self.secrets_path)`), avoiding corrupted states or partially written files in case of interruption.
4. **Data leakage prevention**:
   - `GET /v1/read/secrets` returns exclusively the state (`set: true/false`), the last 4 digits (`last4`), timestamp, actor and outcome of the last test, never exposing the value in plaintext.
   - The update/verification commands (`set_secret`, `test_connection`) filter and redact the payloads before recording them in the SSE events or the commands table.
   - Exceptions and logs never print the content of the keys.

**Review outcome**: Compliant with the security and isolation requirements for the API keys and capital credentials.
