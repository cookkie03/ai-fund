#!/bin/sh
# Start the engine as the normal user "node". Root is used only to hand over the data files:
# older versions, and commands run with `docker compose exec`, leave files that belong to root.
set -e

if [ "$(id -u)" = 0 ]; then
    for folder in "$AI_FUND_DATA_DIR" "$AI_FUND_BACKUP_DIR"; do
        if [ -d "$folder" ]; then
            find "$folder" ! -user node -exec chown -h node:node {} +
        fi
    done
    export HOME=/home/node
    exec setpriv --reuid=node --regid=node --init-groups --no-new-privs "$@"
fi
exec "$@"
