from pathlib import Path
import subprocess

Path(".test").mkdir(exist_ok=True)
subprocess.run([
    "ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
    "testsrc2=size=480x270:rate=30", "-f", "lavfi", "-i",
    "flite=text='Welcome to the show. Um today we talk about. Today we talk about editing videos.':voice=slt",
    "-shortest", "-c:v", "libx264", "-c:a", "aac", ".test/sample.mp4"
], check=True)
