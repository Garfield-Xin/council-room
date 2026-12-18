"""Combine the four verified release downloads without including a working tree."""
import argparse
import hashlib
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_STORED, ZIP_DEFLATED
from build import VERSION, TARGETS, product, SUMS, checksums, require


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("release", type=Path)
    ap.add_argument("output", type=Path)
    args = ap.parse_args()
    hashes = checksums(args.release / SUMS)
    require(set(hashes) == set(map(product, TARGETS)), "Expected four original archives")
    shared = {}
    files = {}
    for platform in TARGETS:
        name = product(platform)
        source = args.release / name
        require(not source.is_symlink() and source.is_file(), "Use the original release")
        data = source.read_bytes()
        require(hashlib.sha256(data).hexdigest() == hashes[name], "Release hash mismatch")
        files[name] = data
        with ZipFile(source) as z:
            require(z.testzip() is None, "ZIP CRC error")
            for guide in ("START.html", "发给 AI 助手.txt"):
                text = z.read("Council Room/" + guide)
                require(shared.setdefault(guide, text) == text, "Guides differ")
    # Rebuild the digest file from checked values. Do not include any other
    # sibling, browser profile, path, file metadata, other version, or log.
    shared[SUMS] = "".join(f"{digest}  {name}\n" for name, digest in hashes.items()).encode()
    prefix = "议事厅社区版 " + VERSION + "/"
    entries = {prefix + name: value for name, value in {**shared, **files}.items()}
    with ZipFile(args.output, "x") as out:
        for name, data in entries.items():
            info = ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            out.writestr(info, data, compress_type=ZIP_STORED if name.endswith(".zip") else ZIP_DEFLATED)
    with ZipFile(args.output) as out:
        require(out.namelist() == list(entries), "Share archive entries changed")
        require(all(out.read(n) == data for n, data in entries.items()), "Share contents changed")
    print("Verified 4 downloads, 2 guides and the checksum manifest.")


if __name__ == "__main__":
    main()
