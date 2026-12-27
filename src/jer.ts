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
import { type JsonArray, JsonNumber, type JsonObject, type JsonValue, isJsonObject, jsonObject, parseJson, writeJson } from "./json.ts";
import { Asn1Real, Reals } from "./reals.ts";
import { BitString, type EnumItem, fromUtf8, item, known, objectIdentifierNumbers, safeNumber, unknownItem, unsupported, utf8 } from "./values.ts";

/** What reads and writes the values of a type in JER: the generated codec of the type. */
export interface JerType<T> {
  decodeJer(json: JsonValue): T;
  encodeJer(value: T): JsonValue;
}

/** JER (X.697) with the generated codec of a type. */
export const Jer = {
  decode<T>(type: JerType<T>, text: string): T {
    return type.decodeJer(parseJson(text));
  },

  encode<T>(type: JerType<T>, value: T): string {
    return writeJson(type.encodeJer(value));
  },
};

/**
 * What is wrong with a JER value, and the JSON value that it is about: for a component that is
 * missing it is the object that lacks it.
 */
export class JerException extends RangeError {
  readonly element: JsonValue;

  constructor(message: string, element: JsonValue) {
    super(message);
    this.element = element;
  }
}

const CONTAINING = "containing";

function text(json: JsonValue): string {
  return writeJson(json);
}

// What the text of a hex string says is wrong with it is about the string
function hexOf<T>(json: JsonValue, block: () => T): T {
  try {
    return block();
  } catch (e) {
    if (e instanceof JerException) throw e;
    throw new JerException(e instanceof Error ? e.message : String(e), json);
  }
}

// The octets of a string that is written as the value it contains: its JER (X.697 7.6.2)
function containing(json: JsonValue): Uint8Array | null {
  if (!isJsonObject(json) || json.size !== 1) return null;
  const value = json.get(CONTAINING);
  return value === undefined ? null : utf8(writeJson(value));
}

// The kind of a JSON value as a bit: 1 null, 2 false, 4 true, 8 a number, 16 a string, 32 an array and 64 an object
function kind(json: JsonValue): number {
  if (json === null) return 1;
  if (json === false) return 2;
  if (json === true) return 4;
  if (json instanceof JsonNumber) return 8;
  if (typeof json === "string") return 16;
  if (Array.isArray(json)) return 32;
  return 64;
}

