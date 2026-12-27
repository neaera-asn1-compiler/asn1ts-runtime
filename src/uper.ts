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
import { BigBounds, BitString, Bounds, ObjectIdentifiers, Octets, fromUtf8, item, known, safeNumber, ucsCharacter, unsupported, utf8, wholeNumber } from "./values.ts";

/** What reads and writes the values of a type in UPER: the generated codec of the type. */
export interface UperType<T> {
  decodeUper(bits: BitBuffer): T;
  encodeUper(bits: BitBuffer, value: T): void;
}

/** UPER (X.691, unaligned) with the generated codec of a type. */
export const Uper = {
  decode<T>(type: UperType<T>, bytes: Uint8Array): T {
    return type.decodeUper(BitBuffer.wrap(bytes));
  },

  encode<T>(type: UperType<T>, value: T): Uint8Array {
    const bits = new BitBuffer();
    type.encodeUper(bits, value);
    const bytes = bits.toByteArray();
    // An encoding with no bits is a single zero octet (X.691 11.1)
    return bytes.length === 0 ? new Uint8Array(1) : bytes;
  },

  decodeHex<T>(type: UperType<T>, hex: string): T {
    return Uper.decode(type, hexToBytes(hex));
  },

  encodeHex<T>(type: UperType<T>, value: T): string {
    return toHex(Uper.encode(type, value));
  },
};

const ONE_K = 1024;
const SIXTEEN_K = 16 * ONE_K;
const SIXTY_FOUR_K = 64 * ONE_K;
const ANY_SIZE = new Bounds(null, null);

function require(condition: boolean, message: () => string): asserts condition {
  if (!condition) throw new RangeError(message());
}

// Whether some permitted characters are past 0xFFFF: they are the last, since the characters are in order
function pastBmp(permitted: string | null): boolean {
  if (permitted === null || permitted.length === 0) return false;
  const last = permitted.charCodeAt(permitted.length - 1);
  return last >= 0xdc00 && last <= 0xdfff;
}

function sizeText(size: Bounds): string {
  return `(${size.min ?? 0}..${size.max ?? "MAX"})`;
}

// The number of bits of a number from 0 to the difference, which may be a bigint of any size
export function bitLength(difference: number | bigint): number {
  let value = BigInt(difference);
  let bits = 0;
  while (value > 0n) {
    value >>= 1n;
    bits++;
  }
  return bits;
}

/** Appends the bits of a number that isn't negative, of any width. */
export function appendWide(bits: BitBuffer, value: bigint, width: number): void {
  let remaining = width;
  while (remaining > 0) {
    const count = Math.min(32, remaining);
    bits.append(Number((value >> BigInt(remaining - count)) & ((1n << BigInt(count)) - 1n)), count);
    remaining -= count;
  }
}

/** Reads a number that isn't negative, of any width. */
export function consumeWide(bits: BitBuffer, width: number): bigint {
  let value = 0n;
  let remaining = width;
  while (remaining > 0) {
    const count = Math.min(32, remaining);
    value = (value << BigInt(count)) | BigInt(bits.consumeLong(count));
    remaining -= count;
  }
  return value;
}

