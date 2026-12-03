"""Generate non-user synthetic 16 kHz PCM for native inference CI."""
import pathlib
import subprocess
import tempfile
import wave
import struct

root=pathlib.Path(__file__).resolve().parents[1]
dest=root/"android/app/src/androidTest/assets"
dest.mkdir(parents=True,exist_ok=True)
for name,voice,phrase in (
    ("stt-test.pcm","en-us","one two three four five"),
    ("stt-test-ru.pcm","ru","один два три четыре пять. один два три четыре пять."),
):
    with tempfile.TemporaryDirectory() as tmp:
        path=pathlib.Path(tmp)/"test.wav"
        subprocess.run(["espeak-ng","-v",voice,"-s","135","-w",str(path),phrase],check=True)
        with wave.open(str(path),"rb") as audio:
            if audio.getnchannels()!=1 or audio.getsampwidth()!=2:
                raise ValueError("Invalid synthetic fixture")
            rate=audio.getframerate()
            raw=audio.readframes(audio.getnframes())
        samples=struct.unpack("<"+"h"*(len(raw)//2),raw)
        if not samples or rate<=0:
            raise ValueError("Empty speech fixture")
        pcm=bytearray()
        for i in range(len(samples)*16000//rate):
            pos=i*rate/16000
            index=int(pos)
            next_sample=samples[min(index+1,len(samples)-1)]
            pcm+=struct.pack("<h",round(samples[index]+(next_sample-samples[index])*(pos-index)))
        (dest/name).write_bytes(pcm+b"\x00"*32000)
