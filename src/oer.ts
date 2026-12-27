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
import { type TimeDate, type TimeDuration, type TimeOfDay, TimeValue, fractionDigits } from "./times.ts";
import { UperRuntime } from "./uper.ts";
import { BitString, type EnumItem, ObjectIdentifiers, Octets, fromUtf8, item, known, safeNumber, unknownItem, unsupported, utf8 } from "./values.ts";

/** What reads and writes the values of a type in OER: the generated codec of the type. */
export interface OerType<T> {
  decodeOer(bits: BitBuffer): T;
  encodeOer(bits: BitBuffer, value: T): void;
}

/** OER (X.696) with the generated codec of a type.  It writes CANONICAL-OER and reads BASIC-OER. */
export const Oer = {
  decode<T>(type: OerType<T>, bytes: Uint8Array): T {
    return type.decodeOer(BitBuffer.wrap(bytes));
  },

  encode<T>(type: OerType<T>, value: T): Uint8Array {
    const bits = new BitBuffer();
    type.encodeOer(bits, value);
    return bits.toByteArray();
  },

  decodeHex<T>(type: OerType<T>, hex: string): T {
    return Oer.decode(type, hexToBytes(hex));
  },

  encodeHex<T>(type: OerType<T>, value: T): string {
    return toHex(Oer.encode(type, value));
  },
};

function require(condition: boolean, message: () => string): asserts condition {
  if (!condition) throw new RangeError(message());
}

/** The class and number of a tag of a CHOICE in OER. */
export interface OerTag {
  readonly tagClass: number;
  readonly number: number;
}

/**
 * What generated OER codecs call: the steps that are the same for every type.  A size that every
 * value has is given as a number, and as -1 if the size varies.
 */
// The binary64 of a value that OER writes as a binary32 or binary64 of IEEE 754, which holds no base 10 value
function binary(value: Asn1Real, size: number): number {
  require(!value.isBase10,
    () => `${value} is a value of base 10, which the binary${size} of IEEE 754 that OER writes the type as doesn't hold (X.696 12.2, 12.3)`);
  return value.double;
}

