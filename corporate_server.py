#!/usr/bin/env python3
"""Loopback-only entry point for the team-enabled Corporate edition."""

import os
import sys
from pathlib import Path

os.environ["QUESTLOG_EDITION"] = "corporate"
os.environ.setdefault(
    "QUESTLOG_DATA_DIR", str(Path.home() / ".questlog-corporate")
)

import server  # noqa: E402


def main():
    try:
        server.init_db()
    except server.DatabaseStartupError as exc:
        print(f"[QuestLog Corporate] {exc}", file=sys.stderr)
        raise SystemExit(1) from exc

    server.start_backup_scheduler(
        server.DB_PATH, server.ATTACH_DIR, server.DOC_DIR, server.BACKUP_DIR
    )
    port = int(os.environ.get("QUESTLOG_CORPORATE_PORT", "8421"))
    print(f"QuestLog Corporate Server: http://127.0.0.1:{port}")
    print(f"Данные компании: {server.APP_DIR}")
    print("Сервер доступен только на этом компьютере; сетевой доступ не включён.")
    from waitress import serve

    serve(server.app, host="127.0.0.1", port=port, threads=8)


if __name__ == "__main__":
    main()
