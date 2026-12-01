"""Prepare immutable Vosk model assets for Android at build time, not runtime.
Official downloads: https://alphacephei.com/vosk/models
SHA256 cross-check: https://huggingface.co/localstack/vosk-models/tree/134b459c770227b318e258e933bca437c107b198
"""
import hashlib
import pathlib
import shutil
import stat
import tempfile
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
DEST = ROOT / "android/app/generated-stt-assets/offline-stt"
MODELS = {
    "en": ("vosk-model-small-en-us-0.15", "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498"),
    "ru": ("vosk-model-small-ru-0.22", "961d5ff98a17f4aa6de69864d0aa71fa5bac682301d2b5d17a3f24c5c99a46d4"),
}
MAX_DOWNLOAD = 90 * 1024 * 1024
MAX_EXTRACTED = 200 * 1024 * 1024

def prepare(language, name, digest):
    DEST.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DEST) as tmp:
        tmp = pathlib.Path(tmp)
        archive = tmp / "model.zip"
        sha = hashlib.sha256()
        length = 0
        with urllib.request.urlopen("https://alphacephei.com/vosk/models/" + name + ".zip", timeout=90) as response, archive.open("wb") as target:
            while chunk := response.read(1024 * 1024):
                length += len(chunk)
                if length > MAX_DOWNLOAD:
                    raise ValueError("model download too large")
                sha.update(chunk)
                target.write(chunk)
        if sha.hexdigest() != digest:
            raise ValueError("model SHA256 mismatch: " + name)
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
        for required in ("am/final.mdl", "conf/model.conf", "graph/words.txt"):
            if not (output / required).is_file():
                raise ValueError("model missing " + required)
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
