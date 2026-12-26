// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception
//
// Copyright 2026 Neaera Consulting LLC
//
// Licensed under the Apache License, Version 2.0 (the "License") with the LLVM Exceptions; you may
// not use this file except in compliance with them.  You may obtain a copy of the License at
//
//   http://www.apache.org/licenses/LICENSE-2.0
//
// and the exceptions are in the LICENSE file of this runtime and at
// https://spdx.org/licenses/LLVM-exception.html.
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is
// distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
// implied.  See the License for the specific language governing permissions and limitations under the
// License.

const INITIAL_BYTES = 32;
const TWO_32 = 2 ** 32;

/**
 * Appendable bit buffer over a byte array, with the bits in the order they have on the wire: the
 * first bit is the most significant bit of the first byte.  Bits are appended at the end and
 * consumed from the start.  Consuming moves a position and copies nothing: the buffer that
 * consume returns is a view of the same array.
 */
export class BitBuffer {
  private data: Uint8Array;
  // Index in data of the first bit that hasn't been consumed, and of the bit after the last
  private start: number;
  private end: number;
  // A view shares its array, and copies its bits before it is appended to
  private view: boolean;
  // Whether a view of the array has been handed out, so that the array can't be reused
  private lent = false;

  /**
   * Whether the buffer is for DER, which its views inherit: what is read from it has to be in
   * the one form that DER allows, and the items of a SET OF are written to it in the order of DER.
   */
  strict = false;

  constructor(data?: Uint8Array, start = 0, end = 0, view = false) {
    this.data = data ?? new Uint8Array(INITIAL_BYTES);
    this.start = start;
    this.end = end;
    this.view = view;
  }

  /** A buffer to read the array from.  It shares the array, which it doesn't change. */
  static wrap(bytes: Uint8Array): BitBuffer {
    return new BitBuffer(bytes, 0, bytes.length * 8, true);
  }

  get length(): number {
    return this.end - this.start;
  }

  get isEmpty(): boolean {
    return this.length === 0;
  }

  // Room for more bits at the end, in an array of its own
  private ensureWritable(moreBits: number): void {
    if (this.view) {
      const length = this.length;
      const bytes = this.toByteArray();
      this.data = new Uint8Array(Math.max(INITIAL_BYTES, (length + moreBits + 7) >>> 3));
      this.data.set(bytes);
      this.start = 0;
      this.end = length;
      this.view = false;
      this.lent = false;
    }
    const needed = Math.ceil((this.end + moreBits) / 8);
    if (needed > this.data.length) {
      const larger = new Uint8Array(Math.max(needed, this.data.length * 2));
      larger.set(this.data);
      this.data = larger;
    }
  }

  // Appends up to 32 bits of a number from 0 to 2^32 - 1
  private appendSmall(value: number, numberOfBits: number): void {
    let remaining = numberOfBits;
    while (remaining > 0) {
      const free = 8 - (this.end & 7);
      const count = Math.min(free, remaining);
      const bits = Math.floor(value / 2 ** (remaining - count)) & ((1 << count) - 1);
      const at = this.end >>> 3;
      this.data[at] = this.data[at]! | (bits << (free - count));
      this.end += count;
      remaining -= count;
    }
  }

  /**
   * Appends a value: the least significant bits of a number, the most significant of them first,
   * a bit, the last bits of an array (all of them by default), or the bits of another buffer.
   */
  append(value: number | bigint | boolean | Uint8Array | BitBuffer, numberOfBits?: number): void {
    if (typeof value === "boolean") {
      this.append(value ? 1 : 0, 1);
      return;
    }
    if (value instanceof BitBuffer) {
      this.appendBuffer(value);
      return;
    }
    if (value instanceof Uint8Array) {
      this.appendBytes(value, numberOfBits ?? value.length * 8);
      return;
    }
    const n = numberOfBits ?? 0;
    if (!(n >= 0 && n <= 64)) {
      throw new RangeError(`numberOfBits is ${n}, it has to be from 0 to 64`);
    }
    this.ensureWritable(n);
    if (typeof value === "number" && n <= 32 && value >= 0 && value < TWO_32) {
      this.appendSmall(value, n);
      return;
    }
    const big = BigInt.asUintN(n, typeof value === "bigint" ? value : BigInt(value));
    let remaining = n;
    while (remaining > 0) {
      const count = Math.min(32, remaining);
      const shift = BigInt(remaining - count);
      this.appendSmall(Number((big >> shift) & ((1n << BigInt(count)) - 1n)), count);
      remaining -= count;
    }
  }