export const OerRuntime = {
  UNIVERSAL: 0,
  APPLICATION: 1,
  CONTEXT: 2,
  PRIVATE: 3,

  // Length determinant, X.696 8.6
  appendLength(bits: BitBuffer, length: number): void {
    require(length >= 0, () => `Length ${length} is negative`);
    if (length < 128) {
      bits.append(length, 8);
      return;
    }
    const octets = Octets.unsigned(length);
    bits.append(0x80 | octets.length, 8);
    bits.append(octets);
  },

  consumeLength(bits: BitBuffer): number {
    const first = bits.consumeLong(8);
    if (first < 128) {
      return first;
    }
    return safeNumber(Octets.unsignedValue(OerRuntime.consumeOctets(bits, first & 0x7f)), "A length");
  },

  // Quantity, X.696 17.2: the number of items of a SEQUENCE OF, after the number of its octets
  appendQuantity(bits: BitBuffer, count: number): void {
    const octets = Octets.unsigned(count);
    OerRuntime.appendLength(bits, octets.length);
    bits.append(octets);
  },

  consumeQuantity(bits: BitBuffer): number {
    return safeNumber(Octets.unsignedValue(OerRuntime.consumeOctets(bits, OerRuntime.consumeLength(bits))),
      "A quantity");
  },

  consumeOctets(bits: BitBuffer, count: number): Uint8Array {
    return bits.consumeBytes(count);
  },

  // Tag, X.696 8.7
  appendTag(bits: BitBuffer, tagClass: number, number: number): void {
    if (number < 63) {
      bits.append(tagClass * 64 + number, 8);
      return;
    }
    bits.append(tagClass * 64 + 0x3f, 8);
    const groups: number[] = [];
    let value = number;
    do {
      groups.unshift(value % 128);
      value = Math.floor(value / 128);
    } while (value !== 0);
    groups.forEach((group, i) => bits.append(i < groups.length - 1 ? group | 0x80 : group, 8));
  },

  consumeTag(bits: BitBuffer): OerTag {
    const first = bits.consumeLong(8);
    const tagClass = first >>> 6;
    let number = first & 0x3f;
    if (number < 63) {
      return { tagClass, number };
    }
    number = 0;
    let octet: number;
    do {
      octet = bits.consumeLong(8);
      number = number * 128 + (octet & 0x7f);
    } while ((octet & 0x80) !== 0);
    return { tagClass, number };
  },

  /** An open type or extension addition, X.696 clause 30: the encoding of the value after its length. */
  appendOpenType(bits: BitBuffer, content: BitBuffer): void {
    const octets = content.toByteArray();
    OerRuntime.appendLength(bits, octets.length);
    bits.append(octets);
  },

  /**
   * The outermost tag of an encoding, which a CHOICE writes before an alternative that is an untagged
   * CHOICE, whose encoding begins with it too (X.696 20.1 NOTE 3).
   *
   * @param content The encoding of the alternative
   */
  appendTagOf(bits: BitBuffer, content: BitBuffer): void {
    const octets = content.toByteArray();
    let length = 1;
    if ((octets[0]! & 0x3f) === 0x3f) {
      while ((octets[length]! & 0x80) !== 0) length++;
      length++;
    }
    bits.append(octets.subarray(0, length));
  },

  /** An encoding, appended as it is. */
  appendEncoding(bits: BitBuffer, content: BitBuffer): void {
    bits.append(content.toByteArray());
  },

  /** The octets of an open type, as a buffer to read its value from. */
  consumeOpenType(bits: BitBuffer): BitBuffer {
    return bits.consume(OerRuntime.consumeLength(bits) * 8);
  },

  /**
   * A BIT STRING that contains a value (X.682 11): the octets of its encoding after their length and an octet of
   * no unused bits (X.696 16).
   */
  appendContainedBits(bits: BitBuffer, content: BitBuffer): void {
    const octets = content.toByteArray();
    OerRuntime.appendLength(bits, octets.length + 1);
    bits.append(0, 8);
    bits.append(octets);
  },

  /** The octets of a BIT STRING that contains a value, as a buffer to read the value from. */
  consumeContainedBits(bits: BitBuffer): BitBuffer {
    const length = OerRuntime.consumeLength(bits);
    if (length < 1) throw new RangeError("A BIT STRING has a length of 0");
    const unused = bits.consumeLong(8);
    if (unused !== 0) throw new RangeError(`The BIT STRING that contains a value has ${unused} unused bits, where its encoding is whole octets (X.696 16)`);
    return bits.consume((length - 1) * 8);
  },

  /**
   * X.696 clause 10, for an INTEGER held as a number.
   *
   * @param octets The number of octets every value has, or 0 if the number follows a length
   */
  consumeInteger(bits: BitBuffer, signed: boolean, octets: number): number {
    return safeNumber(OerRuntime.consumeBigInteger(bits, signed, octets), "A number");
  },

  appendInteger(bits: BitBuffer, number: number, signed: boolean, octets: number, type: string): void {
    OerRuntime.appendBigInteger(bits, BigInt(number), signed, octets, type);
  },

  /** X.696 clause 10, for an INTEGER held as a bigint. */
  consumeBigInteger(bits: BitBuffer, signed: boolean, octets: number): bigint {
    const count = octets === 0 ? OerRuntime.consumeLength(bits) : octets;
    if (count === 0) throw new RangeError("An INTEGER has a length of 0");
    const content = OerRuntime.consumeOctets(bits, count);
    return signed ? Octets.signedValue(content) : Octets.unsignedValue(content);
  },

  appendBigInteger(bits: BitBuffer, number: bigint, signed: boolean, octets: number, type: string): void {
    require(signed || number >= 0n, () => `${type} value ${number} is negative`);
    if (octets === 0) {
      const content = signed ? Octets.signed(number) : Octets.unsigned(number);
      OerRuntime.appendLength(bits, content.length);
      bits.append(content);
      return;
    }
    const width = BigInt(octets * 8);
    const fits = signed ? number >= -(1n << (width - 1n)) && number < 1n << (width - 1n) : number < 1n << width;
    require(fits, () => `${type} value ${number} doesn't fit in ${octets} octets`);
    bits.append(number, octets * 8);
  },

  consumeBoolean(bits: BitBuffer): boolean {
    return bits.consumeLong(8) !== 0;
  },

  appendBoolean(bits: BitBuffer, value: boolean): void {
    bits.append(value ? 0xff : 0, 8);
  },

  // X.696 clause 11: the item with the value that is read
  consumeEnumerated<T extends string>(bits: BitBuffer, items: readonly EnumItem[], type: string): T {
    const first = bits.consumeLong(8);
    if (first === 0x80) throw new RangeError(`${type} has a long form of no octets`);
    const number = first < 128 ? first
      : safeNumber(Octets.signedValue(OerRuntime.consumeOctets(bits, first & 0x7f)), "An enumerated value");
    const found = items.find((it) => it.number === number) ?? unknownItem(items);
    if (found === undefined) {
      throw new RangeError(`${type} has no item with the value ${number}`);
    }
    return found.name as T;
  },

  known,

  appendEnumerated(bits: BitBuffer, number: number): void {
    if (number >= 0 && number < 128) {
      bits.append(number, 8);
      return;
    }
    const octets = Octets.signed(number);
    bits.append(0x80 | octets.length, 8);
    bits.append(octets);
  },

  // X.696 clause 14
  consumeOctetString(bits: BitBuffer, fixed: number): Uint8Array {
    return OerRuntime.consumeOctets(bits, fixed < 0 ? OerRuntime.consumeLength(bits) : fixed);
  },

  appendOctets(bits: BitBuffer, value: Uint8Array, fixed: number, type: string): void {
    if (fixed < 0) {
      OerRuntime.appendLength(bits, value.length);
    } else {
      require(value.length === fixed, () => `${type} has ${value.length} octets, not ${fixed}`);
    }
    bits.append(value);
  },

  /**
   * X.696 clause 13.
   *
   * @param namedSize The size a value with named bits is filled up to with the trailing zero bits
   *     that weren't sent, or 0
   */
  consumeBitString(bits: BitBuffer, fixed: number, namedSize: number, type: string): BitString {
    if (fixed >= 0) {
      return new BitString(bits.consumeBytes(Math.ceil(fixed / 8)), fixed);
    }
    const octets = OerRuntime.consumeLength(bits) - 1;
    const unused = bits.consumeLong(8);
    require(octets >= 0 && unused <= 7 && unused <= octets * 8,
      () => `${type} has ${unused} unused bits in ${octets} octets`);
    const length = octets * 8 - unused;
    const value = new BitString(OerRuntime.consumeOctets(bits, octets), length);
    return length < namedSize ? value.resized(namedSize) : value;
  },

  /**
   * @param min The fewest bits a value with named bits is written with, when its size varies
   * @param named Whether the type has named bits, so that trailing zero bits aren't sent
   */
  appendBitString(bits: BitBuffer, value: BitString, fixed: number, min: number, named: boolean): void {
    if (fixed >= 0) {
      bits.append(value.resized(fixed).toByteArray());
      return;
    }
    let length = value.size;
    if (named) {
      while (length > min && !value.get(length - 1)) {
        length--;
      }
    }
    const octets = value.resized(length).toByteArray();
    OerRuntime.appendLength(bits, octets.length + 1);
    bits.append(octets.length * 8 - length, 8);
    bits.append(octets);
  },

  // X.696 clause 27: a string that always has a length, as UTF-8
  consumeUtf8(bits: BitBuffer): string {
    return fromUtf8(OerRuntime.consumeOctets(bits, OerRuntime.consumeLength(bits)));
  },

  appendUtf8(bits: BitBuffer, text: string): void {
    const octets = utf8(text);
    OerRuntime.appendLength(bits, octets.length);
    bits.append(octets);
  },

  /** BMPString and UniversalString (X.696 27.2 to 27.4): two or four octets to a character. */
  consumeWideString(bits: BitBuffer, fixed: number, octets: number): string {
    const length = fixed < 0 ? OerRuntime.consumeLength(bits) : fixed * octets;
    require(length % octets === 0, () => `${length} octets aren't characters of ${octets} octets`);
    const content = BitBuffer.wrap(OerRuntime.consumeOctets(bits, length));
    return UperRuntime.consumeCharacters(content, length / octets, octets * 8, null);
  },

  appendWideString(bits: BitBuffer, text: string, fixed: number, octets: number, type: string): void {
    const length = UperRuntime.characters(text, octets * 8).length;
    if (fixed < 0) {
      OerRuntime.appendLength(bits, length * octets);
    } else {
      require(length === fixed, () => `${type} has ${length} characters, not ${fixed}`);
    }
    UperRuntime.appendCharacters(bits, text, octets * 8, null, false, type);
  },

  // A string with an octet to a character
  consumeIa5(bits: BitBuffer, fixed: number): string {
    const octets = OerRuntime.consumeOctets(bits, fixed < 0 ? OerRuntime.consumeLength(bits) : fixed);
    let text = "";
    for (const octet of octets) text += String.fromCharCode(octet & 0x7f);
    return text;
  },

  appendIa5(bits: BitBuffer, text: string, fixed: number, type: string): void {
    for (const ch of text) {
      require(ch.charCodeAt(0) <= 127 && ch.length === 1, () => `${type} can't hold the character '${ch}'`);
    }
    if (fixed < 0) {
      OerRuntime.appendLength(bits, text.length);
    } else {
      require(text.length === fixed, () => `${type} has ${text.length} characters, not ${fixed}`);
    }
    const octets = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) octets[i] = text.charCodeAt(i);
    bits.append(octets);
  },

  /** The bitmap of the extension additions of a SEQUENCE (X.696 16.4), which is read past. */
  additions(bits: BitBuffer, type: string): BitBuffer {
    const octets = OerRuntime.consumeLength(bits) - 1;
    const unused = bits.consumeLong(8);
    require(octets >= 0 && unused <= 7 && unused <= octets * 8,
      () => `The extension bitmap of ${type} has ${unused} unused bits in ${octets} octets`);
    const bitmap = bits.consume(octets * 8);
    return bitmap.consume(octets * 8 - unused);
  },

  /** Writes the bitmap of the extension additions, a bit for each one this version knows. */
  appendAdditions(bits: BitBuffer, ...present: boolean[]): void {
    const octets = Math.ceil(present.length / 8);
    OerRuntime.appendLength(bits, octets + 1);
    bits.append(octets * 8 - present.length, 8);
    for (const each of present) {
      bits.append(each);
    }
    bits.append(0, octets * 8 - present.length);
  },

  item,

  unsupported,

  /** Reads past the extension additions from the one with the index. */
  skipAdditions(bits: BitBuffer, bitmap: BitBuffer, from: number): void {
    for (let i = from; i < bitmap.length; i++) {
      if (bitmap.get(i)) {
        OerRuntime.consumeOpenType(bits);
      }
    }
  },

  /** OBJECT IDENTIFIER and RELATIVE-OID (X.696 clause 21 and 22): a length, then the octets of BER. */
  consumeObjectIdentifier(bits: BitBuffer, relative: boolean): string {
    return ObjectIdentifiers.text(OerRuntime.consumeOctets(bits, OerRuntime.consumeLength(bits)), relative);
  },

  appendObjectIdentifier(bits: BitBuffer, arcs: string, relative: boolean): void {
    const octets = ObjectIdentifiers.octets(arcs, relative);
    OerRuntime.appendLength(bits, octets.length);
    bits.append(octets);
  },

  /** REAL (X.696 12.4): a length, then the contents octets of DER (Reals). */
  /**
   * TIME or a useful time type (X.696 29): as the type of X.696 29.2 to 29.4 of the row main of
   * X.691 Table 2, with date and time the rows of its date and time, or with main 0 as the contents
   * of DER after a length (29.1.6).  kind is the universal tag of the type, 14 for TIME or 31 to 34.
   * A time with Z is encoded as one with L.
   */
  consumeTime(bits: BitBuffer, kind: number, main: number, date: number, time: number, digits: number, type: string): string {
    if (main === 0) return TimeValue.canonical(TimeValue.notation(OerRuntime.consumeUtf8(bits), kind));
    let value: TimeValue;
    if (main === 37) value = new TimeValue("Interval", null, null, consumeDuration(bits, type), "D", null);
    else if (main === 33) value = TimeValue.point({ date: consumeDate(bits, date), time: consumeTimeOfDay(bits, time, digits, type) });
    else if (main <= 14) value = TimeValue.point({ date: consumeDate(bits, main), time: null });
    else value = TimeValue.point({ date: null, time: consumeTimeOfDay(bits, main, digits, type) });
    return value.toString();
  },

  appendTime(bits: BitBuffer, value: string, kind: number, main: number, date: number, time: number, digits: number,
    type: string): void {
    const parsed = TimeValue.parse(value);
    const point = parsed.start;
    require(main === 0 || parsed.intervalType === (main === 37 ? "D" : null), () => `${type} can't be ${value}`);
    if (main === 0) {
      OerRuntime.appendUtf8(bits, TimeValue.contents(parsed.toString(), kind));
    } else if (main === 37) {
      require(parsed.recurrence === null && parsed.duration !== null, () => `${type} is a duration`);
      appendDuration(bits, parsed.duration, type);
    } else if (main === 33) {
      appendDate(bits, TimeValue.dateOf(point, date, type));
      appendTimeOfDay(bits, TimeValue.timeOf(point, time, digits, type), time, type);
    } else if (main <= 14) {
      appendDate(bits, TimeValue.dateOf(point, main, type));
    } else {
      appendTimeOfDay(bits, TimeValue.timeOf(point, main, digits, type), main, type);
    }
  },

  consumeReal(bits: BitBuffer): Asn1Real {
    return Reals.value(OerRuntime.consumeOctets(bits, OerRuntime.consumeLength(bits)));
  },

  appendReal(bits: BitBuffer, value: Asn1Real): void {
    const octets = Reals.octets(value);
    OerRuntime.appendLength(bits, octets.length);
    bits.append(octets);
  },

  /** REAL as the binary32 of IEEE 754 (X.696 12.2), for a type whose constraints keep it to one. */
  consumeRealBinary32(bits: BitBuffer): Asn1Real {
    const octets = OerRuntime.consumeOctets(bits, 4);
    return Asn1Real.of(new DataView(octets.buffer, octets.byteOffset, 4).getFloat32(0));
  },

  appendRealBinary32(bits: BitBuffer, real: Asn1Real): void {
    const value = binary(real, 32);
    require(Reals.same(Math.fround(value), value),
      () => `${Reals.notation(value)} isn't a binary32 of IEEE 754, which OER writes the type as (X.696 12.2)`);
    const octets = new Uint8Array(4);
    new DataView(octets.buffer).setFloat32(0, value);
    bits.append(octets);
  },

  /** REAL as the binary64 of IEEE 754 (X.696 12.3). */
  consumeRealBinary64(bits: BitBuffer): Asn1Real {
    const octets = OerRuntime.consumeOctets(bits, 8);
    return Asn1Real.of(new DataView(octets.buffer, octets.byteOffset, 8).getFloat64(0));
  },

  appendRealBinary64(bits: BitBuffer, value: Asn1Real): void {
    const octets = new Uint8Array(8);
    new DataView(octets.buffer).setFloat64(0, binary(value, 64));
    bits.append(octets);
  },
};

