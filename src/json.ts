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

/**
 * A JSON value as JER reads and writes it: an object keeps the order of its members, and a number
 * keeps its text, since an INTEGER may be past what a number of JavaScript holds.
 */
export type JsonValue = null | boolean | string | JsonNumber | JsonArray | JsonObject;

export type JsonArray = JsonValue[];

export type JsonObject = Map<string, JsonValue>;

/** A JSON number as it is written. */
export class JsonNumber {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  static of(value: number | bigint): JsonNumber {
    return new JsonNumber(String(value));
  }

  toString(): string {
    return this.text;
  }
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value instanceof Map;
}

/** An object with the members in the order they are given. */
export function jsonObject(...members: [string, JsonValue][]): JsonObject {
  return new Map(members);
}

/** The JSON value of the text. */
export function parseJson(text: string): JsonValue {
  const parser = new Parser(text);
  parser.space();
  const value = parser.value();
  parser.space();
  if (parser.at < text.length) {
    throw parser.error("Text after the JSON value");
  }
  return value;
}

/** The value as compact JSON text, members in their order. */
export function writeJson(value: JsonValue): string {
  const out: string[] = [];
  write(value, out);
  return out.join("");
}

function write(value: JsonValue, out: string[]): void {
  if (value === null) {
    out.push("null");
  } else if (typeof value === "boolean") {
    out.push(value ? "true" : "false");
  } else if (typeof value === "string") {
    out.push(quote(value));
  } else if (value instanceof JsonNumber) {
    out.push(value.text);
  } else if (Array.isArray(value)) {
    out.push("[");
    value.forEach((item, i) => {
      if (i > 0) out.push(",");
      write(item, out);
    });
    out.push("]");
  } else {
    out.push("{");
    let first = true;
    for (const [name, member] of value) {
      if (!first) out.push(",");
      first = false;
      out.push(quote(name), ":");
      write(member, out);
    }
    out.push("}");
  }
}

const ESCAPES: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

/** A string as JSON text. */
export function quote(text: string): string {
  let out = '"';
  for (const ch of text) {
    const escape = ESCAPES[ch];
    if (escape !== undefined) {
      out += escape;
    } else if (ch < " ") {
      out += "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
    } else {
      out += ch;
    }
  }
  return out + '"';
}

const NUMBER = /-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;

class Parser {
  at = 0;

  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  error(message: string): SyntaxError {
    return new SyntaxError(`${message} at ${this.at} of the JSON text`);
  }

  space(): void {
    while (this.at < this.text.length && " \t\n\r".includes(this.text[this.at]!)) this.at++;
  }

  private expect(literal: string): void {
    if (!this.text.startsWith(literal, this.at)) throw this.error(`Expected ${literal}`);
    this.at += literal.length;
  }

  value(): JsonValue {
    const ch = this.text[this.at];
    switch (ch) {
      case "{":
        return this.object();
      case "[":
        return this.array();
      case '"':
        return this.string();
      case "t":
        this.expect("true");
        return true;
      case "f":
        this.expect("false");
        return false;
      case "n":
        this.expect("null");
        return null;
      default:
        return this.number();
    }
  }

  private object(): JsonObject {
    this.at++;
    const members: JsonObject = new Map();
    this.space();
    if (this.text[this.at] === "}") {
      this.at++;
      return members;
    }
    for (;;) {
      this.space();
      if (this.text[this.at] !== '"') throw this.error("Expected the name of a member");
      const name = this.string();
      this.space();
      this.expect(":");
      this.space();
      members.set(name, this.value());
      this.space();
      const next = this.text[this.at++];
      if (next === "}") return members;
      if (next !== ",") throw this.error("Expected , or }");
    }
  }

  private array(): JsonArray {
    this.at++;
    const items: JsonArray = [];
    this.space();
    if (this.text[this.at] === "]") {
      this.at++;
      return items;
    }
    for (;;) {
      this.space();
      items.push(this.value());
      this.space();
      const next = this.text[this.at++];
      if (next === "]") return items;
      if (next !== ",") throw this.error("Expected , or ]");
    }
  }

  private string(): string {
    this.at++;
    let out = "";
    for (;;) {
      const ch = this.text[this.at++];
      if (ch === undefined) throw this.error("A string that doesn't end");
      if (ch === '"') return out;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const escape = this.text[this.at++];
      switch (escape) {
        case '"':
        case "\\":
        case "/":
          out += escape;
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "u": {
          const hex = this.text.substring(this.at, this.at + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw this.error("A \\u escape without four hex digits");
          out += String.fromCharCode(parseInt(hex, 16));
          this.at += 4;
          break;
        }
        default:
          throw this.error(`An escape \\${escape ?? ""}`);
      }
    }
  }

  private number(): JsonNumber {
    NUMBER.lastIndex = this.at;
    const match = NUMBER.exec(this.text);
    if (match === null) throw this.error("Not a JSON value");
    this.at += match[0].length;
    return new JsonNumber(match[0]);
  }
}
