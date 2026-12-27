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

import { BitBuffer, hexToBytes, toHex } from "./bit-buffer.ts";
import { Asn1Real, Reals } from "./reals.ts";
import { TimePer } from "./times.ts";
import { UperRuntime, appendWide, bitLength, consumeWide } from "./uper.ts";
import { BigBounds, BitString, Bounds, ObjectIdentifiers, Octets, fromUtf8, item, known, safeNumber, unsupported, utf8, wholeNumber } from "./values.ts";

/** What reads and writes the values of a type in aligned PER: the generated codec of the type. */
export interface AperType<T> {
  decodeAper(bits: BitBuffer): T;
  encodeAper(bits: BitBuffer, value: T): void;
}

/** Aligned PER (X.691, the ALIGNED variant) with the generated codec of a type. */
export const Aper = {
  decode<T>(type: AperType<T>, bytes: Uint8Array): T {
    return type.decodeAper(BitBuffer.wrap(bytes));
  },

  encode<T>(type: AperType<T>, value: T): Uint8Array {
    const bits = new BitBuffer();
    type.encodeAper(bits, value);
    const bytes = bits.toByteArray();
    // An encoding with no bits is a single zero octet (X.691 11.1)
    return bytes.length === 0 ? new Uint8Array(1) : bytes;
  },

  decodeHex<T>(type: AperType<T>, hex: string): T {
    return Aper.decode(type, hexToBytes(hex));
  },

  encodeHex<T>(type: AperType<T>, value: T): string {
    return toHex(Aper.encode(type, value));
  },
};

const SIXTEEN_K = UperRuntime.SIXTEEN_K;
const SIXTY_FOUR_K = UperRuntime.SIXTY_FOUR_K;
const ANY_SIZE = new Bounds(null, null);

function require(condition: boolean, message: () => string): asserts condition {
  if (!condition) throw new RangeError(message());
}

// The octets that hold a number from 0 to the difference, at least one
function octetsOf(difference: bigint): number {
  return Math.max(1, Math.ceil(bitLength(difference) / 8));
}

// Whether every value of the root has the size, which is then not sent
function fixed(size: Bounds): boolean {
  const max = size.max;
  return max !== null && max === size.min && max < SIXTY_FOUR_K;
}

// The size that a length is read with: that of the root, or none when the extension bit, which is
// read here, says that the value is outside it
function rooted(bits: BitBuffer, size: Bounds): Bounds {
  if (!size.extensible) return size;
  if (bits.consumeBit()) return ANY_SIZE;
  return new Bounds(size.min, size.max);
}

/**
 * Appends the extension bit of an extensible size, and the length unless the root has one size
 * and the value is of it.
 *
 * @return Whether the length was written
 */
function appendSize(bits: BitBuffer, length: number, size: Bounds): boolean {
  if (size.contains(length) && fixed(size)) {
    if (size.extensible) {
      bits.append(false);
    }
    return false;
  }
  AperRuntime.appendLength(bits, length, size);
  return true;
}

// The length that is read, and whether the field after it begins at an octet
function consumeSize(bits: BitBuffer, size: Bounds, unaligned: number, more: (root: Bounds) => boolean): number {
  const root = rooted(bits, size);
  let length: number;
  if (fixed(root)) {
    length = root.max!;
    if (length > unaligned) {
      bits.skipToOctet();
    }
  } else {
    length = AperRuntime.consumeLength(bits, root);
    if (length > 0 && more(root)) {
      bits.skipToOctet();
    }
  }
  return length;
}

// The items of a string, which is read with its length and may come in fragments
function consumeItems(bits: BitBuffer, size: Bounds, unitBits: number, unaligned: number,
                      more: (root: Bounds) => boolean): BitBuffer {
  const root = rooted(bits, size);
  let length: number;
  if (fixed(root)) {
    length = root.max!;
    if (length > unaligned) {
      bits.skipToOctet();
    }
  } else {
    length = AperRuntime.consumeFragmentedLength(bits, root);
    if (AperRuntime.fragments(length, root)) {
      return AperRuntime.consumeFragments(bits, length, unitBits);
    }
    if (length > 0 && more(root)) {
      bits.skipToOctet();
    }
  }
  return bits.consume(length * unitBits);
}