  // Appends the last bits of the array
  private appendBytes(value: Uint8Array, numberOfBits: number): void {
    const arrayBits = value.length * 8;
    if (!(numberOfBits >= 0 && numberOfBits <= arrayBits)) {
      throw new RangeError(`numberOfBits is ${numberOfBits} but there are ${arrayBits} in the array`);
    }
    this.ensureWritable(numberOfBits);
    let from = arrayBits - numberOfBits;
    if ((this.end & 7) === 0 && (from & 7) === 0) {
      // Whole octets onto an octet boundary
      this.data.set(value.subarray(from >>> 3), this.end >>> 3);
      this.end += numberOfBits;
      return;
    }
    let remaining = numberOfBits;
    while (remaining > 0) {
      const count = Math.min(remaining, 32);
      this.appendSmall(read(value, from, count), count);
      from += count;
      remaining -= count;
    }
  }

  // Appends the bits of the other buffer, which keeps them
  private appendBuffer(other: BitBuffer): void {
    this.ensureWritable(other.length);
    let from = other.start;
    let remaining = other.length;
    while (remaining > 0) {
      const count = Math.min(remaining, 32);
      this.appendSmall(read(other.data, from, count), count);
      from += count;
      remaining -= count;
    }
  }

  /** Whether the bit is set.  A bit past the end isn't. */
  get(index: number): boolean {
    if (index < 0) {
      throw new RangeError(`bitIndex < 0: ${index}`);
    }
    if (index >= this.length) {
      return false;
    }
    const at = this.start + index;
    return (this.data[at >>> 3]! & (0x80 >>> (at & 7))) !== 0;
  }

  binaryString(): string {
    let text = "";
    for (let i = 0; i < this.length; i++) {
      text += this.get(i) ? "1" : "0";
    }
    return text;
  }

  toString(): string {
    return this.binaryString();
  }

  /** The bits in whole bytes, the rest of the last byte zero. */
  toByteArray(): Uint8Array {
    return this.bytes(this.start, this.length);
  }

  private bytes(from: number, numberOfBits: number): Uint8Array {
    const count = (numberOfBits + 7) >>> 3;
    if ((from & 7) === 0) {
      const bytes = this.data.slice(from >>> 3, (from >>> 3) + count);
      // The bits after the last one may belong to the buffer this is a view of
      const partial = numberOfBits & 7;
      if (partial !== 0) {
        bytes[count - 1] = bytes[count - 1]! & (0xff << (8 - partial));
      }
      return bytes;
    }
    const bytes = new Uint8Array(count);
    let at = from;
    let remaining = numberOfBits;
    for (let i = 0; i < count; i++) {
      const bits = Math.min(8, remaining);
      bytes[i] = read(this.data, at, bits) << (8 - bits);
      at += bits;
      remaining -= bits;
    }
    return bytes;
  }

  hexString(): string {
    return toHex(this.toByteArray());
  }

  /**
   * All that is left, which has to be whole octets: the contents of a string with an open type of no known
   * type.
   */
  consumeContents(): BitBuffer {
    if ((this.length & 7) !== 0) {
      throw new RangeError(`A string that contains an open type has ${this.length} bits, not whole octets`);
    }
    return this.consume(this.length);
  }

  private need(numberOfBits: number): void {
    if (!(numberOfBits >= 0 && numberOfBits <= this.length)) {
      throw new RangeError(`There are ${this.length} bits and ${numberOfBits} are needed`);
    }
  }

  /** The first bits as a buffer of their own, which are removed from this one. */
  consume(numberOfBits: number): BitBuffer {
    this.need(numberOfBits);
    const head = new BitBuffer(this.data, this.start, this.start + numberOfBits, true);
    head.strict = this.strict;
    this.start += numberOfBits;
    this.lent = true;
    return head;
  }

  /**
   * Reads past the bits before the next octet, for the fields that aligned PER has at an octet.
   * The array of a view is that of the buffer it was taken from, so the octets are those of the
   * array.
   */
  skipToOctet(): void {
    const padding = -this.start & 7;
    this.need(padding);
    this.start += padding;
  }

  /** Appends zero bits up to the next octet, for aligned PER. */
  padToOctet(): void {
    this.append(0, -this.end & 7);
  }

