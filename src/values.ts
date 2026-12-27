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

import { hexToBytes, toHex } from "./bit-buffer.ts";
import { Asn1Real } from "./reals.ts";

/** Whether two values of an OCTET STRING have the same octets. */
export function octetsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * The value of a BIT STRING: a number of bits, the first of which is the most significant bit of
 * the first octet.  The bits after the last one are zero, so that equal values have equal octets.
 */
export class BitString {
  readonly octets: Uint8Array;
  readonly size: number;

  constructor(octets: Uint8Array, size: number) {
    if (!(size >= 0 && size <= octets.length * 8)) {
      throw new RangeError(`${size} bits don't fit in ${octets.length} octets`);
    }
    const count = (size + 7) >>> 3;
    const copy = new Uint8Array(count);
    copy.set(octets.subarray(0, count));
    const partial = size & 7;
    if (partial !== 0) {
      copy[count - 1] = copy[count - 1]! & (0xff << (8 - partial));
    }
    this.octets = copy;
    this.size = size;
  }

  /** Whether the bit is set.  A bit past the end isn't. */
  get(index: number): boolean {
    if (index < 0) {
      throw new RangeError(`bitIndex < 0: ${index}`);
    }
    return index < this.size && (this.octets[index >>> 3]! & (0x80 >>> (index & 7))) !== 0;
  }

  /** The bits in whole octets, the rest of the last octet zero. */
  toByteArray(): Uint8Array {
    return this.octets.slice();
  }

  toHex(): string {
    return toHex(this.octets);
  }

  toBinaryString(): string {
    let text = "";
    for (let i = 0; i < this.size; i++) {
      text += this.get(i) ? "1" : "0";
    }
    return text;
  }

  /** The same value with the bit set or cleared. */
  with(index: number, set: boolean): BitString {
    if (index < 0 || index >= this.size) {
      throw new RangeError(`There is no bit ${index} in ${this.size} bits`);
    }
    const changed = this.octets.slice();
    const mask = 0x80 >>> (index & 7);
    changed[index >>> 3] = set ? changed[index >>> 3]! | mask : changed[index >>> 3]! & ~mask;
    return new BitString(changed, this.size);
  }

  /** The same bits with zeros added or bits dropped at the end. */
  resized(size: number): BitString {
    const octets = new Uint8Array((size + 7) >>> 3);
    octets.set(this.octets.subarray(0, octets.length));
    return new BitString(octets, size);
  }

  equals(other: BitString): boolean {
    return this.size === other.size && octetsEqual(this.octets, other.octets);
  }

  toString(): string {
    return this.toBinaryString();
  }

  static fromBinaryString(bits: string): BitString {
    const octets = new Uint8Array((bits.length + 7) >>> 3);
    for (let i = 0; i < bits.length; i++) {
      const bit = bits[i];
      if (bit === "1") {
        octets[i >>> 3] = octets[i >>> 3]! | (0x80 >>> (i & 7));
      } else if (bit !== "0") {
        throw new RangeError(`Not a binary string: ${bits}`);
      }
    }
    return new BitString(octets, bits.length);
  }

  /** All the bits of the octets. */
  static fromHex(hex: string): BitString {
    const octets = hexToBytes(hex);
    return new BitString(octets, octets.length * 8);
  }

  /** A value of the size with the listed bits set, eg the named bits of the type. */
  static of(size: number, ...set: number[]): BitString {
    const octets = new Uint8Array((size + 7) >>> 3);
    for (const bit of set) {
      if (!(bit >= 0 && bit < size)) {
        throw new RangeError(`There is no bit ${bit} in ${size} bits`);
      }
      octets[bit >>> 3] = octets[bit >>> 3]! | (0x80 >>> (bit & 7));
    }
    return new BitString(octets, size);
  }
}

/**
 * A range of values or sizes as an encoding uses it, in numbers.
 *
 * @param min The lower bound, or null if there is none
 * @param max The upper bound, or null if there is none
 * @param extensible Whether values outside the bounds are allowed
 */
export class Bounds {
  readonly min: number | null;
  readonly max: number | null;
  readonly extensible: boolean;

  constructor(min: number | null, max: number | null, extensible = false) {
    this.min = min;
    this.max = max;
    this.extensible = extensible;
  }

  contains(value: number): boolean {
    return (this.min === null || value >= this.min) && (this.max === null || value <= this.max);
  }
}

/** A range of the values of an INTEGER held as a bigint. */
export class BigBounds {
  readonly min: bigint | null;
  readonly max: bigint | null;
  readonly extensible: boolean;

  constructor(min: bigint | null, max: bigint | null, extensible = false) {
    this.min = min;
    this.max = max;
    this.extensible = extensible;
  }

  contains(value: bigint): boolean {
    return (this.min === null || value >= this.min) && (this.max === null || value <= this.max);
  }
}