// YEAR-ENCODING, YEAR-MONTH-ENCODING and DATE-ENCODING (X.696 29.2)
function consumeDate(bits: BitBuffer, row: number): TimeDate {
  const form = TimeValue.dateForm(row);
  const year = safeNumber(OerRuntime.consumeBigInteger(bits, true, 0), "A year");
  const month = form !== "Y" ? OerRuntime.consumeInteger(bits, false, 1) : 0;
  const day = form === "YMD" ? OerRuntime.consumeInteger(bits, false, 1) : 0;
  require((form === "Y" ? month === 0 : month >= 1 && month <= 12) && (form === "YMD" ? day >= 1 && day <= 31 : day === 0),
    () => `A date of ${year} has the month ${month} and the day ${day}`);
  return { form, year, month, week: 0, day };
}

function appendDate(bits: BitBuffer, date: TimeDate): void {
  OerRuntime.appendInteger(bits, date.year, true, 0, "year");
  if (date.form !== "Y") bits.append(date.month, 8);
  if (date.form === "YMD") bits.append(date.day, 8);
}

// The types of X.696 29.3: hours, minutes and seconds of one octet, the fraction after its length,
// and the difference from UTC in minutes in two octets
function consumeTimeOfDay(bits: BitBuffer, row: number, digits: number, type: string): TimeOfDay {
  const accuracy = TimeValue.timeAccuracy(row);
  const hours = OerRuntime.consumeInteger(bits, false, 1);
  const minutes = accuracy !== "H" ? OerRuntime.consumeInteger(bits, false, 1) : -1;
  const seconds = accuracy === "HMS" ? OerRuntime.consumeInteger(bits, false, 1) : -1;
  const fraction = row >= 24 ? fractionDigits(OerRuntime.consumeBigInteger(bits, false, 0), digits, type) : "";
  const zone = TimeValue.timeZone(row);
  const difference = zone === "LD" ? OerRuntime.consumeInteger(bits, true, 2) : 0;
  require(hours <= 24 && minutes <= 59 && seconds <= 60 && Math.abs(difference) <= 900, () => `${type} has a time out of range`);
  return { hours, minutes, seconds, fraction, zone, difference };
}

