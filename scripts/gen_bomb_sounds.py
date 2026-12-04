#!/usr/bin/env python3
"""Regenerate the bundled battery alert sounds (data/shade-shell/sounds/*.wav).

Stdlib only; output is deterministic. Two "bomb being armed" beep trains:
  bomb-arming.wav  battery low      six beeps, mildly accelerating
  bomb-armed.wav   battery critical eleven beeps accelerating to a near-continuous
                                    trill, then one long armed tone
"""
import math
import struct
import wave
from pathlib import Path

RATE = 32000
PEAK = 0.55
OUT = Path(__file__).resolve().parent.parent / 'data' / 'shade-shell' / 'sounds'


def beep(freq: float, seconds: float) -> list[float]:
    n = int(RATE * seconds)
    attack, release = int(RATE * 0.004), int(RATE * 0.025)
    samples = []
    for i in range(n):
        env = min(1.0, i / attack, (n - i) / release)
        t = i / RATE
        # Fundamental + 2nd harmonic: harsher, more "electronic" than a pure sine.
        samples.append(env * (math.sin(2 * math.pi * freq * t) + 0.35 * math.sin(4 * math.pi * freq * t)))
    return samples


def silence(seconds: float) -> list[float]:
    return [0.0] * int(RATE * seconds)


def train(freq: float, count: int, first_gap: float, ratio: float, length: float, floor: float) -> list[float]:
    out: list[float] = []
    gap = first_gap
    for _ in range(count):
        out += beep(freq, length) + silence(max(gap, floor))
        gap *= ratio
    return out


def write(name: str, samples: list[float]) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    scale = PEAK / max(abs(s) for s in samples)
    with wave.open(str(OUT / name), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(b''.join(struct.pack('<h', int(s * scale * 32767)) for s in samples))


write('bomb-arming.wav', train(1000, 6, 0.42, 0.82, 0.07, 0.12))

armed = train(1000, 11, 0.50, 0.76, 0.06, 0.035)
tone = beep(1000, 0.9)
decay = [s * (1 - i / len(tone) * 0.5) for i, s in enumerate(tone)]
write('bomb-armed.wav', armed + silence(0.08) + decay)