/** What generated JER codecs call: the steps that are the same for every type. */
export const JerRuntime = {
  /** The last JSON value that a step was given, which a failure that isn't a JerException is about. */
  touched: null as JsonValue | null,

  obj(json: JsonValue, type: string): JsonObject {
    JerRuntime.touched = json;
    if (!isJsonObject(json)) throw new JerException(`${type} is not a JSON object: ${text(json)}`, json);
    return json;
  },

  array(json: JsonValue, type: string): JsonArray {
    JerRuntime.touched = json;
    if (!Array.isArray(json)) throw new JerException(`${type} is not a JSON array: ${text(json)}`, json);
    return json;
  },

  /** The member of a SEQUENCE, or undefined if it is absent.  A member that is null is absent too (X.697 27.3.4). */
  member(json: JsonObject, name: string): JsonValue | undefined {
    const value = json.get(name);
    return value === null ? undefined : value;
  },

  required(json: JsonObject, name: string, type: string): JsonValue {
    JerRuntime.touched = json;
    const value = json.get(name);
    if (value === undefined) throw new JerException(`${type} has no ${name}`, json);
    return value;
  },

  /** The one member of a CHOICE or of an open type value, which names what the value is. */
  single(json: JsonValue, type: string): [string, JsonValue] {
    const members = JerRuntime.obj(json, type);
    if (members.size !== 1) {
      throw new JerException(`${type} is not a JSON object with one member: ${text(json)}`, json);
    }
    return members.entries().next().value!;
  },

  /** Fails for the member of a CHOICE that is none of its alternatives. */
  unknownAlternative(json: JsonValue, name: string, type: string): never {
    throw new JerException(`${type} has no alternative ${name}`, json);
  },

  /**
   * The value that a string with a contents constraint holds (X.697 24.4, 25.4): the member named
   * containing, or, from a string of hex, the JSON that its octets are.
   */
  contained(json: JsonValue, type: string): JsonValue {
    JerRuntime.touched = json;
    let hex = json;
    if (isJsonObject(json)) {
      const value = json.size === 1 ? json.get(CONTAINING) : undefined;
      if (value !== undefined) return value;
      // A BIT STRING may have the bits of the JER of the value instead (X.697 24.1 b, 24.3)
      const bits = json.size === 2 ? json.get("value") : undefined;
      const length = json.get("length");
      if (bits === undefined || length === undefined) {
        throw new JerException(`${type} is not a JSON object with the one member ${CONTAINING}: ${text(json)}`, json);
      }
      if (JerRuntime.long(length, type) !== JerRuntime.string(bits, type).length * 4) {
        throw new JerException(`The bits of ${type} aren't the octets of a JSON value: ${text(json)}`, json);
      }
      hex = bits;
    }
    const octets = hexOf(hex, () => hexToBytes(JerRuntime.string(hex, type)));
    try {
      return parseJson(fromUtf8(octets));
    } catch (e) {
      throw new JerException(`The octets of ${type} aren't a JSON value: ${e instanceof Error ? e.message : e}`, json);
    }
  },

  /** A string of one of the types of before Unicode: the octets of its characters as hex (X.697 38.2). */
  stringOfOctets(json: JsonValue, type: string): string {
    let result = "";
    for (const octet of JerRuntime.octetString(json, type)) result += String.fromCharCode(octet);
    return result;
  },

  toStringOfOctets(value: string, type: string): JsonValue {
    const octets = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code > 0xff) throw new RangeError(`${type} can't hold U+${code.toString(16)}`);
      octets[i] = code;
    }
    return toHex(octets);
  },

  /** An object identifier, or a relative one, as its numbers with a dot between them. */
  objectIdentifier(json: JsonValue, relative: boolean, type: string): string {
    return objectIdentifierNumbers(JerRuntime.string(json, type), relative, (part) => {
      throw new JerException(`${type} is not an object identifier: ${part} has no number`, json);
    });
  },

  /** A whole number that a number holds exactly. */
  long(json: JsonValue, type: string): number {
    JerRuntime.touched = json;
    if (!(json instanceof JsonNumber) || !/^-?[0-9]+$/.test(json.text)) {
      throw new JerException(`${type} is not a whole number: ${text(json)}`, json);
    }
    try {
      return safeNumber(BigInt(json.text), type);
    } catch (e) {
      throw new JerException(e instanceof Error ? e.message : String(e), json);
    }
  },

  /** A whole number of any size. */
  bigInt(json: JsonValue, type: string): bigint {
    JerRuntime.touched = json;
    if (!(json instanceof JsonNumber) || !/^-?[0-9]+$/.test(json.text)) {
      throw new JerException(`${type} is not a whole number: ${text(json)}`, json);
    }
    return BigInt(json.text);
  },

  number(value: number | bigint): JsonValue {
    return JsonNumber.of(value);
  },

  /**
   * A REAL (X.697 23): a number, a string for a special value or minus zero, or an object of
   * base10Value for a value of base 10, which is held exactly, as is a number where base10 is set:
   * where the effective constraint keeps the type to base 10 (23.1).
   */
  real(json: JsonValue, type: string, base10 = false): Asn1Real {
    JerRuntime.touched = json;
    const number = isJsonObject(json) ? (json.size === 1 ? json.get("base10Value") : undefined) : json;
    if (number === undefined || Array.isArray(number) || isJsonObject(number)) {
      throw new JerException(`${type} is not a number: ${text(json)}`, json);
    }
    if (typeof number === "string" && !isJsonObject(json)) {
      switch (number) {
        case "INF": return Asn1Real.of(Infinity);
        case "-INF": return Asn1Real.of(-Infinity);
        case "NaN": return Asn1Real.of(NaN);
        case "-0": return Asn1Real.of(-0);
        default: throw new JerException(`${type} is not a number, INF, -INF, NaN or -0: ${text(json)}`, json);
      }
    }
    if (!(number instanceof JsonNumber)) throw new JerException(`${type} is not a number: ${text(json)}`, json);
    let value: Asn1Real | null;
    try {
      if (isJsonObject(json) || base10) {
        value = Reals.isNumber(number.text) ? Asn1Real.base10(number.text) : null;
      } else {
        const double = Reals.parse(number.text);
        value = double === null ? null : Asn1Real.of(double);
      }
    } catch (e) {
      throw new JerException(`${type}: ${(e as Error).message}: ${text(json)}`, json);
    }
    if (value === null) throw new JerException(`${type} is not a number: ${text(json)}`, json);
    return value;
  },

  /** A REAL as real reads it: a base 10 value as a number where base10 is set, else in base10Value. */
  toReal(real: Asn1Real, base10 = false): JsonValue {
    if (real.isBase10) {
      const number = new JsonNumber(Reals.number(real));
      return base10 ? number : new Map<string, JsonValue>([["base10Value", number]]);
    }
    const value = real.double;
    if (Number.isNaN(value)) return "NaN";
    if (value === Infinity) return "INF";
    if (value === -Infinity) return "-INF";
    if (value === 0 && 1 / value < 0) return "-0";
    return new JsonNumber(Reals.number(value));
  },

  boolean(json: JsonValue, type: string): boolean {
    JerRuntime.touched = json;
    if (typeof json !== "boolean") throw new JerException(`${type} is not true or false: ${text(json)}`, json);
    return json;
  },

  string(json: JsonValue, type: string): string {
    JerRuntime.touched = json;
    if (typeof json !== "string") throw new JerException(`${type} is not a string: ${text(json)}`, json);
    return json;
  },

  nullValue(json: JsonValue, type: string): null {
    JerRuntime.touched = json;
    if (json !== null) throw new JerException(`${type} is not null: ${text(json)}`, json);
    return null;
  },

  /** The item of an ENUMERATED with the name. */
  enumerated<T extends string>(json: JsonValue, items: readonly EnumItem[], type: string): T {
    const name = JerRuntime.string(json, type);
    const found = items.find((it) => it.name === name) ?? unknownItem(items);
    if (found === undefined) throw new JerException(`${type} has no item ${name}`, json);
    return found.name as T;
  },

  known,

  /** The octets as hex, or the value that they contain, whose JER they then are (X.697 25.4) */
  octetString(json: JsonValue, type: string): Uint8Array {
    return containing(json) ?? hexOf(json, () => hexToBytes(JerRuntime.string(json, type)));
  },

  /** A BIT STRING of a fixed size: the octets as hex (X.697 clause 24). */
  bitString(json: JsonValue, size: number, type: string): BitString {
    return hexOf(json, () => new BitString(hexToBytes(JerRuntime.string(json, type)), size));
  },

  /** A BIT STRING whose size varies: an object with the octets as hex and the number of bits. */
  bitStringOfAnySize(json: JsonValue, type: string): BitString {
    const held = containing(json);
    if (held !== null) return new BitString(held, held.length * 8);
    const members = JerRuntime.obj(json, type);
    const length = JerRuntime.long(JerRuntime.required(members, "length", type), type);
    const value = JerRuntime.required(members, "value", type);
    return hexOf(value, () => new BitString(hexToBytes(JerRuntime.string(value, type)), length));
  },

  toBitStringOfAnySize(value: BitString): JsonValue {
    return jsonObject(["value", value.toHex()], ["length", JsonNumber.of(value.size)]);
  },

  /**
   * The octets of a string that contains an open type of no known type: an OCTET STRING as hex (X.697 25.3), or
   * a BIT STRING as an object with the hex and the number of bits (24.3), which are whole octets.
   */
  contents(json: JsonValue, bits: boolean, type: string): Uint8Array {
    if (!bits) return JerRuntime.octetString(json, type);
    const value = JerRuntime.bitStringOfAnySize(json, type);
    if (value.size % 8 !== 0) throw new JerException(`${type} has ${value.size} bits, not whole octets`, json);
    return value.toByteArray();
  },

  /** As contents, or null for JSON that isn't the octets of a string, eg an object with containing. */
  contentsOrNull(json: JsonValue, bits: boolean): Uint8Array | null {
    const hex = !bits ? json : isJsonObject(json) && json.size === 2 && json.has("length") ? json.get("value") : null;
    if (typeof hex !== "string") return null;
    try {
      const octets = JerRuntime.contents(json, bits, "");
      return octets.length * 2 === hex.length ? octets : null;
    } catch {
      return null;
    }
  },

  toContents(value: Uint8Array, bits: boolean): JsonValue {
    return bits ? JerRuntime.toBitStringOfAnySize(new BitString(value, value.length * 8)) : toHex(value);
  },

  // The JER encoding instructions (X.697 14 to 19)

  /** An item of an ENUMERATED by the string that a TEXT instruction gives it, the texts in the order of items (X.697 22.2) */
  enumeratedText<T extends string>(json: JsonValue, items: readonly EnumItem[], texts: readonly string[], type: string): T {
    const string = JerRuntime.string(json, type);
    const index = texts.indexOf(string);
    const item = items[index] ?? unknownItem(items);
    if (item === undefined) throw new JerException(`${type} has no item ${string}`, json);
    return item.name as T;
  },

  toEnumeratedText(value: string, items: readonly EnumItem[], texts: readonly string[]): JsonValue {
    return texts[items.findIndex((it) => it.name === value)] ?? value;
  },

  /** An OCTET STRING with BASE64: its octets in base64, with no limit to the length of a line (X.697 25.2) */
  octetStringBase64(json: JsonValue, type: string): Uint8Array {
    let binary: string;
    try {
      binary = atob(JerRuntime.string(json, type));
    } catch (e) {
      if (e instanceof JerException) throw e;
      throw new JerException(`${type} is not base64: ${text(json)}`, json);
    }
    const octets = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) octets[i] = binary.charCodeAt(i);
    return octets;
  },

  base64(value: Uint8Array): JsonValue {
    let binary = "";
    for (const octet of value) binary += String.fromCharCode(octet);
    return btoa(binary);
  },

  /** The element of a SEQUENCE with ARRAY for a component, or undefined if it is null or the array ends before it (X.697 27.2) */
  element(json: JsonArray, index: number): JsonValue | undefined {
    const value = json[index];
    return value === null ? undefined : value;
  },

  requiredElement(json: JsonArray, index: number, name: string, type: string): JsonValue {
    JerRuntime.touched = json;
    const value = JerRuntime.element(json, index);
    if (value === undefined) throw new JerException(`${type} has no ${name}, element ${index + 1} of its array`, json);
    return value;
  },

  /** The string that the JER of a key of a SET OF with OBJECT is, the name of its member (X.697 30.3) */
  key(json: JsonValue): string {
    return json as string;
  },

  /**
   * Whether a JSON value is of one of the kinds of the bits of a mask: 1 null, 2 false, 4 true, 8 a
   * number, 16 a string, 32 an array and 64 an object.  An alternative of a CHOICE with UNWRAPPED is
   * the one whose kind its value is (X.697 31.2).
   */
  kindIs(json: JsonValue, mask: number): boolean {
    return (mask & kind(json)) !== 0;
  },

  /**
   * Whether a JSON value is an object with each of the required members and no member but those
   * named, as the value of an alternative of a CHOICE with UNWRAPPED that is a SEQUENCE (X.697 19.2.3)
   */
  objectIs(json: JsonValue, required: readonly string[], names: readonly string[]): boolean {
    if (!isJsonObject(json)) return false;
    for (const name of required) if (!json.has(name)) return false;
    for (const name of json.keys()) if (!names.includes(name)) return false;
    return true;
  },

  /** Fails for the value of a CHOICE with UNWRAPPED that is none of its alternatives. */
  noAlternative(json: JsonValue, type: string): never {
    JerRuntime.touched = json;
    throw new JerException(`${type} has no alternative whose value is ${text(json)}`, json);
  },

  item,

  unsupported,
};