// X.691 11.5.7 for a difference of the bounds and an offset from the lower one, of any size
function appendConstrained(bits: BitBuffer, offset: bigint, difference: bigint): void {
  if (difference < 255n) {
    appendWide(bits, offset, bitLength(difference));
  } else if (difference === 255n) {
    bits.padToOctet();
    bits.append(Number(offset), 8);
  } else if (difference < BigInt(SIXTY_FOUR_K)) {
    bits.padToOctet();
    bits.append(Number(offset), 16);
  } else {
    AperRuntime.appendWideWholeNumber(bits, offset, octetsOf(difference));
  }
}

function consumeConstrained(bits: BitBuffer, difference: bigint): bigint {
  if (difference < 255n) {
    return consumeWide(bits, bitLength(difference));
  }
  if (difference === 255n) {
    bits.skipToOctet();
    return BigInt(bits.consumeLong(8));
  }
  if (difference < BigInt(SIXTY_FOUR_K)) {
    bits.skipToOctet();
    return BigInt(bits.consumeLong(16));
  }
  const count = bits.consumeLong(bitLength(BigInt(octetsOf(difference) - 1))) + 1;
  bits.skipToOctet();
  return consumeWide(bits, count * 8);
}

/**
 * What generated aligned PER codecs call: the steps that are the same for every type.  They have
 * the names of those of the unaligned variant in UperRuntime, and differ in the fields that begin
 * at an octet.
 */
