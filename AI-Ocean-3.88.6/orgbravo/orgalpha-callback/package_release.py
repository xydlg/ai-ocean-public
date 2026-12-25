"""Package the two OAuth services for their existing systemd entry points."""

import argparse
import gzip
import os
from pathlib import Path
import tarfile
import tempfile


SOURCE = Path(__file__).resolve().parent


def build(destination):
    # The archive contains only the listed runtime sources, never local state.
    with tempfile.NamedTemporaryFile(dir=destination.parent) as output:
        with gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as compressed, \
                tarfile.open(fileobj=compressed, mode="w|") as archive:
            for tenant in ("orgalpha", "orgbravo"):
                root = "oceanengine-" + tenant
                scripts = ["callback.mjs", "grant-writer.mjs", tenant + ".mjs"]
                entries = {"callback.mjs": tenant + ".mjs"}
                if tenant == "orgalpha":
                    scripts.extend(["refresh.py", "orgalpha_refresh.py"])
                    entries["refresh.py"] = "orgalpha_refresh.py"
                for name in scripts:
                    item = tarfile.TarInfo(f"{root}/lib/{name}")
                    with (SOURCE / name).open("rb") as source:
                        item.size = os.fstat(source.fileno()).st_size
                        archive.addfile(item, source)
                for entry, name in entries.items():
                    item = tarfile.TarInfo(f"{root}/{entry}")
                    item.type = tarfile.SYMTYPE
                    item.linkname = f"lib/{name}"
                    item.mode = 0o777
                    archive.addfile(item)
        output.flush()
        os.link(output.name, destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="new .tar.gz file")
    build(parser.parse_args().archive)
