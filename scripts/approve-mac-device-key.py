"""Run on the ledger host using its administrative PostgreSQL connection.

Read the installed Mac app's --prepare-mac-device-upgrade JSON over a trusted
local or SSH connection. Only public keys are exchanged.
"""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import sys
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", required=True, type=int)
    parser.add_argument("--database", required=True)
    args = parser.parse_args()
    request = json.load(sys.stdin)
    install = str(uuid.UUID(request["install"]))
    old, new = request["previous"], request["public"]
    if args.device < 1 or old == new or any(
        len(base64.b64decode(key, validate=True)) != 32 for key in (old, new)
    ):
        parser.error("需要此设备的原公钥和新公钥")
    subprocess.run([
        "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", args.database,
        "-v", f"install={install}", "-v", f"device={args.device}",
        "-v", f"previous={old}", "-v", f"next={new}",
        "-f", str(Path(__file__).with_suffix(".sql")),
    ], check=True)


if __name__ == "__main__":
    main()
