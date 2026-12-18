#!/usr/bin/env python3
"""Package a reviewed, self-contained Council Room runtime. Only fetch uses the network."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
VERSION = "0.4.0-beta.1"
NODE = "26.15.1"
BASE = f"https://nodejs.org/dist/v{NODE}/"
TARGETS = ("darwin-arm64", "darwin-x64", "win-x64", "linux-x64")
PIN_FILE = HERE / f"node-v{NODE}.sha256"
ROOT_FILES = {"ASK-AI.txt", "package.json", "server.mjs", "START.html", "LICENSE", "LICENSE.lucide"}
MAC = "Council Room.app/Contents/"
MAC_EXE = MAC + "MacOS/CouncilRoom"
WINDOWS = "Start Council Room.cmd"
SUMS = "SHA256SUMS.txt"


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def checksums(path):
    result = {}
    for line in path.read_text("utf-8").splitlines():
        digest, name = line.split(None, 1)
        require(re.fullmatch("[0-9a-f]{64}", digest) and name not in result, "Bad checksum list")
        result[name] = digest
    return result


def archive_name(target):
    ext = "zip" if target == "win-x64" else "tar.xz"
    return f"node-v{NODE}-{target}.{ext}"


def product(target):
    return f"council-room-{VERSION}-{target}.zip"


def fetch(cache, targets, pins):
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        for name in ["SHASUMS256.txt", *map(archive_name, targets)]:
            saved = cache / name
            require(not saved.is_symlink(), "Refusing a symlink in the download cache")
            if saved.is_file() and name in pins:
                require(sha(saved) == pins[name], f"Checksum failed for {name}. Remove the damaged file.")
                print("Verified cache", name, flush=True)
                continue
            dest = Path(tmp) / name
            print("Downloading", BASE + name, flush=True)
            subprocess.run(["curl", "-q", "--fail", "--silent", "--show-error",
                            "--proto", "=https", "--max-time", "240", "--retry", "2",
                            "--output", dest, BASE + name], check=True)
            if name == "SHASUMS256.txt":
                official = checksums(dest)
                require(all(official.get(n) == h for n, h in pins.items()),
                        "Pinned Node checksums differ from the publisher")
            else:
                require(sha(dest) == pins[name], f"Checksum failed for {name}")
            dest.replace(saved)


def runtime_files(root):
    """An explicit source directory only. Fail closed on any unexpected entry."""
    require(root.is_dir() and not root.is_symlink(), "Specify a standalone runtime directory")
    entries = {item.name for item in root.iterdir()}
    required = ROOT_FILES | {"web", "lib"}
    require(required <= entries <= required | {"THIRD_PARTY.md"}, "Unexpected or missing runtime entries")
    files, seen = {}, set()

    def visit(folder):
        for item in sorted(folder.iterdir()):
            name = item.relative_to(root).as_posix()
            require(not item.is_symlink() and not item.name.startswith(".")
                    and item.name not in {"node_modules", "__pycache__"}
                    and not re.search(r'[\x00-\x1f<>:"\\|?*]', name) and name.casefold() not in seen,
                    "Unsafe entry or duplicate in runtime")
            seen.add(name.casefold())
            if item.is_dir():
                require(name.split("/")[0] in {"lib", "web"}, "Unexpected directory in runtime")
                visit(item)
            else:
                require(item.is_file() and (
                    name in ROOT_FILES | {"THIRD_PARTY.md"}
                    or name == "lib/antigravity_agent.py"
                    or (name.startswith("lib/") and item.suffix == ".mjs")
                    or (name.startswith("web/") and item.suffix in {
                        ".mjs", ".html", ".css", ".svg", ".webp", ".webmanifest"})),
                    "Unexpected file type in runtime")
                files[name] = item
    visit(root)
    require("web/assets/mark.svg" in files, "Missing web/assets/mark.svg")
    require(json.loads(files["package.json"].read_text("utf-8")).get("version") == VERSION,
            "Runtime version does not match the packager")
    return files


def node_files(cache, target, pins, work):
    """Extract two exact members of a verified archive, never its tree or links."""
    source = cache / archive_name(target)
    require(not source.is_symlink() and sha(source) == pins[source.name],
            f"Node archive does not match the release pin for {target}")
    stem = f"node-v{NODE}-{target}/"
    binary, license_file = work / "node", work / "LICENSE.node.txt"
    if target == "win-x64":
        with zipfile.ZipFile(source) as arc:
            for path, dest in [("node.exe", binary), ("LICENSE", license_file)]:
                with arc.open(stem + path) as raw, dest.open("xb") as out:
                    shutil.copyfileobj(raw, out)
        require(sha(binary) == pins["win-x64/node.exe"], "Windows node.exe checksum mismatch")
    else:
        want = {stem + "bin/node": binary, stem + "LICENSE": license_file}
        with tarfile.open(source, "r|xz", bufsize=1024 * 1024) as arc:
            for member in arc:
                if member.name not in want:
                    continue
                require(member.isfile(), "Unexpected Node archive member")
                with arc.extractfile(member) as raw, want.pop(member.name).open("xb") as out:
                    shutil.copyfileobj(raw, out)
                if not want:
                    break
        require(not want, "Missing Node executable or license")
    binary.chmod(0o755)
    return binary, license_file


def mac_info():
    return plistlib.dumps(dict(
        CFBundleDisplayName="Council Room · 议事厅", CFBundleName="Council Room",
        CFBundleExecutable="CouncilRoom", CFBundleIdentifier="org.councilroom.desktop",
        CFBundlePackageType="APPL", CFBundleIconFile="CouncilRoom.icns",
        CFBundleShortVersionString=VERSION.split("-")[0], CFBundleVersion="4001",
        CFBundleGetInfoString=VERSION, LSMinimumSystemVersion="13.5", LSUIElement=True))


def mac_build(folder, arch, work):
    contents = folder / MAC
    exe = folder / MAC_EXE
    exe.parent.mkdir(parents=True)
    subprocess.run(["/usr/bin/clang", "-arch", arch, "-mmacosx-version-min=13.5", "-O2", "-g0",
                    HERE / "launcher.c", "-o", exe], check=True)
    (contents / "Info.plist").write_bytes(mac_info())
    iconset = work / "CouncilRoom.iconset"
    iconset.mkdir()
    mark = contents / "Resources/app/web/assets/mark.svg"
    for size in (16, 32, 128, 256, 512):
        for scale in (1, 2):
            px = str(size * scale)
            suffix = "@2x" if scale == 2 else ""
            out = iconset / f"icon_{size}x{size}{suffix}.png"
            subprocess.run(["/usr/bin/sips", "-s", "format", "png", "-z", px, px, mark,
                            "--out", out], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(["/usr/bin/iconutil", "-c", "icns", iconset,
                    "-o", contents / "Resources/CouncilRoom.icns"], check=True)
    # Only sign the bundle. The original Node executable keeps its publisher's signature.
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none",
                    contents.parent], check=True)


def readme(target):
    note = ""
    if target.startswith("darwin-"):
        cpu = "Apple silicon" if target == "darwin-arm64" else "Intel"
        platform = f"macOS 13.5+ · {cpu}"
        start = "双击 Council Room.app。"
        english = "Open Council Room.app."
        note = """
