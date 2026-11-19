/**
 * Seeded PRNG (mulberry32) and sampling helpers: deterministic, seedable, zero dependencies.
 */

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Mulberry32 {
  private readonly rng: Rng;

  constructor(seed: number) {
    this.rng = mulberry32(seed);
  }

  /** Generates a floating point number in [0, 1). */
  next(): number {
    return this.rng();
  }

  /** Generates an integer in [min, max] inclusive. */
  nextInt(min: number, max: number): number {
    return Math.floor(this.next() * (max - min + 1)) + min;
  }

  /** Randomly shuffles an array (returns a shuffled copy) using Fisher-Yates. */
  shuffle<T>(array: T[]): T[] {
    const copy = [...array];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      const temp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = temp;
    }
    return copy;
  }

  /** Samples k distinct elements without replacement. */
  sample<T>(array: T[], k: number): T[] {
    if (k >= array.length) return this.shuffle(array);
    const shuffled = this.shuffle(array);
    return shuffled.slice(0, k);
  }

  /** Picks a random element from an array. */
  choice<T>(array: T[]): T {
    if (array.length === 0) throw new Error('Cannot choice from empty array');
    const idx = Math.floor(this.next() * array.length);
    return array[idx]!;
  }
}