function appendTimeOfDay(bits: BitBuffer, time: TimeOfDay, row: number, type: string): void {
  bits.append(time.hours, 8);
  if (time.minutes >= 0) bits.append(time.minutes, 8);
  if (time.seconds >= 0) bits.append(time.seconds, 8);
  if (row >= 24) OerRuntime.appendBigInteger(bits, BigInt(time.fraction), false, 0, type);
  if (time.zone === "LD") OerRuntime.appendInteger(bits, time.difference, true, 2, type);
}

// DURATION-INTERVAL-ENCODING (X.696 29.4): the components that are present, those that are zero
// only if no less significant one is (29.4.4), and the fraction of the least significant one
function consumeDuration(bits: BitBuffer, type: string): TimeDuration {
  const present = OerRuntime.consumeInteger(bits, false, 1);
  const parts: number[] = [];
  for (let k = 0; k < 7; k++) parts.push((present & (0x80 >>> k)) !== 0 ? OerRuntime.consumeInteger(bits, false, 0) : -1);
  let fraction = "";
  if ((present & 1) !== 0) {
    const digits = OerRuntime.consumeInteger(bits, false, 0);
    require(digits >= 1 && digits <= 1000, () => `${type} has a fraction of ${digits} digits`);
    fraction = fractionDigits(OerRuntime.consumeBigInteger(bits, false, 0), digits, type);
  }
  require(parts.some((p) => p >= 0) && (parts[2]! < 0 || parts.every((p, k) => k === 2 || p < 0)), () => `${type} isn't a duration`);
  return { parts, fraction };
}

function appendDuration(bits: BitBuffer, duration: TimeDuration, type: string): void {
  let least = -1;
  duration.parts.forEach((p, k) => {
    if (p >= 0) least = k;
  });
  const sent = duration.parts.map((p, k) => p > 0 || (k === least && p === 0));
  let present = duration.fraction === "" ? 0 : 1;
  sent.forEach((it, k) => {
    if (it) present |= 0x80 >>> k;
  });
  bits.append(present, 8);
  sent.forEach((it, k) => {
    if (it) OerRuntime.appendInteger(bits, duration.parts[k]!, false, 0, type);
  });
  if (duration.fraction !== "") {
    OerRuntime.appendInteger(bits, duration.fraction.length, false, 0, type);
    OerRuntime.appendBigInteger(bits, BigInt(duration.fraction), false, 0, type);
  }
}
