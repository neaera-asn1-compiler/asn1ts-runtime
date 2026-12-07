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

const PLUS_INFINITY = 0x40;
const MINUS_INFINITY = 0x41;
const NOT_A_NUMBER = 0x42;
const MINUS_ZERO = 0x43;
const NR3 = 0x03;

const MAX_EXPONENT = 100_000;
const ISO_6093 = /^ *([+-]?)([0-9]*)([.,]([0-9]*))?([eE]([+-]?[0-9]+))?$/;
// X.690 11.3.2: no space, a minus or a digit first, no 0 at either end of the mantissa, a point and
// E after it, and an exponent of +0 or one with no 0 first and no plus
const CANONICAL_NR3 = /^-?[1-9]([0-9]*[1-9])?\.E(\+0|-?[1-9][0-9]*)$/;
const REALNUMBER = /^-?[0-9]+(\.[0-9]*)?([eE][+-]?[0-9]+)?$/;
const NUMBER = /^([+-]?)([0-9]*)([.,]([0-9]*))?([eE]([+-]?[0-9]+))?$/;
const MAX_INT = 2147483647;

/**
 * A value of REAL (X.680 clause 21): a base 2 value, 0, -0 or a special value as the IEEE 754 binary64
 * that holds it, or a base 10 value exactly, as its mantissa and exponent, which are other values
 * (21.3) that a binary64 can't always hold.
 */
export class Asn1Real {
  /** The value, or the binary64 nearest a base 10 value, for its order among the values (X.680 51.4.2) */
  readonly double: number;
  /** Of a base 10 value, the mantissa with no 0 at either end, with a minus if it is negative; else null */
  readonly mantissa: string | null;
  /** Of a base 10 value, the exponent of ten that the mantissa is multiplied by */
  readonly exponent: number;

  private constructor(double: number, mantissa: string | null, exponent: number) {
    this.double = double;
    this.mantissa = mantissa;
    this.exponent = exponent;
  }

  get isBase10(): boolean {
    return this.mantissa !== null;
  }

  equals(other: Asn1Real): boolean {
    return this.mantissa === other.mantissa &&
      (this.mantissa !== null ? this.exponent === other.exponent : Reals.same(this.double, other.double));
  }

  toString(): string {
    return Reals.notation(this);
  }

  /** A base 2 value, 0, -0 or a special value. */
  static of(value: number): Asn1Real {
    return new Asn1Real(value, null, 0);
  }

  /**
   * The base 10 value of a realnumber with or without a minus (X.680 12.9 and 21.8), a JSON number or
   * a number of ISO 6093, eg 0.1, -12.75, 6.02E23 or 125.E-2, or mantissa x 10^exponent; 0 or -0 for a
   * zero.
   */
  static base10(text: string | bigint, exponent?: number): Asn1Real {
    const written = typeof text === "bigint" ? `${text}E${exponent ?? 0}` : text.trim();
    const match = NUMBER.exec(written);
    if (match === null) throw new RangeError(`${written} isn't a number`);
    const whole = match[2] ?? "";
    const fraction = match[4] ?? "";
    const power = match[6] ?? "";
    require(whole.length > 0 || fraction.length > 0, () => `${written} has no digits`);
    const all = (whole + fraction).replace(/^0+/, "");
    const negative = match[1] === "-";
    if (all.length === 0) return Asn1Real.of(negative ? -0 : 0);
    const digits = all.replace(/0+$/, "");
    const shift = BigInt(all.length - digits.length - fraction.length);
    const total = (power.length === 0 ? 0n : BigInt(power)) + shift;
    require(total >= BigInt(-MAX_INT - 1) && total <= BigInt(MAX_INT),
      () => `The exponent of ${written} is past what a REAL of base 10 holds`);
    const mantissa = (negative ? "-" : "") + digits;
    return new Asn1Real(Number(`${mantissa}E${total}`), mantissa, Number(total));
  }
}

function require(condition: boolean, message: () => string): asserts condition {
  if (!condition) throw new RangeError(message());
}

function hex(octet: number): string {
  return octet.toString(16).toUpperCase().padStart(2, "0");
}

function isMinusZero(value: number): boolean {
  return value === 0 && 1 / value < 0;
}

function rawBits(value: number): bigint {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return view.getBigUint64(0);
}

function bitLength(number: bigint): number {
  return number === 0n ? 0 : number.toString(2).length;
}