  /** An octet that starts a number of octets after the first bit.  Nothing is removed. */
  peekOctet(index: number): number {
    if (!(index >= 0 && (index + 1) * 8 <= this.length)) {
      throw new RangeError(`There are ${this.length} bits and octet ${index} is needed`);
    }
    return read(this.data, this.start + index * 8, 8);
  }

  consumeBit(): boolean {
    this.need(1);
    const bit = (this.data[this.start >>> 3]! & (0x80 >>> (this.start & 7))) !== 0;
    this.start++;
    return bit;
  }

  /** The first bits as a number, the last of them the least significant.  They are removed. */
  consumeLong(numberOfBits: number): number {
    if (numberOfBits > 53) {
      throw new RangeError(`numberOfBits > 53: ${numberOfBits}, which a number doesn't hold`);
    }
    this.need(numberOfBits);
    let value = 0;
    let remaining = numberOfBits;
    while (remaining > 0) {
      const count = Math.min(32, remaining);
      value = value * 2 ** count + read(this.data, this.start, count);
      this.start += count;
      remaining -= count;
    }
    return value;
  }

  /** The first bits, up to 64, as a number that isn't negative.  They are removed. */
  consumeBig(numberOfBits: number): bigint {
    if (numberOfBits > 64) {
      throw new RangeError(`numberOfBits > 64: ${numberOfBits}`);
    }
    this.need(numberOfBits);
    let value = 0n;
    let remaining = numberOfBits;
    while (remaining > 0) {
      const count = Math.min(32, remaining);
      value = (value << BigInt(count)) | BigInt(read(this.data, this.start, count));
      this.start += count;
      remaining -= count;
    }
    return value;
  }

  consumeBytes(numberOfBytes: number): Uint8Array {
    if (!(numberOfBytes >= 0 && Number.isSafeInteger(numberOfBytes * 8))) {
      throw new RangeError(`numberOfBytes is ${numberOfBytes}`);
    }
    const numberOfBits = numberOfBytes * 8;
    this.need(numberOfBits);
    const bytes = this.bytes(this.start, numberOfBits);
    this.start += numberOfBits;
    return bytes;
  }

  clear(): void {
    if (this.view || this.lent) {
      this.data = new Uint8Array(INITIAL_BYTES);
      this.view = false;
      this.lent = false;
    } else {
      this.data.fill(0, 0, (this.end + 7) >>> 3);
    }
    this.start = 0;
    this.end = 0;
  }
}

// Up to 32 bits of an array as a number, the first bit the most significant
function read(array: Uint8Array, position: number, numberOfBits: number): number {
  let result = 0;
  let at = position;
  let remaining = numberOfBits;
  while (remaining > 0) {
    const available = 8 - (at & 7);
    const count = Math.min(available, remaining);
    const bits = (array[at >>> 3]! >>> (available - count)) & ((1 << count) - 1);
    result = result * 2 ** count + bits;
    at += count;
    remaining -= count;
  }
  return result;
}

const HEX = "0123456789ABCDEF";

/** The octets as hex, in capitals. */
export function toHex(octets: Uint8Array): string {
  let text = "";
  for (const octet of octets) {
    text += HEX[octet >>> 4]! + HEX[octet & 0xf]!;
  }
  return text;
}

/** The octets that hex text is. */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new RangeError(`Hex text has an odd number of digits: ${hex}`);
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    const high = parseInt(hex[i * 2]!, 16);
    const low = parseInt(hex[i * 2 + 1]!, 16);
    if (Number.isNaN(high) || Number.isNaN(low)) {
      throw new RangeError(`Not hex text: ${hex}`);
    }
    bytes[i] = (high << 4) | low;
  }
  return bytes;
}

/**
 * The order of the items of a SET OF in PER and OER: that of their encodings, each written alone,
 * compared as octets with zero bits and zero octets after the shorter one (X.691 22.1, X.696 31.8).
 * Items with the same encoding keep their order.
 */
export class SetOfOrder {
  private readonly keys: Uint8Array[] = [];

  /** Adds the encoding of the next item. */
  add(key: BitBuffer): void {
    this.keys.push(key.toByteArray());
  }

  /** The indexes of the items in the order they are written in. */
  indexes(): number[] {
    return this.keys.map((_, i) => i).sort((a, b) => compareKeys(this.keys[a]!, this.keys[b]!) || a - b);
  }
}

function compareKeys(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}