/** An item of an ENUMERATED: its name, its value, and whether it comes after the extension marker. */
export interface EnumItem {
  readonly name: string;
  readonly number: number;
  readonly extension: boolean;
}

/** What an item that a later version added to an extensible ENUMERATED is read as.  No identifier has a $. */
export const UNKNOWN_ITEM = "$unknown";

/** The last of the items of an ENUMERATED if it is the one for an unknown item, which an extensible type has. */
export function unknownItem(items: readonly EnumItem[]): EnumItem | undefined {
  const last = items[items.length - 1];
  return last?.name === UNKNOWN_ITEM ? last : undefined;
}

/** An item to write, which an unknown one can't be. */
export function known<T extends string>(value: T, type: string): T {
  if (value === UNKNOWN_ITEM) throw new RangeError(`An unknown item of ${type} can't be written`);
  return value;
}

/** A number as a number, which it has to be exactly. */
export function safeNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError(`${what} ${value} is past what a number holds exactly`);
  }
  return Number(value);
}

/** Numbers as octets, the most significant first. */
export const Octets = {
  /** A number in two's complement in the fewest octets. */
  signed(number: bigint | number): Uint8Array {
    let value = BigInt(number);
    const octets: number[] = [];
    for (;;) {
      const octet = Number(value & 0xffn);
      octets.unshift(octet);
      value >>= 8n;
      if ((value === 0n && (octet & 0x80) === 0) || (value === -1n && (octet & 0x80) !== 0)) break;
    }
    return Uint8Array.from(octets);
  },

  signedValue(octets: Uint8Array): bigint {
    let value = 0n;
    for (const octet of octets) {
      value = (value << 8n) | BigInt(octet);
    }
    return octets.length > 0 && (octets[0]! & 0x80) !== 0 ? value - (1n << BigInt(octets.length * 8)) : value;
  },

  /** A number that isn't negative in the fewest octets, at least one. */
  unsigned(number: bigint | number): Uint8Array {
    let value = BigInt(number);
    if (value < 0n) {
      throw new RangeError(`${value} is negative`);
    }
    const octets: number[] = [];
    do {
      octets.unshift(Number(value & 0xffn));
      value >>= 8n;
    } while (value !== 0n);
    return Uint8Array.from(octets);
  },

  unsignedValue(octets: Uint8Array): bigint {
    let value = 0n;
    for (const octet of octets) {
      value = (value << 8n) | BigInt(octet);
    }
    return value;
  },
};

