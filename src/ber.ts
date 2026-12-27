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
import { TimeValue } from "./times.ts";
import { BitString, type EnumItem, ObjectIdentifiers, Octets, fromUtf8, item, known, safeNumber, ucsCharacter, unknownItem, unsupported, utf8 } from "./values.ts";

/** What reads and writes the values of a type in BER: the generated codec of the type. */
export interface BerType<T> {
  decodeBer(bits: BitBuffer): T;
  encodeBer(bits: BitBuffer, value: T): void;
}

/**
 * BER (X.690) with the generated codec of a type.  It writes definite lengths, primitive strings
 * and the fewest octets, as DER does apart from the order of a SET OF, and reads any BER.  Der
 * writes and reads DER.
 */
export const Ber = {
  decode<T>(type: BerType<T>, bytes: Uint8Array): T {
    return type.decodeBer(BitBuffer.wrap(bytes));
  },

  encode<T>(type: BerType<T>, value: T): Uint8Array {
    const bits = new BitBuffer();
    type.encodeBer(bits, value);
    return bits.toByteArray();
  },

  decodeHex<T>(type: BerType<T>, hex: string): T {
    return Ber.decode(type, hexToBytes(hex));
  },

  encodeHex<T>(type: BerType<T>, value: T): string {
    return toHex(Ber.encode(type, value));
  },
};

/**
 * DER (X.690 clauses 10 and 11) with the generated BER codec of a type.  It writes what Ber writes
 * with the items of a SET OF in the order of their encodings, and refuses to read BER in another
 * form.
 */
export const Der = {
  decode<T>(type: BerType<T>, bytes: Uint8Array): T {
    const bits = BitBuffer.wrap(bytes);
    bits.strict = true;
    const value = type.decodeBer(bits);
    require(bits.isEmpty, () => `${bits.length / 8} octets after the value`);
    return value;
  },

  encode<T>(type: BerType<T>, value: T): Uint8Array {
    const bits = new BitBuffer();
    bits.strict = true;
    type.encodeBer(bits, value);
    return bits.toByteArray();
  },

  decodeHex<T>(type: BerType<T>, hex: string): T {
    return Der.decode(type, hexToBytes(hex));
  },

  encodeHex<T>(type: BerType<T>, value: T): string {
    return toHex(Der.encode(type, value));
  },
};

function require(condition: boolean, message: () => string): asserts condition {
  if (!condition) throw new RangeError(message());
}

const CLASS = 2 ** 32;
const INDEFINITE = -1;

interface Header {
  readonly tag: number;
  readonly constructed: boolean;
  readonly length: number;
}

function tagClass(tag: number): number {
  return Math.floor(tag / CLASS);
}

function tagNumber(tag: number): number {
  return tag % CLASS;
}

// Identifier octets, X.690 8.1.2
function appendIdentifier(bits: BitBuffer, tag: number, constructed: boolean): void {
  const leading = tagClass(tag) * 64 + (constructed ? 0x20 : 0);
  const number = tagNumber(tag);
  if (number < 31) {
    bits.append(leading + number, 8);
    return;
  }
  bits.append(leading + 0x1f, 8);
  const groups: number[] = [];
  let value = number;
  do {
    groups.unshift(value % 128);
    value = Math.floor(value / 128);
  } while (value !== 0);
  groups.forEach((group, i) => bits.append(i < groups.length - 1 ? group | 0x80 : group, 8));
}

// Length octets, X.690 8.1.3, in the definite form with the fewest octets
function appendLength(bits: BitBuffer, length: number): void {
  if (length < 128) {
    bits.append(length, 8);
    return;
  }
  const octets = Octets.unsigned(length);
  bits.append(0x80 | octets.length, 8);
  bits.append(octets);
}

