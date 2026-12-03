"""Prepare immutable Vosk model assets for Android at build time, not runtime.
Official downloads: https://alphacephei.com/vosk/models
SHA256 cross-check: https://huggingface.co/localstack/vosk-models/tree/134b459c770227b318e258e933bca437c107b198
"""
import hashlib
import json
import pathlib
import shutil
import stat
import tempfile
import urllib.request
import urllib.error
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
DEST = ROOT / "android/app/generated-stt-assets/offline-stt"
MODELS = {
    "en": ("vosk-model-small-en-us-0.15", "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498"),
    "ru": ("vosk-model-small-ru-0.22", "961d5ff98a17f4aa6de69864d0aa71fa5bac682301d2b5d17a3f24c5c99a46d4"),
    "kk": ("vosk-model-small-kz-0.15", "b5eb54b400d1b66d1b017cadfa63725cec7359cb7d54528f6326d02689984c49"),
}
MAX_DOWNLOAD = 90 * 1024 * 1024
MAX_EXTRACTED = 200 * 1024 * 1024

def model_layout_valid(output):
    required = ("am/final.mdl", "conf/model.conf", "conf/mfcc.conf")
    def nonempty(relative):
        path = output / relative
        return path.is_file() and path.stat().st_size > 0
    return all(nonempty(x) for x in required) and (
        nonempty("graph/HCLG.fst") or
        (nonempty("graph/HCLr.fst") and nonempty("graph/Gr.fst"))
    )

def download(name, archive, digest):
    # Old publisher releases can move. The fallback is the immutable mirror
    # commit whose exact bytes were used to pin the expected digest.
    urls = [
        "https://alphacephei.com/vosk/models/" + name + ".zip",
        "https://huggingface.co/localstack/vosk-models/resolve/134b459c770227b318e258e933bca437c107b198/" + name + ".zip",
    ]
    for index, url in enumerate(urls):
        sha = hashlib.sha256()
        length = 0
        try:
            with urllib.request.urlopen(url, timeout=90) as response, archive.open("wb") as target:
                while chunk := response.read(1024 * 1024):
                    length += len(chunk)
                    if length > MAX_DOWNLOAD:
                        raise ValueError("model download too large")
                    sha.update(chunk)
                    target.write(chunk)
        except (OSError, urllib.error.URLError):
            if index + 1 == len(urls):
                raise
            continue
        if sha.hexdigest() != digest:
            raise ValueError("model SHA256 mismatch: " + name)
        return length
    raise ValueError("Model download failed")

def write_model_inventory(output):
    # The signed APK is the source of truth, not a writable extracted
    # version marker. Include exact bytes of every bundled model file.
    inventory = {}
    for path in sorted(output.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(output).as_posix()
        if relative in ("trivo-model-version", "trivo-model-files.json"):
            raise ValueError("reserved model asset name")
        sha = hashlib.sha256()
        with path.open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                sha.update(chunk)
        inventory[relative] = [path.stat().st_size, sha.hexdigest()]
    encoded = json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if not inventory or len(inventory) > 256 or len(encoded) > 65536:
        raise ValueError("model inventory budget exceeded")
    (output / "trivo-model-files.json").write_bytes(encoded)

def prepare(language, name, digest):
    DEST.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DEST) as tmp:
        tmp = pathlib.Path(tmp)
        archive = tmp / "model.zip"
        length = download(name, archive, digest)
        output = tmp / "model"
        output.mkdir()
        with zipfile.ZipFile(archive) as package:
            files = package.infolist()
            if len(files) > 256 or sum(x.file_size for x in files) > MAX_EXTRACTED:
                raise ValueError("model extraction budget exceeded")
            for entry in files:
                path = pathlib.PurePosixPath(entry.filename)
                if not path.parts or path.parts[0] != name or path.is_absolute() or ".." in path.parts or "\\" in entry.filename or stat.S_ISLNK(entry.external_attr >> 16):
                    raise ValueError("invalid model archive path")
                dest = output.joinpath(*path.parts[1:])
                if entry.is_dir():
                    dest.mkdir(parents=True, exist_ok=True)
                else:
                    if dest == output:
                        raise ValueError("invalid model archive entry")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with package.open(entry) as source, dest.open("xb") as target:
                        shutil.copyfileobj(source, target, 1024 * 1024)
        # Compact Vosk models contain symbol tables within the graph and
        # need not ship graph/words.txt. Require the actual decoding graph.
        if not model_layout_valid(output):
            raise ValueError("model missing acoustic, configuration or decoding graph files: " + name)
        write_model_inventory(output)
        (output / "trivo-model-version").write_text(digest, encoding="ascii")
        final = DEST / language
        if final.exists():
            shutil.rmtree(final)
        output.rename(final)
        print("Verified bundled model:", language, name, length, "bytes")

if __name__ == "__main__":
    for language, (name, digest) in MODELS.items():
        prepare(language, name, digest)
    shutil.copyfile(ROOT / "docs/OFFLINE-SPEECH-LICENSES.md", DEST / "NOTICE.md")
