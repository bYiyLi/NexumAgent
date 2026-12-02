/** ITU G.711 μ-law, used by the fixed PT 0 / 8000 Hz POC audio track. */
export function encodePcmu(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  let magnitude = Math.min(32635, Math.abs(Math.round(sample))) + 0x84;
  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && !(magnitude & mask); mask >>= 1) exponent--;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

export function decodePcmu(byte: number): number {
  const value = (~byte) & 0xff;
  const magnitude = (((value & 0x0f) << 3) + 0x84) << ((value >> 4) & 7);
  return (value & 0x80 ? -1 : 1) * (magnitude - 0x84);
}

export function pcmuTone(firstSample: number, samples = 160, frequency = 440, amplitude = 12000): Buffer {
  const data = Buffer.alloc(samples);
  for (let index = 0; index < samples; index++) {
    data[index] = encodePcmu(Math.sin(2 * Math.PI * frequency * (firstSample + index) / 8000) * amplitude);
  }
  return data;
}

export class AudioMeasurements {
  packets = 0;
  bytes = 0;
  samples = 0;
  peak = 0;
  #squares = 0;
  #crossings = 0;
  #previous = 0;

  accept(payload: Buffer): void {
    this.packets++;
    this.bytes += payload.length;
    for (const byte of payload) {
      const value = decodePcmu(byte);
      if ((value >= 0) !== (this.#previous >= 0)) this.#crossings++;
      this.#previous = value;
      this.peak = Math.max(this.peak, Math.abs(value));
      this.#squares += value * value;
      this.samples++;
    }
  }

  snapshot() {
    return {
      packets: this.packets, bytes: this.bytes, samples: this.samples, peak: this.peak,
      rms: this.samples ? Math.sqrt(this.#squares / this.samples) : 0,
      frequencyHz: this.samples ? this.#crossings * 8000 / (2 * this.samples) : 0,
      sampleRate: 8000,
      channels: 1,
    };
  }
}