此版仅有本地签名，未经 Apple 公证。若启动受阻，请保留系统安全设置。
Ad hoc signed without Apple notarization. If blocked, keep your security settings.
"""
    elif target == "win-x64":
        platform = "Windows x64"
        start = f"全部解压后双击 {WINDOWS}，保留命令窗口。"
        english = f"Extract all, open {WINDOWS} and keep the console open."
    else:
        platform = "Linux x64"
        start = "在解压目录运行 ./start.sh，保留终端窗口。"
        english = "Run ./start.sh in the extracted folder and keep the terminal open."
    return f"""Council Room · 议事厅  {VERSION}  |  {platform}

1. 看 START.html，或把「发给 AI 助手.txt」拖给自己的 AI 助手。
2. {start}
3. 浏览器会自动打开。结束时在应用中选择「退出」。

1. Read START.html first.
2. {english}
3. The browser opens automatically. Use Exit in the app when done.
{note}
Node.js {NODE} LTS · {BASE}
""".encode("utf-8")


def launcher_bytes(target):
    if target == "win-x64":
        return (HERE / "launch.cmd").read_text("ascii").replace("\n", "\r\n").encode("ascii")
    return (HERE / "launch.sh").read_text("utf-8").encode("utf-8")


def layout(target, files, node, license_file):
    mac = target.startswith("darwin-")
    app = MAC + "Resources/app/" if mac else "app/"
    binary = MAC + "Helpers/node" if mac else "runtime/node" + (".exe" if target == "win-x64" else "")
    notice = (MAC + "Resources/" if mac else "runtime/") + "LICENSE.node.txt"
    paths = {app + name: path for name, path in files.items()}
    paths.update({binary: node, notice: license_file, "START.html": files["START.html"],
                  "README.txt": readme(target), "发给 AI 助手.txt": files["ASK-AI.txt"]})
    modes = {binary}
    if mac:
        paths.update({MAC_EXE: None, MAC + "Info.plist": mac_info(),
                      MAC + "Resources/CouncilRoom.icns": None, MAC + "_CodeSignature/CodeResources": None})
        modes.add(MAC_EXE)
    elif target == "win-x64":
        paths[WINDOWS] = launcher_bytes(target)
    else:
        paths["start.sh"] = launcher_bytes(target)
        modes.add("start.sh")
    return paths, modes


def assemble(target, archive, folder, paths, modes, work):
    for name, src in paths.items():
        if src is None:
            continue
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(src, bytes):
            path.write_bytes(src)
        else:
            shutil.copyfile(src, path)
        if name in modes:
            path.chmod(0o755)
    if target.startswith("darwin-"):
        mac_build(folder, "arm64" if target == "darwin-arm64" else "x86_64", work)
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=5) as out:
        for name in sorted(paths):
            src = folder / name
            src.chmod(0o755 if name in modes else 0o644)
            os.utime(src, (946684800, 946684800))
            out.write(src, "Council Room/" + name)


def verify(target, archive, folder, paths, modes):
    with zipfile.ZipFile(archive) as package:
        require(sorted(package.namelist()) == sorted("Council Room/" + name for name in paths),
                "Unexpected, missing or duplicate package files")
        for name, src in paths.items():
            item = package.getinfo("Council Room/" + name)
            mode = 0o755 if name in modes else 0o644
            require((item.external_attr >> 16) == (0o100000 | mode), f"Bad ZIP permissions on {name}")
            path = folder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with package.open(item) as raw, path.open("xb") as out:
                shutil.copyfileobj(raw, out)
            path.chmod(mode)
            require(src is None or (path.read_bytes() == src if isinstance(src, bytes)
                                    else sha(path) == sha(src)), f"File changed in package: {name}")
    if target.startswith("darwin-"):
        expected_cpu = 0x100000C if target == "darwin-arm64" else 0x1000007
        for name in [MAC_EXE, MAC + "Helpers/node"]:
            with (folder / name).open("rb") as binary:
                require(binary.read(4) == b"\xcf\xfa\xed\xfe"
                        and int.from_bytes(binary.read(4), "little") == expected_cpu, "Wrong Mach-O target")
            commands = subprocess.check_output(["/usr/bin/otool", "-l", folder / name])
            require(b"cmd LC_UUID" in commands, "macOS requires LC_UUID to run this executable")
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict",
                        (folder / MAC).parent], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("fetch", "build", "verify"))
    parser.add_argument("--target", action="append", choices=TARGETS, help="Repeatable. Defaults to all.")
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--runtime", type=Path, help="Reviewed standalone runtime folder")
    parser.add_argument("--out", type=Path, help="Dedicated release folder")
    args = parser.parse_args()
    targets = list(dict.fromkeys(args.target or TARGETS))
    pins = checksums(PIN_FILE)
    if args.action == "fetch":
        fetch(args.cache, targets, pins)
        return
    require(args.runtime and args.out, "Both --runtime and --out are required")
    roots = [p.resolve() for p in (args.runtime, args.cache, args.out)]
    require(all(a != b and a not in b.parents for i, a in enumerate(roots)
                for j, b in enumerate(roots) if i != j), "Keep runtime, cache and output separate")
    require(sys.platform == "darwin" or not any(t.startswith("darwin-") for t in targets),
            "The macOS app requires macOS and Apple command line tools")
    files = runtime_files(args.runtime)
    build = args.action == "build"
    if build:
        args.out.mkdir(parents=True, exist_ok=True)
    sums = {} if build else checksums(args.out / SUMS)
    with tempfile.TemporaryDirectory(dir=args.out) as stage:
        for target in targets:
            print("Building and checking" if build else "Checking", target, flush=True)
            work = Path(stage) / target
            work.mkdir()
            node, license_file = node_files(args.cache, target, pins, work)
            paths, modes = layout(target, files, node, license_file)
            archive = (Path(stage) if build else args.out) / product(target)
            if build:
                assemble(target, archive, work / "stage", paths, modes, work)
                sums[archive.name] = sha(archive)
            else:
                require(not archive.is_symlink() and sums.get(archive.name) == sha(archive),
                        f"Release checksum mismatch for {target}")
            verify(target, archive, work / "expanded", paths, modes)
            print(sums[archive.name], archive.name, flush=True)
            shutil.rmtree(work)
        if build:
            (Path(stage) / SUMS).write_bytes("".join(f"{d}  {n}\n" for n, d in sums.items()).encode())
            for name in [*sums, SUMS]:
                (Path(stage) / name).replace(args.out / name)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, tarfile.TarError, zipfile.BadZipFile,
            subprocess.CalledProcessError) as error:
        sys.exit(f"Pack failed: {error}")