function powerOfTwo(power: number): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, (power + 1023) * 0x100000);
  return view.getFloat64(0);
}

// x x 2^power, which is exact when the result is a binary64: x has at most 53 bits
function times(x: number, power: number): number {
  let result = x;
  let left = power;
  while (left > 1000) {
    result *= powerOfTwo(1000);
    left -= 1000;
    if (!Number.isFinite(result)) return result;
  }
  // Down to the smallest normal number first, so that only the last step can be subnormal
  while (left < -1000) {
    result *= powerOfTwo(-1000);
    left += 1000;
    if (result === 0) return result;
  }
  return result * powerOfTwo(left);
}

// The nearest binary64 to n x 2^power, rounded once, to even on a tie
function scaled(number: bigint, power: number): number {
  if (number === 0n) return 0;
  const length = bitLength(number);
  const top = length - 1 + power;
  if (top > 1023) return Infinity;
  const keep = top >= -1022 ? 53 : 53 + (top + 1022);
  if (keep < 0) return 0;
  let rounded = number;
  let exponent = power;
  const drop = length - keep;
  if (drop > 0) {
    const d = BigInt(drop);
    rounded = number >> d;
    const remainder = number & ((1n << d) - 1n);
    const half = 1n << (d - 1n);
    if (remainder > half || (remainder === half && (rounded & 1n) === 1n)) rounded++;
    exponent += drop;
  }
  return times(Number(rounded), exponent);
}

// X.690 8.5.7: M = S x N x 2^F, and the value M x B^E
function binary(octets: Uint8Array, first: number, strict: boolean): number {
  const negative = (first & 0x40) !== 0;
  let shift: number;
  switch ((first >>> 4) & 3) {
    case 0: shift = 1; break;
    case 1: shift = 3; break;
    case 2: shift = 4; break;
    default: throw new RangeError("The base of a REAL is reserved (X.690 8.5.7.2)");
  }
  const scale = (first >>> 2) & 3;
  let at = 1;
  let exponentOctets: number;
  if ((first & 3) < 3) {
    exponentOctets = (first & 3) + 1;
  } else {
    require(octets.length > 1, () => "A REAL ends before the length of its exponent");
    at = 2;
    exponentOctets = octets[1]!;
    require(exponentOctets >= 1, () => "The exponent of a REAL has no octets (X.690 8.5.7.4)");
  }
  require(octets.length >= at + exponentOctets + 1, () => "A REAL ends before its mantissa");
  if (exponentOctets > 1) {
    const nine = (octets[at]! << 1) | (octets[at + 1]! >>> 7);
    require(!strict || (first & 3) !== 3 || (nine !== 0 && nine !== 0x1ff),
      () => "The exponent of a REAL is in more octets than it needs (X.690 8.5.7.4)");
  }
  // An exponent past what a number holds makes the value 0 or an infinity, as one past MAX_EXPONENT does
  let exponent = octets[at]! >= 0x80 ? -1 : 0;
  for (let i = at; i < at + exponentOctets; i++) {
    if (exponent > MAX_EXPONENT || exponent < -MAX_EXPONENT) continue;
    exponent = exponent * 256 + octets[i]!;
  }
  at += exponentOctets;
  while (at < octets.length - 1 && octets[at] === 0) at++;
  // The first 62 bits of N, and a bit for whether any after them is set
  const bitsOfN = (octets.length - at) * 8 - (Math.clz32(octets[at]!) - 24);
  let n = 0n;
  let sticky = false;
  let taken = 0;
  for (let i = at; i < octets.length; i++) {
    for (let bit = 7; bit >= 0; bit--) {
      const set = (octets[i]! >>> bit) & 1;
      if (taken === 0 && set === 0) continue;
      if (taken < 62) {
        n = (n << 1n) | BigInt(set);
        taken++;
      } else if (set !== 0) {
        sticky = true;
      }
    }
  }
  const dropped = Math.max(0, bitsOfN - 62);
  if (dropped > 0) n = (n << 1n) | (sticky ? 1n : 0n);
  const clamped = Math.min(Math.max(exponent, -MAX_EXPONENT), MAX_EXPONENT);
  const power = scale + shift * clamped + Math.max(0, dropped - 1);
  const magnitude = scaled(n, power);
  inRange(magnitude, n !== 0n);
  const value = negative ? -magnitude : magnitude;
  if (strict) {
    const der = Reals.octets(value);
    require(der.length === octets.length && der.every((octet, i) => octet === octets[i]),
      () => "A REAL isn't in the form of DER (X.690 11.3.1)");
  }
  return value;
}