function consumeHeader(bits: BitBuffer): Header {
  const first = bits.consumeLong(8);
  let number = first & 0x1f;
  if (number === 31) {
    number = 0;
    let octet: number;
    do {
      octet = bits.consumeLong(8);
      require(number < 2 ** 25, () => "A tag number is too large");
      number = number * 128 + (octet & 0x7f);
    } while ((octet & 0x80) !== 0);
  }
  const tag = (first >>> 6) * CLASS + number;
  const constructed = (first & 0x20) !== 0;
  const length = bits.consumeLong(8);
  if (length < 128) {
    return { tag, constructed, length };
  }
  if (length === 128) {
    require(constructed, () => `${BerRuntime.tagText(tag)} has an indefinite length and isn't constructed`);
    require(!bits.strict, () => `${BerRuntime.tagText(tag)} has an indefinite length, which isn't DER`);
    return { tag, constructed: true, length: INDEFINITE };
  }
  const octets = bits.consumeBytes(length & 0x7f);
  const value = safeNumber(Octets.unsignedValue(octets), "A length");
  // X.690 10.1: the length in the fewest octets
  require(!bits.strict || (value >= 128 && octets[0] !== 0),
    () => `${BerRuntime.tagText(tag)} has its length in more octets than DER allows`);
  return { tag, constructed, length: value };
}

// X.690 8.3.2: a number in the fewest octets, in BER as in DER
function fewest(bits: BitBuffer, content: Uint8Array, type: string): void {
  require(content.length < 2 || !((content[0] === 0 && (content[1]! & 0x80) === 0) ||
    (content[0] === 0xff && (content[1]! & 0x80) !== 0)), () => `${type} has a number in more octets than it needs`);
}

// The number of octets of the encoding that starts at an octet of the buffer, which stays
function encodingOctets(bits: BitBuffer, from: number): number {
  let at = from;
  if ((bits.peekOctet(at++) & 0x1f) === 31) {
    while ((bits.peekOctet(at++) & 0x80) !== 0) {
      // The octets of a tag number
    }
  }
  const length = bits.peekOctet(at++);
  if (length < 128) {
    return at - from + length;
  }
  if (length === 128) {
    return at - from + contentOctets(bits, at) + 2;
  }
  let octets = 0;
  for (let i = 0; i < (length & 0x7f); i++) {
    octets = octets * 256 + bits.peekOctet(at++);
    require(octets <= 2 ** 31 - 1, () => "A length is too large");
  }
  return at - from + octets;
}

// The number of octets up to the end-of-contents octets of an indefinite length
function contentOctets(bits: BitBuffer, from: number): number {
  let at = from;
  while (bits.peekOctet(at) !== 0 || bits.peekOctet(at + 1) !== 0) {
    at += encodingOctets(bits, at);
  }
  return at - from;
}

function content(bits: BitBuffer, header: Header): BitBuffer {
  if (header.length !== INDEFINITE) {
    return bits.consume(header.length * 8);
  }
  const inside = bits.consume(contentOctets(bits, 0) * 8);
  bits.consume(16);
  return inside;
}

function expect(header: Header, tag: number, type: string): void {
  require(header.tag === tag,
    () => `${type} has the tag ${BerRuntime.tagText(tag)}, and ${BerRuntime.tagText(header.tag)} was read`);
}

function appendPrimitive(bits: BitBuffer, tag: number, contents: Uint8Array): void {
  appendIdentifier(bits, tag, false);
  appendLength(bits, contents.length);
  bits.append(contents);
}

function consumePrimitive(bits: BitBuffer, tag: number, type: string): Uint8Array {
  const header = consumeHeader(bits);
  expect(header, tag, type);
  require(!header.constructed, () => `${type} is a constructed encoding`);
  return bits.consumeBytes(header.length);
}

// The contents of a string, which may be in pieces (X.690 8.7.3): those of each piece in order.
// A piece has the universal tag of OCTET STRING, or of BIT STRING, whatever the tag of the
// string (8.6.4.1 and 8.7.3.2, NOTE 2; 8.23.3)
function pieces(bits: BitBuffer, header: Header, piece: number, into: Uint8Array[]): void {
  require(!header.constructed || !bits.strict, () => "A string in pieces isn't DER");
  if (!header.constructed) {
    into.push(bits.consumeBytes(header.length));
    return;
  }
  const inside = content(bits, header);
  while (!inside.isEmpty) {
    const inner = consumeHeader(inside);
    require(inner.tag === piece,
      () => `A piece of a string has the tag ${BerRuntime.tagText(inner.tag)}, not ${BerRuntime.tagText(piece)}`);
    pieces(inside, inner, piece, into);
  }
}

