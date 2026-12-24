#!/bin/sh
# Start the engine as the normal user "app". Root is used only to hand over the data files:
# older versions, and commands run with `docker compose exec`, leave files that belong to root.
set -e

if [ "$(id -u)" = 0 ]; then
    for folder in "$AI_FUND_DATA_DIR" "$AI_FUND_BACKUP_DIR"; do
        if [ -d "$folder" ]; then
            find "$folder" ! -user app -exec chown -h app:app {} +
        fi
    done
    export HOME=/home/app
    exec setpriv --reuid=app --regid=app --init-groups --no-new-privs "$@"
fi
exec "$@"
