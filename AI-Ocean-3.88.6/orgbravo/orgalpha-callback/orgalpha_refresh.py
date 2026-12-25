"""Production entry point for the Orgalpha systemd unit (Python -IB)."""

from pathlib import Path
from runpy import run_path
import sys


if __name__ == "__main__":
    # Isolated Python does not add the entry point's directory to sys.path.
    main = run_path(str(Path(__file__).resolve().with_name("refresh.py")))["main"]
    sys.exit(main(expected_app_id="9000000000000101",
                  expected_directory="/var/lib/oceanengine-orgalpha",
                  log_prefix="orgalpha_refresh"))
