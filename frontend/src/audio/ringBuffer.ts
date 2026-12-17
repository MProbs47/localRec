/** Fixed capacity, never grows: overwrites the oldest unread samples (R14, KTD4; ADR-0007). */
export class RingBuffer {
  private readonly capacity: number;
  private readonly data: Float32Array;
  private writeIndex = 0;
  private readIndex = 0;
  private size = 0;

  constructor(capacityInSamples: number) {
    if (!Number.isInteger(capacityInSamples) || capacityInSamples <= 0) {
      throw new RangeError("capacityInSamples must be a positive integer");
    }
    this.capacity = capacityInSamples;
    this.data = new Float32Array(capacityInSamples);
  }

  get availableSamples(): number {
    return this.size;
  }

  /** A write longer than `capacity` keeps only its last `capacity` samples. */
  write(samples: Float32Array): void {
    for (let i = 0; i < samples.length; i++) {
      this.data[this.writeIndex] = samples[i];
      this.writeIndex = (this.writeIndex + 1) % this.capacity;
      if (this.size < this.capacity) {
        this.size++;
      } else {
        // Full: the slot just written held the oldest sample, so the read cursor steps past it.
        this.readIndex = (this.readIndex + 1) % this.capacity;
      }
    }
  }

  /** Returns a contiguous copy (safe to transfer); a short or empty read means "not enough audio yet", not an error. */
  read(count: number): Float32Array {
    const n = Math.min(count, this.size);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = this.data[(this.readIndex + i) % this.capacity];
    }
    this.readIndex = (this.readIndex + n) % this.capacity;
    this.size -= n;
    return out;
  }

  readAvailable(): Float32Array {
    return this.read(this.size);
  }
}