/** What generated UPER codecs call: the steps that are the same for every type. */
export const UperRuntime = {
  ONE_K,
  SIXTEEN_K,
  SIXTY_FOUR_K,

  // X.691 11.6: up to 63 in 6 bits, and past it a semi-constrained number in the fewest octets
  appendNormallySmallWholeNumber(bits: BitBuffer, number: number): void {
    require(number >= 0, () => `normally small whole number ${number} < 0`);
    if (number < 64) {
      bits.append(0, 1);
      bits.append(number, 6);
    } else {
      bits.append(1, 1);
      const octets = Octets.unsigned(number);
      UperRuntime.appendLengthDeterminant(bits, octets.length);
      bits.append(octets);
    }
  },

  consumeNormallySmallWholeNumber(bits: BitBuffer): number {
    return bits.consumeBit() ? UperRuntime.consumeSemiConstrainedWholeNumber(bits, 0) : bits.consumeLong(6);
  },

  // X.691 11.9.3.4: the count of the bits of the additions of a SEQUENCE, up to 64 in 6 bits
  appendNormallySmallLength(bits: BitBuffer, length: number): void {
    require(length >= 1, () => `normally small length ${length} < 1`);
    if (length <= 64) {
      bits.append(0, 1);
      bits.append(length - 1, 6);
    } else {
      bits.append(1, 1);
      UperRuntime.appendLengthDeterminant(bits, length);
    }
  },

  consumeNormallySmallLength(bits: BitBuffer): number {
    return bits.consumeBit() ? UperRuntime.consumeLengthDeterminant(bits) : bits.consumeLong(6) + 1;
  },

  // X.691 11.9.3.6 and 11.9.3.7
  appendLengthDeterminant(bits: BitBuffer, length: number): void {
    require(length >= 0, () => `length ${length} < 0`);
    if (length < 128) {
      bits.append(length, 8);
    } else if (length < SIXTEEN_K) {
      bits.append(length | 0x8000, 16);
    } else {
      throw new RangeError(`length ${length} >= 16K not supported`);
    }
  },

  consumeLengthDeterminant(bits: BitBuffer): number {
    if (!bits.consumeBit()) {
      return bits.consumeLong(7);
    }
    if (!bits.consumeBit()) {
      return bits.consumeLong(14);
    }
    return unsupported("length >= 16K not supported");
  },

  /**
   * The length of what is sent next of items that may be 16K or more, which are sent in
   * fragments (X.691 11.9.3.8).
   *
   * @return The items to send after the length
   */
  appendFragmentLength(bits: BitBuffer, remaining: number): number {
    if (remaining < SIXTEEN_K) {
      UperRuntime.appendLengthDeterminant(bits, remaining);
      return remaining;
    }
    const multiple = Math.min(4, Math.floor(remaining / SIXTEEN_K));
    bits.append(0xc0 | multiple, 8);
    return multiple * SIXTEEN_K;
  },

  /** The items that follow the length: 16K or more for a fragment, which another length follows. */
  consumeFragmentLength(bits: BitBuffer): number {
    if (!bits.consumeBit()) {
      return bits.consumeLong(7);
    }
    if (!bits.consumeBit()) {
      return bits.consumeLong(14);
    }
    const multiple = bits.consumeLong(6);
    require(multiple >= 1 && multiple <= 4, () => `A fragment of ${multiple} times 16K`);
    return multiple * SIXTEEN_K;
  },

  /** Whether a number of items of the size is sent in fragments. */
  fragments(length: number, size: Bounds): boolean {
    const max = size.max;
    return length >= SIXTEEN_K && (max === null || max >= SIXTY_FOUR_K || (size.extensible && !size.contains(length)));
  },

  // The extension bit of the size of what is sent in fragments
  appendFragmentedSize(bits: BitBuffer, length: number, size: Bounds): void {
    if (size.extensible) {
      bits.append(!size.contains(length));
    } else {
      require(size.contains(length), () => `size ${length} is not in ${sizeText(size)}`);
    }
  },

  /** The length of a list that may be sent in fragments. */
  appendFragmentedLength(bits: BitBuffer, length: number, size: Bounds): void {
    if (!UperRuntime.fragments(length, size)) {
      UperRuntime.appendLength(bits, length, size);
      return;
    }
    UperRuntime.appendFragmentedSize(bits, length, size);
    UperRuntime.appendFragmentLength(bits, length);
  },

  // Whether a fragment of a number of items ends with the one that was written: fragments of
  // 64K, then one of the 16Ks that are left, then what is left
  fragmentEnds(written: number, total: number): boolean {
    const whole = Math.floor(total / SIXTY_FOUR_K) * SIXTY_FOUR_K;
    return written <= whole
      ? written % SIXTY_FOUR_K === 0
      : written === whole + Math.floor((total - whole) / SIXTEEN_K) * SIXTEEN_K;
  },

  /** After an item of a list: the length of what follows, if a fragment ends with the item. */
  appendFragment(bits: BitBuffer, written: number, total: number): void {
    if (total >= SIXTEEN_K && UperRuntime.fragmentEnds(written, total)) {
      UperRuntime.appendFragmentLength(bits, total - written);
    }
  },

  /** The number of items of a list that may come in fragments. */
  consumeFragmentedLength(bits: BitBuffer, size: Bounds): number {
    if (size.extensible && bits.consumeBit()) {
      return UperRuntime.consumeFragmentLength(bits);
    }
    const max = size.max;
    if (max !== null && max < SIXTY_FOUR_K) {
      return UperRuntime.consumeConstrainedWholeNumber(bits, size.min ?? 0, max);
    }
    return UperRuntime.consumeFragmentLength(bits);
  },

  /** After an item of a list that may come in fragments: the items of the next fragment, if any. */
  consumeFragment(bits: BitBuffer, read: number, count: number): number {
    return read === count && count % SIXTEEN_K === 0 ? UperRuntime.consumeFragmentLength(bits) : 0;
  },

  /** Appends items that are sent in fragments, with the extension bit of the size and the lengths. */
  appendFragments(bits: BitBuffer, size: Bounds, content: BitBuffer, count: number, unitBits: number): void {
    UperRuntime.appendFragmentedSize(bits, count, size);
    let sent = 0;
    let fragment: number;
    do {
      fragment = UperRuntime.appendFragmentLength(bits, count - sent);
      bits.append(content.consume(fragment * unitBits));
      sent += fragment;
    } while (fragment >= SIXTEEN_K);
  },

  /** Reads the items that follow the length of a fragment, and the fragments after it. */
  consumeFragments(bits: BitBuffer, first: number, unitBits: number): BitBuffer {
    const content = new BitBuffer();
    let fragment = first;
    for (;;) {
      content.append(bits.consume(fragment * unitBits));
      if (fragment < SIXTEEN_K) {
        return content;
      }
      fragment = UperRuntime.consumeFragmentLength(bits);
    }
  },

  /** Reads a string with its length, which may come in fragments. */
  consumeSized(bits: BitBuffer, size: Bounds, unitBits: number): BitBuffer {
    const max = size.max;
    if (!(size.extensible && bits.consumeBit()) && max !== null && max < SIXTY_FOUR_K) {
      const length = UperRuntime.consumeConstrainedWholeNumber(bits, size.min ?? 0, max);
      return bits.consume(length * unitBits);
    }
    const length = UperRuntime.consumeFragmentLength(bits);
    return length < SIXTEEN_K ? bits.consume(length * unitBits) : UperRuntime.consumeFragments(bits, length, unitBits);
  },

  /** The number of bits of a constrained whole number (X.691 11.5). */
  constrainedBits(min: number, max: number): number {
    return bitLength(BigInt(max) - BigInt(min));
  },

  appendConstrainedWholeNumber(bits: BitBuffer, number: number, min: number, max: number): void {
    bits.append(number - min, UperRuntime.constrainedBits(min, max));
  },

  consumeConstrainedWholeNumber(bits: BitBuffer, min: number, max: number): number {
    return bits.consumeLong(UperRuntime.constrainedBits(min, max)) + min;
  },

  /** The length of a string or SEQUENCE OF with a size constraint (X.691 11.9.4). */
  appendLength(bits: BitBuffer, length: number, size: Bounds): void {
    if (size.extensible) {
      const inRoot = size.contains(length);
      bits.append(!inRoot);
      if (!inRoot) {
        UperRuntime.appendLengthDeterminant(bits, length);
        return;
      }
    } else {
      require(size.contains(length), () => `size ${length} is not in ${sizeText(size)}`);
    }
    const max = size.max;
    if (max !== null && max < SIXTY_FOUR_K) {
      UperRuntime.appendConstrainedWholeNumber(bits, length, size.min ?? 0, max);
    } else {
      UperRuntime.appendLengthDeterminant(bits, length);
    }
  },

  consumeLength(bits: BitBuffer, size: Bounds): number {
    if (size.extensible && bits.consumeBit()) {
      return UperRuntime.consumeLengthDeterminant(bits);
    }
    const max = size.max;
    if (max !== null && max < SIXTY_FOUR_K) {
      return UperRuntime.consumeConstrainedWholeNumber(bits, size.min ?? 0, max);
    }
    return UperRuntime.consumeLengthDeterminant(bits);
  },

  // X.691 11.8: length in octets, then two's complement in the fewest octets
  appendUnconstrainedWholeNumber(bits: BitBuffer, number: number | bigint): void {
    const octets = Octets.signed(number);
    UperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  consumeUnconstrainedWholeNumber(bits: BitBuffer): number {
    return safeNumber(UperRuntime.consumeBigUnconstrained(bits), "A number");
  },

  consumeBigUnconstrained(bits: BitBuffer): bigint {
    return Octets.signedValue(wholeNumber(UperRuntime.consumeOctets(bits, UperRuntime.consumeLengthDeterminant(bits))));
  },

  /**
   * X.691 11.7: length in octets, then the offset from the lower bound.  The offset is written
   * with a leading zero octet when its first bit is set, as asn1c does.  It is read as an
   * unsigned number.
   */
  appendSemiConstrainedWholeNumber(bits: BitBuffer, number: number | bigint, min: number | bigint): void {
    const octets = Octets.signed(BigInt(number) - BigInt(min));
    UperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  consumeSemiConstrainedWholeNumber(bits: BitBuffer, min: number): number {
    return safeNumber(UperRuntime.consumeBigSemiConstrained(bits, BigInt(min)), "A number");
  },

  consumeBigSemiConstrained(bits: BitBuffer, min: bigint): bigint {
    return Octets.unsignedValue(wholeNumber(UperRuntime.consumeOctets(bits, UperRuntime.consumeLengthDeterminant(bits)))) + min;
  },

  consumeOctets(bits: BitBuffer, count: number): Uint8Array {
    return bits.consumeBytes(count);
  },

  /** An open type or extension addition (X.691 11.2): the encoding padded to whole octets after its length. */
  appendOpenType(bits: BitBuffer, content: BitBuffer): void {
    let octets = content.toByteArray();
    if (octets.length === 0) {
      octets = new Uint8Array(1);
    }
    if (octets.length >= SIXTEEN_K) {
      UperRuntime.appendFragments(bits, ANY_SIZE, BitBuffer.wrap(octets), octets.length, 8);
      return;
    }
    UperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  /** The octets of an open type, as a buffer to read its value from. */
  consumeOpenType(bits: BitBuffer): BitBuffer {
    return UperRuntime.consumeSized(bits, ANY_SIZE, 8);
  },

  /**
   * A BIT STRING that contains a value (X.682 11): the bits of its encoding after their number, or a 0 bit if it
   * has none (X.691 11.1.3.2).
   */
  appendContainedBits(bits: BitBuffer, content: BitBuffer): void {
    if (content.length === 0) {
      UperRuntime.appendLengthDeterminant(bits, 1);
      bits.append(0, 1);
      return;
    }
    UperRuntime.appendFragments(bits, ANY_SIZE, content, content.length, 1);
  },

  /** The bits of a BIT STRING that contains a value, as a buffer to read the value from. */
  consumeContainedBits(bits: BitBuffer): BitBuffer {
    return UperRuntime.consumeSized(bits, ANY_SIZE, 1);
  },

  // X.691 clause 13, for an INTEGER held as a number
  appendInteger(bits: BitBuffer, number: number, range: Bounds, type: string): void {
    if (range.extensible) {
      const inRoot = range.contains(number);
      bits.append(!inRoot);
      if (!inRoot) {
        UperRuntime.appendUnconstrainedWholeNumber(bits, number);
        return;
      }
    } else {
      require(range.contains(number), () => `${type} value ${number} is not in (${range.min ?? "MIN"}..${range.max ?? "MAX"})`);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) {
      UperRuntime.appendUnconstrainedWholeNumber(bits, number);
    } else if (max === null) {
      UperRuntime.appendSemiConstrainedWholeNumber(bits, number, min);
    } else {
      UperRuntime.appendConstrainedWholeNumber(bits, number, min, max);
    }
  },

  consumeInteger(bits: BitBuffer, range: Bounds): number {
    if (range.extensible && bits.consumeBit()) {
      return UperRuntime.consumeUnconstrainedWholeNumber(bits);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) return UperRuntime.consumeUnconstrainedWholeNumber(bits);
    if (max === null) return UperRuntime.consumeSemiConstrainedWholeNumber(bits, min);
    return UperRuntime.consumeConstrainedWholeNumber(bits, min, max);
  },

  // X.691 clause 13, for an INTEGER held as a bigint: of any size, or a range past what a number holds
  appendBigInteger(bits: BitBuffer, number: bigint, range: BigBounds, type: string): void {
    if (range.extensible) {
      const inRoot = range.contains(number);
      bits.append(!inRoot);
      if (!inRoot) {
        UperRuntime.appendUnconstrainedWholeNumber(bits, number);
        return;
      }
    } else {
      require(range.contains(number), () => `${type} value ${number} is not in (${range.min ?? "MIN"}..${range.max ?? "MAX"})`);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) {
      UperRuntime.appendUnconstrainedWholeNumber(bits, number);
    } else if (max === null) {
      UperRuntime.appendSemiConstrainedWholeNumber(bits, number, min);
    } else {
      appendWide(bits, number - min, bitLength(max - min));
    }
  },

  consumeBigInteger(bits: BitBuffer, range: BigBounds): bigint {
    if (range.extensible && bits.consumeBit()) {
      return UperRuntime.consumeBigUnconstrained(bits);
    }
    const min = range.min;
    const max = range.max;
    if (min === null) return UperRuntime.consumeBigUnconstrained(bits);
    if (max === null) return UperRuntime.consumeBigSemiConstrained(bits, min);
    return consumeWide(bits, bitLength(max - min)) + min;
  },

  item,

  known,

  // X.691 clause 17
  appendOctets(bits: BitBuffer, value: Uint8Array, size: Bounds): void {
    const length = value.length;
    if (UperRuntime.fragments(length, size)) {
      UperRuntime.appendFragments(bits, size, BitBuffer.wrap(value), length, 8);
      return;
    }
    UperRuntime.appendLength(bits, length, size);
    bits.append(value);
  },

  consumeOctetString(bits: BitBuffer, size: Bounds): Uint8Array {
    return UperRuntime.consumeSized(bits, size, 8).toByteArray();
  },

  // X.691 clause 16
  consumeBitString(bits: BitBuffer, size: Bounds): BitString {
    const content = UperRuntime.consumeSized(bits, size, 1);
    return new BitString(content.toByteArray(), content.length);
  },

  /** @param named Whether the type has named bits, so that trailing zero bits aren't sent (X.691 16.2) */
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
    if (UperRuntime.fragments(length, size)) {
      UperRuntime.appendFragments(bits, size, BitBuffer.wrap(octets).consume(length), length, 1);
      return;
    }
    UperRuntime.appendLength(bits, length, size);
    bits.append(BitBuffer.wrap(octets).consume(length));
  },

  /** A BIT STRING value of a number of bits. */
  consumeBits(bits: BitBuffer, length: number): BitString {
    return new BitString(bits.consume(length).toByteArray(), length);
  },

  /**
   * The characters of a string of a known-multiplier type (X.691 30.5).
   *
   * @param permitted The permitted characters if a character is sent as its position among them,
   *     or null if it is sent as its own value
   */
  consumeCharacters(bits: BitBuffer, length: number, bitsPerCharacter: number, permitted: string | null): string {
    let text = "";
    const points = pastBmp(permitted) ? UperRuntime.characters(permitted!, 32) : null;
    for (let i = 0; i < length; i++) {
      const number = bits.consumeLong(bitsPerCharacter);
      if (permitted === null) {
        text += ucsCharacter(number);
      } else if (number >= (points?.length ?? permitted.length)) {
        throw new RangeError(`There is no permitted character ${number}`);
      } else if (points !== null) {
        text += String.fromCodePoint(points[number]!);
      } else {
        text += permitted[number];
      }
    }
    return text;
  },

  /**
   * The characters of a string as PER counts and sends them: the code points for a type with more
   * than 16 bits to a character (UniversalString) or whose permitted characters are past the Basic
   * Multilingual Plane, which are fewer than 2^16 (X.691 30.5.3), and the UTF-16 units otherwise.
   */
  characters(text: string, bitsPerCharacter: number, permitted: string | null = null): number[] {
    if (bitsPerCharacter <= 16 && !pastBmp(permitted)) {
      const units: number[] = [];
      for (let i = 0; i < text.length; i++) units.push(text.charCodeAt(i));
      return units;
    }
    const points: number[] = [];
    for (const ch of text) points.push(ch.codePointAt(0)!);
    return points;
  },

  unsupported,

  // A string of a type that isn't a known-multiplier type: UTF-8 octets after their length
  consumeUtf8(bits: BitBuffer): string {
    return fromUtf8(UperRuntime.consumeSized(bits, ANY_SIZE, 8).toByteArray());
  },

  appendUtf8(bits: BitBuffer, text: string): void {
    const octets = utf8(text);
    if (octets.length >= SIXTEEN_K) {
      UperRuntime.appendFragments(bits, ANY_SIZE, BitBuffer.wrap(octets), octets.length, 8);
      return;
    }
    UperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  /** A string of a known-multiplier type (X.691 30.5). */
  consumeKnownMultiplier(bits: BitBuffer, size: Bounds, bitsPerCharacter: number, permitted: string | null): string {
    // Characters with no bits aren't sent in fragments
    if (bitsPerCharacter === 0) {
      return UperRuntime.consumeCharacters(bits, UperRuntime.consumeLength(bits, size), 0, permitted);
    }
    const content = UperRuntime.consumeSized(bits, size, bitsPerCharacter);
    return UperRuntime.consumeCharacters(content, content.length / bitsPerCharacter, bitsPerCharacter, permitted);
  },

  /**
   * @param permitted The permitted characters, or null for the whole of IA5String
   * @param numbered Whether a character is sent as its position among the permitted ones
   */
  appendKnownMultiplier(bits: BitBuffer, text: string, size: Bounds, bitsPerCharacter: number, permitted: string | null,
                        numbered: boolean, type: string): void {
    const length = UperRuntime.characters(text, bitsPerCharacter, permitted).length;
    if (UperRuntime.fragments(length, size) && bitsPerCharacter > 0) {
      const content = new BitBuffer();
      UperRuntime.appendCharacters(content, text, bitsPerCharacter, permitted, numbered, type);
      UperRuntime.appendFragments(bits, size, content, length, bitsPerCharacter);
      return;
    }
    UperRuntime.appendLength(bits, length, size);
    UperRuntime.appendCharacters(bits, text, bitsPerCharacter, permitted, numbered, type);
  },

  /** The characters of a string of a known-multiplier type, without their length. */
  appendCharacters(bits: BitBuffer, text: string, bitsPerCharacter: number, permitted: string | null, numbered: boolean,
                   type: string): void {
    const wide = bitsPerCharacter >= 16;
    const points = pastBmp(permitted) ? UperRuntime.characters(permitted!, 32) : null;
    for (const ch of UperRuntime.characters(text, bitsPerCharacter, permitted)) {
      let index: number;
      if (permitted === null) {
        index = wide || ch < 128 ? ch : -1;
      } else if (points !== null) {
        index = points.indexOf(ch);
      } else {
        index = ch > 0xffff ? -1 : permitted.indexOf(String.fromCharCode(ch));
      }
      require(index >= 0, () => `${type} can't hold the character U+${ch.toString(16).toUpperCase()}`);
      bits.append(numbered ? index : ch, bitsPerCharacter);
    }
  },

  /** OBJECT IDENTIFIER and RELATIVE-OID (X.691 clause 24 and 25): a length, then the octets of BER. */
  consumeObjectIdentifier(bits: BitBuffer, relative: boolean): string {
    return ObjectIdentifiers.text(
      UperRuntime.consumeOctets(bits, UperRuntime.consumeLengthDeterminant(bits)), relative);
  },

  appendObjectIdentifier(bits: BitBuffer, arcs: string, relative: boolean): void {
    const octets = ObjectIdentifiers.octets(arcs, relative);
    UperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  /** REAL (X.691 clause 15): a length, then the contents octets of DER (Reals). */
  /**
   * TIME or a useful time type (X.691 32): as the type of the row main of Table 2, with date and
   * time the rows of its date and time, or with main 0 as MIXED-ENCODING (32.11).  digits is the
   * number of digits of the fraction of a time with one.
   */
  consumeTime(bits: BitBuffer, main: number, date: number, time: number, digits: number, type: string): string {
    return new TimePer(UperRuntime).consume(bits, main, date, time, digits, type);
  },

  appendTime(bits: BitBuffer, value: string, main: number, date: number, time: number, digits: number, type: string): void {
    new TimePer(UperRuntime).append(bits, value, main, date, time, digits, type);
  },

  consumeReal(bits: BitBuffer): Asn1Real {
    return Reals.value(UperRuntime.consumeOctets(bits, UperRuntime.consumeLengthDeterminant(bits)));
  },

  appendReal(bits: BitBuffer, value: Asn1Real): void {
    const octets = Reals.octets(value);
    UperRuntime.appendLengthDeterminant(bits, octets.length);
    bits.append(octets);
  },

  /**
   * Reads past the extension additions from the one with the index, or, with the buffer alone,
   * those of a SEQUENCE none of which this version knows.
   */
  skipAdditions(bits: BitBuffer, bitmap?: BitBuffer, from?: number, count?: number): void {
    if (bitmap === undefined) {
      const all = UperRuntime.consumeNormallySmallLength(bits);
      UperRuntime.skipAdditions(bits, bits.consume(all), 0, all);
      return;
    }
    for (let i = from ?? 0; i < (count ?? 0); i++) {
      if (bitmap.get(i)) {
        UperRuntime.consumeOpenType(bits);
      }
    }
  },
};