// X.690 8.5.8: the NR1, NR2 or NR3 form of ISO 6093, a value of base 10, or 0 or -0
function decimal(octets: Uint8Array, first: number, strict: boolean): Asn1Real {
  const form = first & 0x3f;
  require(form >= 1 && form <= 3, () => `The decimal form ${hex(first)} of REAL is reserved (X.690 8.5.8)`);
  let text = "";
  for (let i = 1; i < octets.length; i++) text += String.fromCharCode(octets[i]!);
  const match = ISO_6093.exec(text);
  if (match === null) throw new RangeError(`A REAL isn't a number of ISO 6093: ${text}`);
  const whole = match[2] ?? "";
  const fraction = match[4] ?? "";
  require(whole.length > 0 || fraction.length > 0, () => `A REAL has no digits: ${text}`);
  if (strict) {
    require(form === 3 && CANONICAL_NR3.test(text),
      () => `A REAL of base 10 isn't in the NR3 form of DER (X.690 11.3.2): ${text}`);
  }
  return Asn1Real.base10(text);
}

// The number 0.digits x 10^point as JavaScript writes it
function formatted(sign: string, digits: string, point: number): string {
  const k = digits.length;
  if (point >= k && point <= 21) return sign + digits + "0".repeat(point - k);
  if (point >= 1 && point <= 21) return sign + digits.substring(0, point) + "." + digits.substring(point);
  if (point >= -5 && point <= 0) return sign + "0." + "0".repeat(-point) + digits;
  const e = point - 1;
  return sign + (k === 1 ? digits : digits[0] + "." + digits.substring(1)) + "e" + (e >= 0 ? "+" + e : String(e));
}

// A number that isn't 0 and that a binary64 can't hold
function inRange(value: number, nonZero: boolean): void {
  require(Number.isFinite(value), () => "A REAL is larger than a binary64 holds");
  require(!nonZero || value !== 0, () => "A REAL is nearer to 0 than a binary64 holds");
}

/**
 * The values of REAL (X.680 clause 21) and their encodings: the contents octets of X.690 8.5,
 * which BER, PER and OER have, and the text of JER.  A base 2 value is written as DER writes it
 * (X.690 11.3.1), and a base 10 value in the NR3 form (11.3.2); a value of base 8 or 16 that is read
 * is the nearest binary64, and one of base 10 is held exactly (Asn1Real).  A finite value of base 2,
 * 8 or 16 past the largest binary64, or one that isn't 0 and is nearer to 0 than the smallest, is
 * refused, not read as an infinity or a zero, which are other values.
 */