export const AperRuntime = {
  SIXTEEN_K,
  SIXTY_FOUR_K,

  // X.691 11.6: past 63 a semi-constrained number, at an octet
  appendNormallySmallWholeNumber(bits: BitBuffer, number: number): void {
    if (number < 64) {
      UperRuntime.appendNormallySmallWholeNumber(bits, number);
    } else {
      bits.append(1, 1);
      AperRuntime.appendSemiConstrainedWholeNumber(bits, number, 0);
    }
  },

  consumeNormallySmallWholeNumber(bits: BitBuffer): number {
    return bits.consumeBit() ? AperRuntime.consumeSemiConstrainedWholeNumber(bits, 0) : bits.consumeLong(6);
  },

  // X.691 11.9.3.4: past 64 an unconstrained length, at an octet
  appendNormallySmallLength(bits: BitBuffer, length: number): void {
    if (length <= 64) {
      UperRuntime.appendNormallySmallLength(bits, length);
    } else {
      bits.append(1, 1);
      AperRuntime.appendLengthDeterminant(bits, length);
    }
  },

  consumeNormallySmallLength(bits: BitBuffer): number {
    return bits.consumeBit() ? AperRuntime.consumeLengthDeterminant(bits) : bits.consumeLong(6) + 1;
  },

  // X.691 11.9.3.6 and 11.9.3.7: at an octet
  appendLengthDeterminant(bits: BitBuffer, length: number): void {
    bits.padToOctet();
    UperRuntime.appendLengthDeterminant(bits, length);
  },

  consumeLengthDeterminant(bits: BitBuffer): number {
    bits.skipToOctet();
    return UperRuntime.consumeLengthDeterminant(bits);
  },

  appendFragmentLength(bits: BitBuffer, remaining: number): number {
    bits.padToOctet();
    return UperRuntime.appendFragmentLength(bits, remaining);
  },

  consumeFragmentLength(bits: BitBuffer): number {
    bits.skipToOctet();
    return UperRuntime.consumeFragmentLength(bits);
  },

  fragments(length: number, size: Bounds): boolean {
    return UperRuntime.fragments(length, size);
  },

  appendFragmentedLength(bits: BitBuffer, length: number, size: Bounds): void {
    if (!AperRuntime.fragments(length, size)) {
      AperRuntime.appendLength(bits, length, size);
      return;
    }
    UperRuntime.appendFragmentedSize(bits, length, size);
    AperRuntime.appendFragmentLength(bits, length);
  },

  appendFragment(bits: BitBuffer, written: number, total: number): void {
    if (total >= SIXTEEN_K && UperRuntime.fragmentEnds(written, total)) {
      AperRuntime.appendFragmentLength(bits, total - written);
    }
  },

  consumeFragmentedLength(bits: BitBuffer, size: Bounds): number {
    if (size.extensible && bits.consumeBit()) {
      return AperRuntime.consumeFragmentLength(bits);
    }
    const max = size.max;
    if (max !== null && max < SIXTY_FOUR_K) {
      return AperRuntime.consumeConstrainedWholeNumber(bits, size.min ?? 0, max);
    }
    return AperRuntime.consumeFragmentLength(bits);
  },

  consumeFragment(bits: BitBuffer, read: number, count: number): number {
    return read === count && count % SIXTEEN_K === 0 ? AperRuntime.consumeFragmentLength(bits) : 0;
  },

  appendFragments(bits: BitBuffer, size: Bounds, content: BitBuffer, count: number, unitBits: number): void {
    UperRuntime.appendFragmentedSize(bits, count, size);
    let sent = 0;
    let fragment: number;
    do {
      fragment = AperRuntime.appendFragmentLength(bits, count - sent);
      bits.append(content.consume(fragment * unitBits));
      sent += fragment;
    } while (fragment >= SIXTEEN_K);
  },

  consumeFragments(bits: BitBuffer, first: number, unitBits: number): BitBuffer {
    const content = new BitBuffer();
    let fragment = first;
    for (;;) {
      content.append(bits.consume(fragment * unitBits));
      if (fragment < SIXTEEN_K) {
        return content;
      }
      fragment = AperRuntime.consumeFragmentLength(bits);
    }
  },

  /** X.691 11.5.7: a bit-field up to 255, an octet for 256, two octets up to 64K, else the fewest octets after their number. */
  appendConstrainedWholeNumber(bits: BitBuffer, number: number, min: number, max: number): void {
    appendConstrained(bits, BigInt(number) - BigInt(min), BigInt(max) - BigInt(min));
  },

  consumeConstrainedWholeNumber(bits: BitBuffer, min: number, max: number): number {
    return Number(consumeConstrained(bits, BigInt(max) - BigInt(min))) + min;
  },

  /**
   * X.691 11.5.7.4 and 13.2.6 a: a number of a range of more than 64K, in the fewest octets after
   * their number, which is a constrained whole number from 1.
   *
   * @param octets The octets that hold the difference of the bounds
   */
  appendWideWholeNumber(bits: BitBuffer, offset: number | bigint, octets: number): void {
    const count = octetsOf(BigInt(offset));
    bits.append(count - 1, bitLength(BigInt(octets - 1)));
    bits.padToOctet();
    appendWide(bits, BigInt(offset), count * 8);
  },

  consumeWideWholeNumber(bits: BitBuffer, min: number, octets: number): number {
    return safeNumber(AperRuntime.consumeBigWideWholeNumber(bits, BigInt(min), octets), "A number");
  },

  consumeBigWideWholeNumber(bits: BitBuffer, min: bigint, octets: number): bigint {
    const count = bits.consumeLong(bitLength(BigInt(octets - 1))) + 1;
    bits.skipToOctet();
    return consumeWide(bits, count * 8) + min;
  },

  appendLength(bits: BitBuffer, length: number, size: Bounds): void {
    if (size.extensible) {
      const inRoot = size.contains(length);
      bits.append(!inRoot);
      if (!inRoot) {
        AperRuntime.appendLengthDeterminant(bits, length);
        return;
      }
    } else {
      require(size.contains(length), () => `size ${length} is not in (${size.min ?? 0}..${size.max ?? "MAX"})`);
    }
    const max = size.max;
    if (max !== null && max < SIXTY_FOUR_K) {
      AperRuntime.appendConstrainedWholeNumber(bits, length, size.min ?? 0, max);
    } else {
      AperRuntime.appendLengthDeterminant(bits, length);
    }
  },

  consumeLength(bits: BitBuffer, size: Bounds): number {
    if (size.extensible && bits.consumeBit()) {
      return AperRuntime.consumeLengthDeterminant(bits);
    }
    const max = size.max;
    if (max !== null && max < SIXTY_FOUR_K) {
      return AperRuntime.consumeConstrainedWholeNumber(bits, size.min ?? 0, max);
    }
    return AperRuntime.consumeLengthDeterminant(bits);
  },

  // X.691 11.8: length in octets, then two's complement in the fewest octets
  appendUnconstrainedWholeNumber(bits: BitBuffer, number: number | bigint): void {
    const octets = Octets.signed(number);
    AperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  consumeUnconstrainedWholeNumber(bits: BitBuffer): number {
    return safeNumber(AperRuntime.consumeBigUnconstrained(bits), "A number");
  },

  consumeBigUnconstrained(bits: BitBuffer): bigint {
    return Octets.signedValue(wholeNumber(AperRuntime.consumeOctets(bits, AperRuntime.consumeLengthDeterminant(bits))));
  },

  // X.691 11.7: length in octets, then the offset from the lower bound in the fewest octets
  appendSemiConstrainedWholeNumber(bits: BitBuffer, number: number | bigint, min: number | bigint): void {
    const octets = Octets.unsigned(BigInt(number) - BigInt(min));
    AperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  consumeSemiConstrainedWholeNumber(bits: BitBuffer, min: number): number {
    return safeNumber(AperRuntime.consumeBigSemiConstrained(bits, BigInt(min)), "A number");
  },

  consumeBigSemiConstrained(bits: BitBuffer, min: bigint): bigint {
    return Octets.unsignedValue(wholeNumber(AperRuntime.consumeOctets(bits, AperRuntime.consumeLengthDeterminant(bits)))) + min;
  },

  consumeOctets(bits: BitBuffer, count: number): Uint8Array {
    return bits.consumeBytes(count);
  },

  appendOpenType(bits: BitBuffer, content: BitBuffer): void {
    let octets = content.toByteArray();
    if (octets.length === 0) {
      octets = new Uint8Array(1);
    }
    if (octets.length >= SIXTEEN_K) {
      AperRuntime.appendFragments(bits, ANY_SIZE, BitBuffer.wrap(octets), octets.length, 8);
      return;
    }
    AperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  consumeOpenType(bits: BitBuffer): BitBuffer {
    const length = AperRuntime.consumeFragmentLength(bits);
    return length < SIXTEEN_K ? bits.consume(length * 8) : AperRuntime.consumeFragments(bits, length, 8);
  },

  /**
   * A BIT STRING that contains a value (X.682 11): the octets of its encoding, at least one, after their number
   * of bits (X.691 11.1.3.1).
   */
  appendContainedBits(bits: BitBuffer, content: BitBuffer): void {
    let octets = content.toByteArray();
    if (octets.length === 0) {
      octets = new Uint8Array(1);
    }
    AperRuntime.appendFragments(bits, ANY_SIZE, BitBuffer.wrap(octets), octets.length * 8, 1);
  },

  /** The bits of a BIT STRING that contains a value, as a buffer to read the value from. */
  consumeContainedBits(bits: BitBuffer): BitBuffer {
    const length = AperRuntime.consumeFragmentLength(bits);
    return length < SIXTEEN_K ? bits.consume(length) : AperRuntime.consumeFragments(bits, length, 1);
  },

  // X.691 clause 13, for an INTEGER held as a number
  appendInteger(bits: BitBuffer, number: number, range: Bounds, type: string): void {
    if (range.extensible) {
      const inRoot = range.contains(number);
      bits.append(!inRoot);
      if (!inRoot) {
        AperRuntime.appendUnconstrainedWholeNumber(bits, number);
        return;
      }
    } else {
      require(range.contains(number), () => `${type} value ${number} is not in (${range.min ?? "MIN"}..${range.max ?? "MAX"})`);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) {
      AperRuntime.appendUnconstrainedWholeNumber(bits, number);
    } else if (max === null) {
      AperRuntime.appendSemiConstrainedWholeNumber(bits, number, min);
    } else {
      AperRuntime.appendConstrainedWholeNumber(bits, number, min, max);
    }
  },

  consumeInteger(bits: BitBuffer, range: Bounds): number {
    if (range.extensible && bits.consumeBit()) {
      return AperRuntime.consumeUnconstrainedWholeNumber(bits);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) return AperRuntime.consumeUnconstrainedWholeNumber(bits);
    if (max === null) return AperRuntime.consumeSemiConstrainedWholeNumber(bits, min);
    return AperRuntime.consumeConstrainedWholeNumber(bits, min, max);
  },

  // X.691 clause 13, for an INTEGER held as a bigint
  appendBigInteger(bits: BitBuffer, number: bigint, range: BigBounds, type: string): void {
    if (range.extensible) {
      const inRoot = range.contains(number);
      bits.append(!inRoot);
      if (!inRoot) {
        AperRuntime.appendUnconstrainedWholeNumber(bits, number);
        return;
      }
    } else {
      require(range.contains(number), () => `${type} value ${number} is not in (${range.min ?? "MIN"}..${range.max ?? "MAX"})`);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) {
      AperRuntime.appendUnconstrainedWholeNumber(bits, number);
    } else if (max === null) {
      AperRuntime.appendSemiConstrainedWholeNumber(bits, number, min);
    } else {
      appendConstrained(bits, number - min, max - min);
    }
  },

  consumeBigInteger(bits: BitBuffer, range: BigBounds): bigint {
    if (range.extensible && bits.consumeBit()) {
      return AperRuntime.consumeBigUnconstrained(bits);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) return AperRuntime.consumeBigUnconstrained(bits);
    if (max === null) return AperRuntime.consumeBigSemiConstrained(bits, min);
    return consumeConstrained(bits, max - min) + min;
  },

  item,

  known,

  // X.691 clause 17: an OCTET STRING of a fixed size of up to two octets is where it falls
  appendOctets(bits: BitBuffer, value: Uint8Array, size: Bounds): void {
    const length = value.length;
    if (AperRuntime.fragments(length, size)) {
      AperRuntime.appendFragments(bits, size, BitBuffer.wrap(value), length, 8);
      return;
    }
    if (appendSize(bits, length, size) ? length > 0 : length > 2) {
      bits.padToOctet();
    }
    bits.append(value);
  },

  consumeOctetString(bits: BitBuffer, size: Bounds): Uint8Array {
    return consumeItems(bits, size, 8, 2, () => true).toByteArray();
  },

  // X.691 clause 16: a BIT STRING of a fixed size of up to sixteen bits is where it falls
  consumeBitString(bits: BitBuffer, size: Bounds): BitString {
    const content = consumeItems(bits, size, 1, 16, () => true);
    return new BitString(content.toByteArray(), content.length);
  },

  appendBitString(bits: BitBuffer, value: BitString, size: Bounds, named: boolean): void {
    const min = size.min ?? 0;
    let length = value.size;
    if (named) {
      while (length > min && !value.get(length - 1)) {
        length--;
      }
    }
    if (length < min) {
      length = min;
    }
    const octets = value.resized(length).toByteArray();
    if (AperRuntime.fragments(length, size)) {
      AperRuntime.appendFragments(bits, size, BitBuffer.wrap(octets).consume(length), length, 1);
      return;
    }
    if (appendSize(bits, length, size) ? length > 0 : length > 16) {
      bits.padToOctet();
    }
    bits.append(BitBuffer.wrap(octets).consume(length));
  },

  unsupported,

  consumeUtf8(bits: BitBuffer): string {
    return fromUtf8(AperRuntime.consumeOpenType(bits).toByteArray());
  },

  appendUtf8(bits: BitBuffer, text: string): void {
    const octets = utf8(text);
    if (octets.length >= SIXTEEN_K) {
      AperRuntime.appendFragments(bits, ANY_SIZE, BitBuffer.wrap(octets), octets.length, 8);
      return;
    }
    AperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  /**
   * A string of a known-multiplier type (X.691 30.5).  One of a fixed size begins at an octet if it
   * has more than 16 bits (30.5.6), and one with a length if it may have 16 bits or more (30.5.7).
   */
  consumeKnownMultiplier(bits: BitBuffer, size: Bounds, bitsPerCharacter: number, permitted: string | null): string {
    if (bitsPerCharacter === 0) {
      return UperRuntime.consumeCharacters(bits, consumeSize(bits, size, Number.MAX_SAFE_INTEGER, () => false), 0,
        permitted);
    }
    const content = consumeItems(bits, size, bitsPerCharacter, Math.floor(16 / bitsPerCharacter), (root) => {
      const max = root.max;
      return max === null || max * bitsPerCharacter >= 16;
    });
    return UperRuntime.consumeCharacters(content, content.length / bitsPerCharacter, bitsPerCharacter, permitted);
  },

  appendKnownMultiplier(bits: BitBuffer, text: string, size: Bounds, bitsPerCharacter: number, permitted: string | null,
                        numbered: boolean, type: string): void {
    const length = UperRuntime.characters(text, bitsPerCharacter, permitted).length;
    const max = size.max;
    if (AperRuntime.fragments(length, size) && bitsPerCharacter > 0) {
      const content = new BitBuffer();
      UperRuntime.appendCharacters(content, text, bitsPerCharacter, permitted, numbered, type);
      AperRuntime.appendFragments(bits, size, content, length, bitsPerCharacter);
      return;
    }
    if (!appendSize(bits, length, size)) {
      if (length * bitsPerCharacter > 16) {
        bits.padToOctet();
      }
    } else if (length > 0 && (!size.contains(length) || max === null || max * bitsPerCharacter >= 16)) {
      bits.padToOctet();
    }
    UperRuntime.appendCharacters(bits, text, bitsPerCharacter, permitted, numbered, type);
  },

  consumeObjectIdentifier(bits: BitBuffer, relative: boolean): string {
    return ObjectIdentifiers.text(
      AperRuntime.consumeOctets(bits, AperRuntime.consumeLengthDeterminant(bits)), relative);
  },

  appendObjectIdentifier(bits: BitBuffer, arcs: string, relative: boolean): void {
    const octets = ObjectIdentifiers.octets(arcs, relative);
    AperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  /** REAL (X.691 clause 15): a length, then the contents octets of DER (Reals). */
  /**
   * TIME or a useful time type (X.691 32, ALIGNED): as the type of the row main of Table 2, with date and
   * time the rows of its date and time, or with main 0 as MIXED-ENCODING (32.11).  digits is the
   * number of digits of the fraction of a time with one.
   */
  consumeTime(bits: BitBuffer, main: number, date: number, time: number, digits: number, type: string): string {
    return new TimePer(AperRuntime).consume(bits, main, date, time, digits, type);
  },

  appendTime(bits: BitBuffer, value: string, main: number, date: number, time: number, digits: number, type: string): void {
    new TimePer(AperRuntime).append(bits, value, main, date, time, digits, type);
  },

  consumeReal(bits: BitBuffer): Asn1Real {
    return Reals.value(AperRuntime.consumeOctets(bits, AperRuntime.consumeLengthDeterminant(bits)));
  },

  appendReal(bits: BitBuffer, value: Asn1Real): void {
    const octets = Reals.octets(value);
    AperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  skipAdditions(bits: BitBuffer, bitmap?: BitBuffer, from?: number, count?: number): void {
    if (bitmap === undefined) {
      const all = AperRuntime.consumeNormallySmallLength(bits);
      AperRuntime.skipAdditions(bits, bits.consume(all), 0, all);
      return;
    }
    for (let i = from ?? 0; i < (count ?? 0); i++) {
      if (bitmap.get(i)) {
        AperRuntime.consumeOpenType(bits);
      }
    }
  },
};