// The octets of a number after a length, one at least (X.691 11.3.6, 11.4.6)
export function wholeNumber(octets: Uint8Array): Uint8Array {
  if (octets.length === 0) throw new RangeError("A whole number has a length of 0");
  return octets;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/**
 * The text of the octets of a character string read as UTF-8 (X.690 8.23.10, ISO/IEC 10646 Annex D: a
 * character in one to four octets, RFC 3629), which aren't read when they aren't UTF-8.
 */
export function fromUtf8(octets: Uint8Array): string {
  try {
    return decoder.decode(octets);
  } catch {
    throw new RangeError("A string isn't UTF-8");
  }
}

/**
 * A cell of ISO/IEC 10646 of a BMPString or UniversalString as text, read only when it is a
 * character: not past U+10FFFF, and not a cell that UTF-16 uses for the characters past the Basic
 * Multilingual Plane (X.680 41.15).
 */
export function ucsCharacter(point: number): string {
  if (!(point >= 0 && point <= 0x10ffff) || (point >= 0xd800 && point <= 0xdfff)) {
    throw new RangeError(`A string has U+${point.toString(16).toUpperCase().padStart(4, "0")}, which isn't a character`);
  }
  return String.fromCodePoint(point);
}

/**
 * The contents octets of an OBJECT IDENTIFIER or RELATIVE-OID in BER (X.690 8.19 and 8.20), which
 * UPER and OER write after a length.  The value is the arcs as numbers with dots, eg 2.999.12.
 */
export const ObjectIdentifiers = {
  /** @param relative Whether the value is a RELATIVE-OID, whose first two arcs aren't one number */
  octets(text: string, relative: boolean): Uint8Array {
    const arcs = text.trim().split(".").map((it) => {
      const arc = it.trim();
      if (!/^[0-9]+$/.test(arc)) {
        throw new RangeError(`Object identifier value ${text} isn't numbers separated by dots`);
      }
      return BigInt(arc);
    });
    const octets: number[] = [];
    let next = 0;
    if (!relative) {
      // The first two arcs are one number
      if (arcs.length < 2) {
        throw new RangeError(`OBJECT IDENTIFIER value ${text} has fewer than two arcs`);
      }
      appendSubidentifier(octets, arcs[0]! * 40n + arcs[1]!);
      next = 2;
    }
    for (let i = next; i < arcs.length; i++) {
      appendSubidentifier(octets, arcs[i]!);
    }
    return Uint8Array.from(octets);
  },

  /**
   * @param fewest Whether a subidentifier has to be in the fewest octets, as in DER (X.690 8.19.2: it doesn't
   *     start with 80), which a reader of BER doesn't ask for
   */
  text(octets: Uint8Array, relative: boolean, fewest = false): string {
    const arcs: bigint[] = [];
    let number = 0n;
    let start = true;
    for (const octet of octets) {
      if (fewest && start && octet === 0x80) throw new RangeError("A subidentifier is in more octets than it needs");
      number = (number << 7n) | BigInt(octet & 0x7f);
      start = (octet & 0x80) === 0;
      if ((octet & 0x80) === 0) {
        if (!relative && arcs.length === 0) {
          // X.690 8.19.4: the first arc is 0, 1 or 2, and only 2 has second arcs over 39
          const first = number / 40n < 2n ? number / 40n : 2n;
          arcs.push(first, number - first * 40n);
        } else {
          arcs.push(number);
        }
        number = 0n;
      }
    }
    if (!start) throw new RangeError("An object identifier ends before its last subidentifier does");
    // A value has an arc at least
    if (octets.length === 0) throw new RangeError("An object identifier has no subidentifier");
    return arcs.join(".");
  },
};

// Seven bits to an octet, the most significant first, with the top bit set on all but the last
function appendSubidentifier(octets: number[], number: bigint): void {
  const groups: number[] = [];
  let value = number;
  do {
    groups.unshift(Number(value & 0x7fn));
    value >>= 7n;
  } while (value !== 0n);
  groups.forEach((group, i) => octets.push(i < groups.length - 1 ? group | 0x80 : group));
}

const ROOT_ARCS: Record<string, string> = {
  "itu-t": "0",
  ccitt: "0",
  iso: "1",
  "joint-iso-itu-t": "2",
  "joint-iso-ccitt": "2",
};

const SECOND_ARCS: Record<string, Record<string, string>> = {
  "0": {
    recommendation: "0",
    question: "1",
    administration: "2",
    "network-operator": "3",
    "identified-organization": "4",
  },
  "1": { standard: "0", "registration-authority": "1", "member-body": "2", "identified-organization": "3" },
};

/**
 * An object identifier, or a relative one, as its numbers with a dot between them.  The text may
 * have names (X.680 32.3): a number after its name in brackets, and a name alone for the arcs that
 * have one in X.660.  A part with no number is given to fail, which throws.
 */
export function objectIdentifierNumbers(text: string, relative: boolean, fail: (part: string) => never): string {
  if (/^[0-9.]*$/.test(text)) return text;
  const numbers: string[] = [];
  text.split(".").forEach((part, index) => {
    const name = part.split("(")[0]!;
    let number: string | undefined;
    if (/^[0-9]+$/.test(part)) {
      number = part;
    } else if (part.endsWith(")") && part.includes("(")) {
      number = part.substring(name.length + 1, part.length - 1);
    } else if (relative) {
      number = part;
    } else if (index === 0) {
      number = ROOT_ARCS[part];
    } else if (index === 1) {
      number = SECOND_ARCS[numbers[0]!]?.[part];
    } else if (index === 2 && numbers[0] === "0" && numbers[1] === "0" && /^[a-z]$/.test(part)) {
      number = String(part.charCodeAt(0) - 96);
    } else {
      number = part;
    }
    if (number === undefined || !/^[0-9]+$/.test(number)) {
      fail(part);
    }
    numbers.push(number);
  });
  return numbers.join(".");
}

/** What generated code does for a type that no codec could be written for. */
export function unsupported(reason: string): never {
  throw new Error(`Unsupported: ${reason}`);
}

/**
 * The value with the members that are undefined left out, which is how a component that is absent
 * is written in a value that a codec makes.
 */
export function present<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] === undefined) {
      delete value[key];
    }
  }
  return value;
}

/**
 * The item of a list by its number, which has to be one of its items.  A number past the additions of an
 * ENUMERATED is of an item that a later version added.
 */
export function item<T>(items: readonly T[], index: number, type: string): T {
  if (index < 0 || index >= items.length) {
    const last = items[items.length - 1];
    if (index > 0 && last === UNKNOWN_ITEM) return last;
    throw new RangeError(`${type} has no item ${index}`);
  }
  return items[index]!;
}

/**
 * Whether two values are the same value: numbers, bigints, strings and booleans by value, octets and
 * bits by their content, and arrays and objects by what they hold.
 */
export function same(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Object.is(a, b);
  if (a instanceof Asn1Real && b instanceof Asn1Real) return a.equals(b);
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return octetsEqual(a, b);
  if (a instanceof BitString && b instanceof BitString) return a.equals(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => same(item, b[i]));
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !same(value, b.get(key))) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    const keys = Object.keys(a).filter((key) => (a as Record<string, unknown>)[key] !== undefined);
    const others = Object.keys(b).filter((key) => (b as Record<string, unknown>)[key] !== undefined);
    return keys.length === others.length &&
      keys.every((key) => same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  }
  return false;
}
