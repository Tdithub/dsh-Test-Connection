import mmap
import sys

# 用法: python peek_asar.py <app.asar 路径> [needle ...]
ASAR = sys.argv[1] if len(sys.argv) > 1 else r"D:\软件\deepseek\resources\app.asar"
needles = [n.encode() for n in sys.argv[2:]] or [b"conversation.input.model.label"]
hits = {n: [] for n in needles}
with open(ASAR, "rb") as f:
    with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
        for n in needles:
            start = 0
            while True:
                i = m.find(n, start)
                if i < 0:
                    break
                hits[n].append(i)
                start = i + 1
                if len(hits[n]) > 12:
                    break
        for n, offs in hits.items():
            print("needle", n.decode(), "hits", len(offs))
            for j, i in enumerate(offs[:6]):
                lo = max(0, i - 1600)
                hi = min(len(m), i + 2400)
                chunk = m[lo:hi]
                try:
                    text = chunk.decode("utf-8", "replace")
                except Exception:
                    text = repr(chunk)
                print("=" * 30, j, "offset", i, "=" * 30)
                print(text)