function consumeString(bits: BitBuffer, tag: number, type: string, piece = 4): Uint8Array[] {
  const header = consumeHeader(bits);
  expect(header, tag, type);
  const into: Uint8Array[] = [];
  pieces(bits, header, piece, into);
  return into;
}

// The encodings one after the other in a buffer, which stays
function encodings(contents: BitBuffer): Uint8Array[] {
  const encodings: Uint8Array[] = [];
  const rest = BitBuffer.wrap(contents.toByteArray());
  while (!rest.isEmpty) {
    encodings.push(rest.consumeBytes(encodingOctets(rest, 0)));
  }
  return encodings;
}

function place(tag: number, places: readonly number[]): number {
  for (let i = 0; i < places.length; i += 2) {
    if (places[i] === tag) return places[i + 1]!;
  }
  return Number.MAX_SAFE_INTEGER;
}

function join(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const all = new Uint8Array(parts.reduce((sum, it) => sum + it.length, 0));
  let at = 0;
  for (const piece of parts) {
    all.set(piece, at);
    at += piece.length;
  }
  return all;
}

/**
 * What generated BER codecs call: the steps that are the same for every type.  A tag is a number
 * with its class above its 32 low bits, eg BerRuntime.APPLICATION + 3.
 */
export const BerRuntime = {
  UNIVERSAL: 0,
  APPLICATION: CLASS,
  CONTEXT: 2 * CLASS,
  PRIVATE: 3 * CLASS,

  /** The tag of a buffer with nothing left */
  NONE: -1,

  tagText(tag: number): string {
    if (tag === BerRuntime.NONE) return "the end";
    const number = tagNumber(tag);
    switch (tagClass(tag)) {
      case 0:
        return `[UNIVERSAL ${number}]`;
      case 1:
        return `[APPLICATION ${number}]`;
      case 2:
        return `[${number}]`;
      default:
        return `[PRIVATE ${number}]`;
    }
  },

  /** The tag of the next encoding, which stays, or NONE at the end of the buffer. */
  peekTag(bits: BitBuffer): number {
    if (bits.isEmpty) return BerRuntime.NONE;
    const first = bits.peekOctet(0);
    let number = first & 0x1f;
    if (number === 31) {
      number = 0;
      let at = 1;
      let octet: number;
      do {
        octet = bits.peekOctet(at++);
        number = number * 128 + (octet & 0x7f);
      } while ((octet & 0x80) !== 0);
    }
    return (first >>> 6) * CLASS + number;
  },

  /** The contents of a constructed encoding, as a buffer to read what is in it from. */
  enter(bits: BitBuffer, tag: number, type: string): BitBuffer {
    const header = consumeHeader(bits);
    expect(header, tag, type);
    require(header.constructed, () => `${type} isn't a constructed encoding`);
    return content(bits, header);
  },

  /** After the last thing that this version knows was read from the contents. */
  leave(contents: BitBuffer, type: string): void {
    require(contents.isEmpty, () => `${type} has ${contents.length / 8} octets after its last component`);
  },

  /** Reads past an encoding. */
  skip(bits: BitBuffer): void {
    bits.consume(encodingOctets(bits, 0) * 8);
  },

  /** Reads past what a later version of a type added after its last component. */
  skipRest(contents: BitBuffer): void {
    contents.consume(contents.length);
  },

  isEmpty(bits: BitBuffer): boolean {
    return bits.isEmpty;
  },

  /** The value of an open type, which is an encoding with its tag and length. */
  consumeOpenType(bits: BitBuffer): BitBuffer {
    return bits.consume(encodingOctets(bits, 0) * 8);
  },

  appendOpenType(bits: BitBuffer, contents: BitBuffer): void {
    bits.append(contents);
  },

  appendConstructed(bits: BitBuffer, tag: number, contents: BitBuffer): void {
    appendIdentifier(bits, tag, true);
    appendLength(bits, contents.length / 8);
    bits.append(contents);
  },

  /** A buffer for the contents of a constructed encoding, as strict as the one they go to. */
  buffer(outer: BitBuffer): BitBuffer {
    const buffer = new BitBuffer();
    buffer.strict = outer.strict;
    return buffer;
  },

  /** A SET OF, whose items DER has in the order of their encodings (X.690 11.6). */
  appendSetOf(bits: BitBuffer, tag: number, contents: BitBuffer): void {
    if (!bits.strict) {
      BerRuntime.appendConstructed(bits, tag, contents);
      return;
    }
    const items = encodings(contents);
    items.sort((a, b) => {
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const difference = (a[i] ?? 0) - (b[i] ?? 0);
        if (difference !== 0) return difference;
      }
      return 0;
    });
    const sorted = new BitBuffer();
    items.forEach((it) => sorted.append(it));
    BerRuntime.appendConstructed(bits, tag, sorted);
  },

  /**
   * A SET whose order in DER isn't known until the value is: one with an untagged CHOICE, which
   * goes where the tag of its alternative puts it (X.690 10.3), or an open type.  DER has the
   * components in the order of their tags, and so does BER here, as for any other SET.
   */
  appendSet(bits: BitBuffer, tag: number, contents: BitBuffer): void {
    const keyed = encodings(contents).map((it) => ({ it, tag: BerRuntime.peekTag(BitBuffer.wrap(it)) }));
    keyed.sort((a, b) => a.tag - b.tag);
    const sorted = new BitBuffer();
    keyed.forEach((part) => sorted.append(part.it));
    BerRuntime.appendConstructed(bits, tag, sorted);
  },

  /**
   * The contents of a SET such as appendSet writes, in the order the codec reads them in, which
   * places an untagged CHOICE by its least tag.  BER may send the components in any order.
   *
   * @param places Pairs of a tag and the place of the component that begins with it.  An encoding
   *     with another tag, eg an open type or an addition of a later version, goes last.
   */
  orderSet(contents: BitBuffer, places: readonly number[]): BitBuffer {
    const components = encodings(contents);
    const keyed = components.map((it) => ({ it, place: place(BerRuntime.peekTag(BitBuffer.wrap(it)), places) }));
    keyed.sort((a, b) => a.place - b.place);
    if (keyed.every((part, i) => part.it === components[i])) return contents;
    const joined = new BitBuffer();
    keyed.forEach((part) => joined.append(part.it));
    const ordered = BitBuffer.wrap(joined.toByteArray());
    ordered.strict = contents.strict;
    return ordered;
  },

  /** The contents of an OCTET STRING that are the encoding of a value (CONTAINING). */
  enterContained(bits: BitBuffer, tag: number, type: string): BitBuffer {
    return BitBuffer.wrap(join(consumeString(bits, tag, type)));
  },

  /** The contents of a BIT STRING that are the encoding of a value, which is whole octets. */
  enterContainedBits(bits: BitBuffer, tag: number, type: string): BitBuffer {
    const parts = consumeString(bits, tag, type, 3);
    require(parts.every((it) => it.length > 0 && it[0] === 0), () => `The BIT STRING of ${type} doesn't contain whole octets`);
    return BitBuffer.wrap(join(parts.map((it) => it.subarray(1))));
  },

  appendContained(bits: BitBuffer, tag: number, contents: BitBuffer): void {
    appendPrimitive(bits, tag, contents.toByteArray());
  },

  appendContainedBits(bits: BitBuffer, tag: number, contents: BitBuffer): void {
    const octets = contents.toByteArray();
    const withUnused = new Uint8Array(octets.length + 1);
    withUnused.set(octets, 1);
    appendPrimitive(bits, tag, withUnused);
  },

  // X.690 8.3: two's complement in the fewest octets, for an INTEGER held as a number
  consumeInteger(bits: BitBuffer, tag: number, type: string): number {
    return safeNumber(BerRuntime.consumeBigInteger(bits, tag, type), `${type} value`);
  },

  appendInteger(bits: BitBuffer, tag: number, number: number | bigint): void {
    appendPrimitive(bits, tag, Octets.signed(number));
  },

  /** An INTEGER held as a bigint. */
  consumeBigInteger(bits: BitBuffer, tag: number, type: string): bigint {
    const contents = consumePrimitive(bits, tag, type);
    require(contents.length > 0, () => `${type} has no contents octets`);
    fewest(bits, contents, type);
    return Octets.signedValue(contents);
  },

  appendBigInteger(bits: BitBuffer, tag: number, number: bigint): void {
    appendPrimitive(bits, tag, Octets.signed(number));
  },

  consumeBoolean(bits: BitBuffer, tag: number, type: string): boolean {
    const contents = consumePrimitive(bits, tag, type);
    require(contents.length === 1, () => `${type} has ${contents.length} contents octets`);
    require(!bits.strict || contents[0] === 0 || contents[0] === 0xff, () => `${type} is neither 00 nor FF`);
    return contents[0] !== 0;
  },

  appendBoolean(bits: BitBuffer, tag: number, value: boolean): void {
    appendPrimitive(bits, tag, Uint8Array.of(value ? 0xff : 0));
  },

  consumeNull(bits: BitBuffer, tag: number, type: string): null {
    require(consumePrimitive(bits, tag, type).length === 0, () => `${type} has contents octets`);
    return null;
  },

  appendNull(bits: BitBuffer, tag: number): void {
    appendPrimitive(bits, tag, new Uint8Array(0));
  },

  // X.690 8.4: the value of the item as an INTEGER
  consumeEnumerated<T extends string>(bits: BitBuffer, tag: number, items: readonly EnumItem[], type: string): T {
    const number = BerRuntime.consumeInteger(bits, tag, type);
    const found = items.find((it) => it.number === number) ?? unknownItem(items);
    if (found === undefined) {
      throw new RangeError(`${type} has no item with the value ${number}`);
    }
    return found.name as T;
  },

  known,

  appendEnumerated(bits: BitBuffer, tag: number, number: number): void {
    BerRuntime.appendInteger(bits, tag, number);
  },

  consumeOctetString(bits: BitBuffer, tag: number, type: string): Uint8Array {
    return join(consumeString(bits, tag, type)).slice();
  },

  appendOctetString(bits: BitBuffer, tag: number, value: Uint8Array): void {
    appendPrimitive(bits, tag, value);
  },

  /** ANY of X.208: the next encoding as it is, whatever its tag. */
  consumeAny(bits: BitBuffer): Uint8Array {
    return bits.consume(encodingOctets(bits, 0) * 8).toByteArray();
  },

  appendAny(bits: BitBuffer, value: Uint8Array, type: string): void {
    require(value.length > 0, () => `${type} has no octets: an ANY is the encoding of a value`);
    bits.append(value);
  },

  /**
   * X.690 8.6: the number of unused bits of the last octet, then the bits.
   *
   * @param namedSize The size a value with named bits is filled up to, or 0
   */
  consumeBitString(bits: BitBuffer, tag: number, namedSize: number, type: string): BitString {
    const parts = consumeString(bits, tag, type, 3);
    require(parts.every((it) => it.length > 0), () => `${type} has no octet with its unused bits`);
    // X.690 8.6.4: whole octets in each piece but the last
    require(parts.slice(0, -1).every((it) => it[0] === 0), () => `${type} has unused bits in a piece before the last`);
    // Zero pieces are the empty string (8.6.3)
    const unused = parts.length === 0 ? 0 : parts[parts.length - 1]![0]!;
    const octets = join(parts.map((it) => it.subarray(1)));
    require(unused >= 0 && unused <= 7 && unused <= octets.length * 8,
      () => `${type} has ${unused} unused bits in ${octets.length} octets`);
    require(!bits.strict || unused === 0 || (octets[octets.length - 1]! & ((1 << unused) - 1)) === 0,
      () => `${type} has unused bits that aren't zero`);
    const value = new BitString(octets, octets.length * 8 - unused);
    return value.size < namedSize ? value.resized(namedSize) : value;
  },

  /** @param named Whether the type has named bits, so that trailing zero bits aren't sent */
  appendBitString(bits: BitBuffer, tag: number, value: BitString, named: boolean): void {
    let length = value.size;
    if (named) {
      while (length > 0 && !value.get(length - 1)) {
        length--;
      }
    }
    const octets = value.resized(length).toByteArray();
    const contents = new Uint8Array(octets.length + 1);
    contents[0] = octets.length * 8 - length;
    contents.set(octets, 1);
    appendPrimitive(bits, tag, contents);
  },

  /** A character string, as UTF-8. */
  consumeText(bits: BitBuffer, tag: number, type: string): string {
    return fromUtf8(join(consumeString(bits, tag, type)));
  },

  appendText(bits: BitBuffer, tag: number, text: string): void {
    appendPrimitive(bits, tag, utf8(text));
  },

  /**
   * A string type whose characters have a fixed number of octets (X.690 8.23): 2 for BMPString, 4
   * for UniversalString, and 1 for TeletexString and the others of before Unicode (ISO 8859-1).
   */
  consumeWideText(bits: BitBuffer, tag: number, octets: number, type: string): string {
    const contents = join(consumeString(bits, tag, type));
    require(contents.length % octets === 0, () => `${type} has ${contents.length} octets, which isn't whole characters`);
    let text = "";
    for (let i = 0; i < contents.length; i += octets) {
      let point = 0;
      for (let j = 0; j < octets; j++) {
        point = point * 256 + contents[i + j]!;
      }
      text += ucsCharacter(point);
    }
    return text;
  },

  appendWideText(bits: BitBuffer, tag: number, text: string, octets: number): void {
    const contents: number[] = [];
    const points: number[] = [];
    if (octets === 4) {
      for (const ch of text) points.push(ch.codePointAt(0)!);
    } else {
      for (let i = 0; i < text.length; i++) points.push(text.charCodeAt(i));
    }
    for (const point of points) {
      require(octets > 1 || point <= 0xff, () => `A string of one octet a character can't hold U+${point.toString(16)}`);
      for (let j = octets - 1; j >= 0; j--) {
        contents.push(Math.floor(point / 256 ** j) & 0xff);
      }
    }
    appendPrimitive(bits, tag, Uint8Array.from(contents));
  },

  /** @return The arcs as numbers with dots, eg 2.999.12 */
  consumeObjectIdentifier(bits: BitBuffer, tag: number, relative: boolean, type: string): string {
    return ObjectIdentifiers.text(consumePrimitive(bits, tag, type), relative, bits.strict);
  },

  appendObjectIdentifier(bits: BitBuffer, tag: number, arcs: string, relative: boolean): void {
    appendPrimitive(bits, tag, ObjectIdentifiers.octets(arcs, relative));
  },

  /**
   * TIME or a useful time type (X.690 8.26): the value notation, less the characters that the
   * universal type of kind leaves out, in the canonical form of DER where the reader is strict
   * (11.9).  The value is in that form.
   */
  consumeTime(bits: BitBuffer, tag: number, kind: number, type: string): string {
    const text = TimeValue.notation(fromUtf8(consumePrimitive(bits, tag, type)), kind);
    const canonical = TimeValue.canonical(text);
    require(!bits.strict || canonical === text, () => `${type} isn't in the canonical form of DER (X.690 11.9)`);
    return canonical;
  },

  appendTime(bits: BitBuffer, tag: number, kind: number, value: string): void {
    appendPrimitive(bits, tag, utf8(TimeValue.contents(TimeValue.canonical(value), kind)));
  },

  /** REAL (X.690 8.5), whose contents are in the form of DER where the reader is strict (11.3). */
  consumeReal(bits: BitBuffer, tag: number, type: string): Asn1Real {
    return Reals.value(consumePrimitive(bits, tag, type), bits.strict);
  },

  appendReal(bits: BitBuffer, tag: number, value: Asn1Real): void {
    appendPrimitive(bits, tag, Reals.octets(value));
  },

  item,

  unsupported,
};