export const Reals = {
  /**
   * The contents octets of DER (X.690 11.3): for a base 10 value the NR3 form with no 0 at either
   * end of the mantissa, eg 125.E-2 (11.3.2), else as for a number.
   */
  octets(value: number | Asn1Real): Uint8Array {
    if (value instanceof Asn1Real) {
      if (value.mantissa === null) return Reals.octets(value.double);
      const text = `${value.mantissa}.E${value.exponent === 0 ? "+0" : value.exponent}`;
      const octets = new Uint8Array(1 + text.length);
      octets[0] = NR3;
      for (let i = 0; i < text.length; i++) octets[1 + i] = text.charCodeAt(i);
      return octets;
    }
    if (Number.isNaN(value)) return Uint8Array.of(NOT_A_NUMBER);
    if (value === Infinity) return Uint8Array.of(PLUS_INFINITY);
    if (value === -Infinity) return Uint8Array.of(MINUS_INFINITY);
    if (value === 0) return isMinusZero(value) ? Uint8Array.of(MINUS_ZERO) : new Uint8Array(0);
    const bits = rawBits(value);
    const biased = Number((bits >> 52n) & 0x7ffn);
    const fraction = bits & 0xfffffffffffffn;
    let mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
    let exponent = biased === 0 ? -1074 : biased - 1075;
    while ((mantissa & 1n) === 0n) {
      mantissa >>= 1n;
      exponent++;
    }
    const exponentOctets = exponent >= -128 && exponent <= 127 ? 1 : 2;
    const mantissaOctets = Math.ceil(bitLength(mantissa) / 8);
    const octets = new Uint8Array(1 + exponentOctets + mantissaOctets);
    octets[0] = 0x80 | (value < 0 ? 0x40 : 0) | (exponentOctets - 1);
    for (let i = 0; i < exponentOctets; i++) {
      octets[1 + i] = (exponent >> (8 * (exponentOctets - 1 - i))) & 0xff;
    }
    for (let i = 0; i < mantissaOctets; i++) {
      octets[1 + exponentOctets + i] = Number((mantissa >> BigInt(8 * (mantissaOctets - 1 - i))) & 0xffn);
    }
    return octets;
  },

  /**
   * The value of contents octets in any form of X.690 8.5: binary of base 2, 8 or 16 with a
   * scaling factor, decimal of ISO 6093, or a special value.
   *
   * @param strict Whether they have to be in the form of DER and CER (X.690 11.3)
   */
  value(octets: Uint8Array, strict = false): Asn1Real {
    if (octets.length === 0) return Asn1Real.of(0);
    const first = octets[0]!;
    if ((first & 0x80) !== 0) return Asn1Real.of(binary(octets, first, strict));
    if ((first & 0x40) !== 0) {
      require(octets.length === 1, () => `A special value of REAL has one octet of contents, not ${octets.length}`);
      switch (first) {
        case PLUS_INFINITY: return Asn1Real.of(Infinity);
        case MINUS_INFINITY: return Asn1Real.of(-Infinity);
        case NOT_A_NUMBER: return Asn1Real.of(NaN);
        case MINUS_ZERO: return Asn1Real.of(-0);
        default: throw new RangeError(`The special value ${hex(first)} of REAL is reserved (X.690 8.5.9)`);
      }
    }
    return decimal(octets, first, strict);
  },

  /**
   * The value as a JSON number of JER (X.697 23.3), with the fewest digits that read back as it,
   * written as JavaScript writes a number: 1.5, 100, 1e+21 or 5e-7.  The special values and
   * minus zero are JSON strings (23.2), which toReal of JerRuntime gives.
   */
  number(value: number | Asn1Real): string {
    if (value instanceof Asn1Real) {
      if (value.mantissa === null) return Reals.number(value.double);
      const negative = value.mantissa.startsWith("-");
      const digits = negative ? value.mantissa.substring(1) : value.mantissa;
      return formatted(negative ? "-" : "", digits, digits.length + value.exponent);
    }
    require(Number.isFinite(value) && !isMinusZero(value), () => `${Reals.notation(value)} is a special value of REAL, not a number`);
    return String(value);
  },

  /** The value in ASN.1 notation, for a message: 1.5, 0.1 of base 10, -0 or PLUS-INFINITY. */
  notation(value: number | Asn1Real): string {
    if (value instanceof Asn1Real) return value.isBase10 ? Reals.number(value) : Reals.notation(value.double);
    if (Number.isNaN(value)) return "NOT-A-NUMBER";
    if (value === Infinity) return "PLUS-INFINITY";
    if (value === -Infinity) return "MINUS-INFINITY";
    if (isMinusZero(value)) return "-0";
    return String(value);
  },

  /**
   * A realnumber with or without a minus (X.680 12.9), or a number of JSON, as a value.
   *
   * @returns The value, or null if the text isn't one
   * @throws RangeError If a binary64 can't hold it
   */
  parse(text: string): number | null {
    if (!Reals.isNumber(text)) return null;
    const value = Number(text);
    inRange(value, !/^-?[0.]*$/.test(text.split(/[eE]/)[0]!));
    return value;
  },

  /** Whether the text is a realnumber with or without a minus (X.680 12.9), or a number of JSON. */
  isNumber(text: string): boolean {
    return REALNUMBER.test(text);
  },

  /** The values of REAL in order for a range (X.680 51.4.2): -0 below 0, and NOT-A-NUMBER above all. */
  compare(a: number, b: number): number {
    if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : 1;
    if (Number.isNaN(b)) return -1;
    if (a < b) return -1;
    if (a > b) return 1;
    const minusA = isMinusZero(a);
    const minusB = isMinusZero(b);
    return minusA === minusB ? 0 : minusA ? -1 : 1;
  },

  /** Whether two values are the same value of REAL: NOT-A-NUMBER is one value, and -0 isn't 0. */
  same(a: number, b: number): boolean {
    return Reals.compare(a, b) === 0;
  },
};
