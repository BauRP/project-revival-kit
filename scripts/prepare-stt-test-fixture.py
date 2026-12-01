"""Generate non-user synthetic 16 kHz PCM for native inference CI."""
import pathlib
import subprocess
import tempfile
import wave
import struct

root=pathlib.Path(__file__).resolve().parents[1]
dest=root/"android/app/src/androidTest/assets/stt-test.pcm"
dest.parent.mkdir(parents=True,exist_ok=True)
with tempfile.TemporaryDirectory() as tmp:
    path=pathlib.Path(tmp)/"test.wav"
    subprocess.run(["espeak-ng","-v","en-us","-s","135","-w",str(path),"one two three four five"],check=True)
    with wave.open(str(path),"rb") as audio:
        if audio.getnchannels()!=1 or audio.getsampwidth()!=2:
            raise ValueError("Invalid synthetic fixture")
        rate=audio.getframerate()
        raw=audio.readframes(audio.getnframes())
    samples=struct.unpack("<"+"h"*(len(raw)//2),raw)
    pcm=bytearray()
    for i in range(len(samples)*16000//rate):
        pos=i*rate/16000
        index=int(pos)
        next_sample=samples[min(index+1,len(samples)-1)]
        pcm+=struct.pack("<h",round(samples[index]+(next_sample-samples[index])*(pos-index)))
    dest.write_bytes(pcm+b"\x00"*32000)
