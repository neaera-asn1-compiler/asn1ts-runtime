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

import { toHex } from "./bit-buffer.ts";
import { Asn1Real, Reals } from "./reals.ts";
import { TimeValue } from "./times.ts";
import { BitString, UNKNOWN_ITEM } from "./values.ts";

/**
 * An ASN.1 subtype constraint (X.680 clause 49 to 51), built with Constraints.  It is a port of the
 * constraints of the Java and Kotlin runtimes, with the same descriptions and messages.
 *
 * The values it is given are those of the generated types, but for an ENUMERATED, which is an
 * EnumValue, and a SEQUENCE, SET or CHOICE, which is a Structure: the generated checks give them so.
 */
export interface Asn1Constraint {
  /**
   * @param strict Whether a value outside the root of an extensible constraint is refused
   * @return Whether the value satisfies the constraint.  One that doesn't apply to the kind of value is.
   */
  permits(value: unknown, strict: boolean): boolean;

  /** The constraint in ASN.1 notation, without the enclosing parentheses. */
  describe(): string;

  /** Adds a description of each way the value violates the constraint. */
  check(value: unknown, path: string, strict: boolean, violations: string[]): void;
}

/** The presence constraint of a component in WITH COMPONENTS. */
export type Presence = "NONE" | "PRESENT" | "ABSENT" | "OPTIONAL";

/** The value of an ENUMERATED, as a constraint compares it. */
export class EnumValue {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }
}

/**
 * A component of a SEQUENCE or SET, or the chosen alternative of a CHOICE.
 *
 * @param value The value, or undefined if it is absent.  A component equal to its DEFAULT is absent.
 * @param optional Whether it may be absent: it is OPTIONAL, has a DEFAULT or is an extension addition
 */
export interface Asn1Component {
  readonly name: string;
  readonly value: unknown;
  readonly optional: boolean;
}

/** A SEQUENCE, SET or CHOICE value, as WITH COMPONENTS reads it. */
export class Structure {
  readonly choice: boolean;
  private readonly members: () => Asn1Component[];

  constructor(choice: boolean, members: () => Asn1Component[]) {
    this.choice = choice;
    this.members = members;
  }

  components(): Asn1Component[] {
    return this.members();
  }
}

/** A type whose values the generated checks check: the name where the path of a value begins, and the check. */
export interface Checked<T> {
  readonly name: string;
  check(value: T, path: string, strict: boolean, violations: string[]): void;
}

/**
 * The violations of the constraints of the type by the value and everything in it.
 *
 * @param strict Whether a value outside the root of an extensible constraint is a violation
 */
export function checkConstraints<T>(type: Checked<T>, value: T, strict = false): string[] {
  const violations: string[] = [];
  type.check(value, type.name, strict, violations);
  return violations;
}

/** A component of WITH COMPONENTS. */
export interface ComponentConstraint {
  readonly name: string;
  readonly constraint: Asn1Constraint | null;
  readonly presence: Presence;
}

const MAX_DESCRIPTION = 200;

/** A character of a string, the value a FROM constraint applies its constraint to. */
class Ch {
  readonly codePoint: number;

  constructor(codePoint: number) {
    this.codePoint = codePoint;
  }
}

function abbreviate(text: string): string {
  return text.length <= MAX_DESCRIPTION ? text : text.substring(0, MAX_DESCRIPTION) + " ...";
}

function quote(text: string): string {
  return '"' + text + '"';
}

function codePoints(text: string): number[] {
  const points: number[] = [];
  for (const ch of text) points.push(ch.codePointAt(0)!);
  return points;
}

// The value in ASN.1 notation, or null for a structured value
function valueText(value: unknown): string | null {
  if (typeof value === "number" || value instanceof Asn1Real) return Reals.notation(value);
  if (typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string") return quote(value);
  if (value instanceof Ch) return "the character " + quote(String.fromCodePoint(value.codePoint));
  if (value instanceof Uint8Array) return `'${toHex(value)}'H`;
  if (value instanceof BitString) return `'${value.toBinaryString()}'B`;
  if (value instanceof EnumValue) return value.name === UNKNOWN_ITEM ? "an unknown item" : value.name;
  return null;
}

function message(path: string, value: unknown, constraint: Asn1Constraint): string {
  return `${path}: ${valueText(value) ?? "the value"} is not in (${abbreviate(constraint.describe())})`;
}

abstract class Base implements Asn1Constraint {
  abstract permits(value: unknown, strict: boolean): boolean;

  abstract describe(): string;

  check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    if (!this.permits(value, strict)) {
      violations.push(message(path, value, this));
    }
  }

  toString(): string {
    return this.describe();
  }
}

// Parentheses around a part that is itself a set operation
function nested(constraint: Asn1Constraint): string {
  const compound = constraint instanceof Union || constraint instanceof Intersection || constraint instanceof Except ||
    constraint instanceof Extensible;
  return compound ? "(" + constraint.describe() + ")" : constraint.describe();
}

class Range extends Base {
  private readonly min: bigint | null;
  private readonly max: bigint | null;

  constructor(min: bigint | null, max: bigint | null) {
    super();
    this.min = min;
    this.max = max;
  }

  permits(value: unknown): boolean {
    if (typeof value !== "number" && typeof value !== "bigint") return true;
    if (typeof value === "number" && !Number.isInteger(value)) return true;
    const number = BigInt(value);
    return (this.min === null || number >= this.min) && (this.max === null || number <= this.max);
  }

  describe(): string {
    if (this.min !== null && this.min === this.max) return String(this.min);
    return `${this.min ?? "MIN"}..${this.max ?? "MAX"}`;
  }
}

class RealRange extends Base {
  private readonly min: number | null;
  private readonly max: number | null;
  private readonly minOpen: boolean;
  private readonly maxOpen: boolean;

  constructor(min: number | null, max: number | null, minOpen: boolean, maxOpen: boolean) {
    super();
    this.min = min;
    this.max = max;
    this.minOpen = minOpen;
    this.maxOpen = maxOpen;
  }

  permits(value: unknown): boolean {
    const real = value instanceof Asn1Real ? value.double : value;
    if (typeof real !== "number") return true;
    const above = this.min === null ? null : Reals.compare(real, this.min);
    const below = this.max === null ? null : Reals.compare(real, this.max);
    return (above === null || above > 0 || (above === 0 && !this.minOpen)) &&
      (below === null || below < 0 || (below === 0 && !this.maxOpen));
  }

  describe(): string {
    if (this.min !== null && this.max !== null && Reals.same(this.min, this.max) && !this.minOpen && !this.maxOpen) {
      return Reals.notation(this.min);
    }
    return (this.min === null ? "MIN" : Reals.notation(this.min)) + (this.minOpen ? "<" : "") + ".." +
      (this.maxOpen ? "<" : "") + (this.max === null ? "MAX" : Reals.notation(this.max));
  }
}

// Whether a value is the single value, or null if the constraint doesn't apply to it
class Single extends Base {
  private readonly text: string;
  private readonly matcher: (value: unknown) => boolean | null;

  constructor(text: string, matcher: (value: unknown) => boolean | null) {
    super();
    this.text = text;
    this.matcher = matcher;
  }

  permits(value: unknown): boolean {
    return this.matcher(value) ?? true;
  }

  describe(): string {
    return this.text;
  }
}

function sizeOf(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (value instanceof Uint8Array) return value.length;
  if (value instanceof BitString) return value.size;
  if (typeof value === "string") return codePoints(value).length;
  return null;
}

class Size extends Base {
  private readonly constraint: Asn1Constraint;

  constructor(constraint: Asn1Constraint) {
    super();
    this.constraint = constraint;
  }

  permits(value: unknown, strict: boolean): boolean {
    const size = sizeOf(value);
    return size === null || this.constraint.permits(size, strict);
  }

  describe(): string {
    return "SIZE (" + this.constraint.describe() + ")";
  }

  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    if (!this.permits(value, strict)) {
      violations.push(`${path}: size ${sizeOf(value)} is not in (${abbreviate(this.describe())})`);
    }
  }
}

// name is that of a character string type for its own alphabet, otherwise null
class From extends Base {
  private readonly constraint: Asn1Constraint;
  private readonly name: string | null;

  constructor(constraint: Asn1Constraint, name: string | null) {
    super();
    this.constraint = constraint;
    this.name = name;
  }

  permits(value: unknown, strict: boolean): boolean {
    return this.firstRefused(value, strict) === null;
  }

  describe(): string {
    return this.name ?? "FROM (" + this.constraint.describe() + ")";
  }

  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    const refused = this.firstRefused(value, strict);
    if (refused !== null) violations.push(message(path, refused, this));
  }

  private firstRefused(value: unknown, strict: boolean): Ch | null {
    if (typeof value !== "string") return null;
    for (const point of codePoints(value)) {
      const ch = new Ch(point);
      if (!this.constraint.permits(ch, strict)) return ch;
    }
    return null;
  }
}

class Union extends Base {
  private readonly alternatives: Asn1Constraint[];

  constructor(alternatives: Asn1Constraint[]) {
    super();
    this.alternatives = alternatives;
  }

  permits(value: unknown, strict: boolean): boolean {
    return this.alternatives.some((it) => it.permits(value, strict));
  }

  describe(): string {
    return this.alternatives.map(nested).join(" | ");
  }

  // One message for the union, with why each alternative fails for a structured value
  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    if (this.permits(value, strict)) return;
    if (valueText(value) !== null) {
      violations.push(message(path, value, this));
      return;
    }
    const reasons = this.alternatives.flatMap((alternative) => {
      const found: string[] = [];
      alternative.check(value, path, strict, found);
      return found.length > 0 ? [found[0]!] : [];
    });
    violations.push(`${path}: none of the ${this.alternatives.length} alternatives of the constraint is satisfied ` +
      `[${reasons.join("; ")}]`);
  }
}

class Intersection extends Base {
  private readonly parts: Asn1Constraint[];

  constructor(parts: Asn1Constraint[]) {
    super();
    this.parts = parts;
  }

  permits(value: unknown, strict: boolean): boolean {
    return this.parts.every((it) => it.permits(value, strict));
  }

  describe(): string {
    return this.parts.map(nested).join(" ^ ");
  }

  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    this.parts.forEach((it) => it.check(value, path, strict, violations));
  }
}

// included is null for ALL EXCEPT
class Except extends Base {
  private readonly included: Asn1Constraint | null;
  private readonly excluded: Asn1Constraint;

  constructor(included: Asn1Constraint | null, excluded: Asn1Constraint) {
    super();
    this.included = included;
    this.excluded = excluded;
  }

  permits(value: unknown, strict: boolean): boolean {
    return (this.included === null || this.included.permits(value, strict)) && !this.excluded.permits(value, strict);
  }

  describe(): string {
    return (this.included === null ? "ALL" : nested(this.included)) + " EXCEPT " + nested(this.excluded);
  }
}

class Extensible extends Base {
  private readonly root: Asn1Constraint;
  private readonly additions: Asn1Constraint | null;

  constructor(root: Asn1Constraint, additions: Asn1Constraint | null) {
    super();
    this.root = root;
    this.additions = additions;
  }

  permits(value: unknown, strict: boolean): boolean {
    return !strict || this.root.permits(value, true) || (this.additions !== null && this.additions.permits(value, true));
  }

  describe(): string {
    return this.root.describe() + ", ..." + (this.additions === null ? "" : ", " + this.additions.describe());
  }

  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    if (strict && this.additions === null) {
      this.root.check(value, path, true, violations);
    } else if (!this.permits(value, strict)) {
      violations.push(message(path, value, this));
    }
  }
}

class Includes extends Base {
  private readonly name: string;
  private readonly declared: () => Asn1Constraint | null;

  constructor(name: string, declared: () => Asn1Constraint | null) {
    super();
    this.name = name;
    this.declared = declared;
  }

  permits(value: unknown, strict: boolean): boolean {
    return this.declared()?.permits(value, strict) ?? true;
  }

  describe(): string {
    return this.name;
  }

  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    this.declared()?.check(value, path, strict, violations);
  }
}

class WithComponent extends Base {
  private readonly constraint: Asn1Constraint;

  constructor(constraint: Asn1Constraint) {
    super();
    this.constraint = constraint;
  }

  permits(value: unknown, strict: boolean): boolean {
    const found: string[] = [];
    this.check(value, "", strict, found);
    return found.length === 0;
  }

  describe(): string {
    return "WITH COMPONENT (" + this.constraint.describe() + ")";
  }

  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    if (!Array.isArray(value)) return;
    value.forEach((item, i) => {
      if (item !== undefined && item !== null) this.constraint.check(item, `${path}[${i}]`, strict, violations);
    });
  }
}

class WithComponents extends Base {
  private readonly partial: boolean;
  private readonly components: ComponentConstraint[];

  constructor(partial: boolean, components: ComponentConstraint[]) {
    super();
    this.partial = partial;
    this.components = components;
  }

  permits(value: unknown, strict: boolean): boolean {
    const found: string[] = [];
    this.check(value, "", strict, found);
    return found.length === 0;
  }

  describe(): string {
    const parts: string[] = [];
    if (this.partial) parts.push("...");
    for (const component of this.components) {
      parts.push(component.name + (component.constraint === null ? "" : " (" + component.constraint.describe() + ")") +
        (component.presence !== "NONE" ? " " + component.presence : ""));
    }
    return "WITH COMPONENTS {" + parts.join(", ") + "}";
  }

  override check(value: unknown, path: string, strict: boolean, violations: string[]): void {
    if (!(value instanceof Structure)) return;
    const present = value.components();
    if (value.choice) {
      const chosen = present.find((it) => it.value !== undefined);
      if (chosen !== undefined) this.checkChoice(chosen, path, strict, violations);
    } else {
      this.checkSequence(present, path, strict, violations);
    }
  }

  private listed(name: string): ComponentConstraint | undefined {
    return this.components.find((it) => it.name === name);
  }

  // X.680 51.8: in a full specification a listed component is PRESENT unless said otherwise, and an
  // OPTIONAL component that isn't listed is ABSENT
  private checkSequence(present: Asn1Component[], path: string, strict: boolean, violations: string[]): void {
    for (const component of present) {
      const componentPath = path + "." + component.name;
      const listed = this.listed(component.name);
      if (listed === undefined) {
        if (!this.partial && component.value !== undefined && component.optional) {
          violations.push(`${componentPath}: is present, but isn't listed in ${abbreviate(this.describe())}`);
        }
        continue;
      }
      const presence = listed.presence === "NONE" && !this.partial ? "PRESENT" : listed.presence;
      if (presence === "PRESENT" && component.value === undefined) {
        violations.push(`${componentPath}: is absent, but has to be PRESENT`);
      } else if (presence === "ABSENT" && component.value !== undefined) {
        violations.push(`${componentPath}: is present, but has to be ABSENT`);
      } else if (component.value !== undefined && listed.constraint !== null) {
        listed.constraint.check(component.value, componentPath, strict, violations);
      }
    }
  }

  // For a CHOICE the presence constraints are about the alternative that is chosen
  private checkChoice(chosen: Asn1Component, path: string, strict: boolean, violations: string[]): void {
    const chosenPath = path + "." + chosen.name;
    const listed = this.listed(chosen.name);
    const required = this.components.find((it) => it.presence === "PRESENT");
    if (required !== undefined && required.name !== chosen.name) {
      violations.push(`${chosenPath}: is chosen, but ${required.name} has to be PRESENT`);
    } else if (listed !== undefined && listed.presence === "ABSENT") {
      violations.push(`${chosenPath}: is chosen, but has to be ABSENT`);
    } else if (listed === undefined && !this.partial) {
      violations.push(`${chosenPath}: is chosen, but isn't listed in ${abbreviate(this.describe())}`);
    } else if (listed?.constraint != null) {
      listed.constraint.check(chosen.value, chosenPath, strict, violations);
    }
  }
}

function bound(value: number | bigint | string | null): bigint | null {
  return value === null ? null : BigInt(value);
}

function chars(lo: number, hi: number, text: string): Asn1Constraint {
  return new Single(text, (it) => (it instanceof Ch ? it.codePoint >= lo && it.codePoint <= hi : null));
}

function time(text: string): TimeValue | null {
  try {
    return TimeValue.parse(text);
  } catch {
    return null;
  }
}

let numeric: Asn1Constraint | undefined;
let printable: Asn1Constraint | undefined;
let visible: Asn1Constraint | undefined;
let ia5: Asn1Constraint | undefined;

/** The factory of constraints that generated checks build theirs with. */
export const Constraints = {
  /** A value range, null for MIN or MAX.  A bound past what a number holds is a bigint or its digits. */
  range(min: number | bigint | string | null, max: number | bigint | string | null): Asn1Constraint {
    return new Range(bound(min), bound(max));
  },

  /** A value range whose upper bound is past a 64-bit number, in digits */
  rangeUpTo(min: number | bigint | null, max: string): Asn1Constraint {
    return new Range(bound(min), BigInt(max));
  },

  /** A value range with bounds of any size in digits, null for MIN or MAX, eg -9223372036854775809..0 */
  wideRange(min: string | null, max: string | null): Asn1Constraint {
    return new Range(bound(min), bound(max));
  },

  /** A single INTEGER value. */
  value(value: number | bigint): Asn1Constraint {
    return new Range(BigInt(value), BigInt(value));
  },

  /**
   * A range of REAL values, in the order of X.680 51.4.2: MINUS-INFINITY, the numbers with -0
   * below 0, PLUS-INFINITY and NOT-A-NUMBER.
   *
   * @param min The lower bound, or null for MIN
   * @param max The upper bound, or null for MAX
   * @param minOpen Whether the lower bound is outside the range, as in 0<..1
   * @param maxOpen Whether the upper bound is outside the range, as in 0..<1
   */
  realRange(min: number | null, max: number | null, minOpen: boolean, maxOpen: boolean): Asn1Constraint {
    return new RealRange(min, max, minOpen, maxOpen);
  },

  /** A single REAL value. */
  realValue(value: number): Asn1Constraint {
    return new RealRange(value, value, false, false);
  },

  /** SETTINGS on a time type (X.680 51.10). */
  settings(list: string): Asn1Constraint {
    return new Single(`SETTINGS ${quote(list)}`, (it) => (typeof it === "string" ? time(it)?.hasSettings(list) === true : null));
  },

  /** A range of time points or of durations (X.680 51.11, 51.12). */
  timeRange(lower: string, upper: string): Asn1Constraint {
    const low = TimeValue.parse(lower);
    const high = TimeValue.parse(upper);
    return new Single(`${quote(lower)}..${quote(upper)}`, (it) => {
      if (typeof it !== "string") return null;
      const value = time(it);
      return value !== null && TimeValue.inRange(value, low, high);
    });
  },

  /** A single ENUMERATED value. */
  name(name: string): Asn1Constraint {
    return new Single(name, (it) => (it instanceof EnumValue ? it.name === name : null));
  },

  /** A single BOOLEAN value. */
  bool(expected: boolean): Asn1Constraint {
    return new Single(expected ? "TRUE" : "FALSE", (it) => (typeof it === "boolean" ? it === expected : null));
  },

  /** A single character string value.  Inside FROM, the characters of the string. */
  text(text: string): Asn1Constraint {
    const characters = new Set(codePoints(text));
    return new Single(quote(text), (it) => {
      if (it instanceof Ch) return characters.has(it.codePoint);
      if (typeof it === "string") return it === text;
      return null;
    });
  },

  /** A single OCTET STRING or BIT STRING value written in hex, eg '00FF'H. */
  hex(hex: string): Asn1Constraint {
    return new Single(`'${hex}'H`, (it) => {
      if (it instanceof Uint8Array) return toHex(it) === hex.toUpperCase();
      if (it instanceof BitString) return it.toHex() === hex.toUpperCase();
      return null;
    });
  },

  /** A single BIT STRING value written in binary, eg '0101'B. */
  bits(binary: string): Asn1Constraint {
    return new Single(`'${binary}'B`, (it) => (it instanceof BitString ? it.toBinaryString() === binary : null));
  },

  /** A single BIT STRING value written as the bits that are set, eg {} or {ripe, sweet}. */
  bitsSet(...indexes: number[]): Asn1Constraint {
    const expected = [...new Set(indexes)].sort((a, b) => a - b);
    return new Single(`{${expected.join(", ")}}`, (it) => {
      if (!(it instanceof BitString)) return null;
      const set: number[] = [];
      for (let i = 0; i < it.size; i++) if (it.get(i)) set.push(i);
      return set.length === expected.length && set.every((bit, i) => bit === expected[i]);
    });
  },

  /** A range of characters inside FROM, eg "0".."9". */
  chars(first: string, last: string): Asn1Constraint {
    return chars(first.codePointAt(0)!, last.codePointAt(0)!, quote(first) + ".." + quote(last));
  },

  /** The characters of a NumericString: digits and space. */
  numericString(): Asn1Constraint {
    numeric ??= new From(Constraints.text("0123456789 "), "NumericString");
    return numeric;
  },

  /** The characters of a PrintableString. */
  printableString(): Asn1Constraint {
    printable ??= new From(Constraints.union(Constraints.chars("A", "Z"), Constraints.chars("a", "z"),
      Constraints.chars("0", "9"), Constraints.text(" '()+,-./:=?")), "PrintableString");
    return printable;
  },

  /** The characters of a VisibleString: the printing characters of ASCII and space. */
  visibleString(): Asn1Constraint {
    visible ??= new From(chars(0x20, 0x7e, "space..~"), "VisibleString");
    return visible;
  },

  /** The characters of an IA5String: ASCII. */
  ia5String(): Asn1Constraint {
    ia5 ??= new From(chars(0, 0x7f, "0..127"), "IA5String");
    return ia5;
  },

  /** SIZE (constraint), for strings and SEQUENCE OF. */
  size(constraint: Asn1Constraint): Asn1Constraint {
    return new Size(constraint);
  },

  /** FROM (constraint), the permitted alphabet of a character string. */
  from(constraint: Asn1Constraint): Asn1Constraint {
    return new From(constraint, null);
  },

  union(...alternatives: Asn1Constraint[]): Asn1Constraint {
    return alternatives.length === 1 ? alternatives[0]! : new Union(alternatives);
  },

  /** An intersection, also of serial constraints such as (SIZE (8)) (ALL EXCEPT {}). */
  intersection(...parts: Asn1Constraint[]): Asn1Constraint {
    return parts.length === 1 ? parts[0]! : new Intersection(parts);
  },

  except(included: Asn1Constraint, excluded: Asn1Constraint): Asn1Constraint {
    return new Except(included, excluded);
  },

  allExcept(excluded: Asn1Constraint): Asn1Constraint {
    return new Except(null, excluded);
  },

  /** A constraint with an extension marker: (root, ...) or (root, ..., additions). */
  extensible(root: Asn1Constraint, additions: Asn1Constraint | null = null): Asn1Constraint {
    return new Extensible(root, additions);
  },

  /**
   * The constraint of another type: a contained subtype, or the type a type is defined as.
   *
   * @param declared Gives the constraint of the type, or null if it has none.  It is asked when a value is
   *     checked, since types may include each other.
   */
  includes(name: string, declared: () => Asn1Constraint | null): Asn1Constraint {
    return new Includes(name, declared);
  },

  /** WITH COMPONENT (constraint), for the items of a SEQUENCE OF. */
  withComponent(constraint: Asn1Constraint): Asn1Constraint {
    return new WithComponent(constraint);
  },

  /**
   * WITH COMPONENTS, for a SEQUENCE, SET or CHOICE.
   *
   * @param partial Whether the specification starts with "...", so that components that aren't listed aren't
   *     constrained
   */
  withComponents(partial: boolean, ...components: ComponentConstraint[]): Asn1Constraint {
    return new WithComponents(partial, components);
  },

  /** The constraints written after the types of the components, checked like a partial WITH COMPONENTS. */
  componentTypes(...components: ComponentConstraint[]): Asn1Constraint {
    return new WithComponents(true, components);
  },

  /** The constraint written after the item type of a SEQUENCE OF. */
  itemType(constraint: Asn1Constraint): Asn1Constraint {
    return new WithComponent(constraint);
  },

  /** A component of WITH COMPONENTS, with a value constraint or a presence constraint or both. */
  component(name: string, constraint: Asn1Constraint | Presence | null, presence: Presence = "NONE"): ComponentConstraint {
    if (typeof constraint === "string") return { name, constraint: null, presence: constraint };
    return { name, constraint, presence };
  },

  /** A constraint that is kept but can't be checked, eg CONTAINING or CONSTRAINED BY. */
  unchecked(text: string): Asn1Constraint {
    return new Single(text, () => null);
  },

  /** The message for an open type value with an id that its object set doesn't have. */
  unknownId(path: string, objectSet: string): string {
    return `${path}: the id isn't in the object set ${objectSet}`;
  },

  /** The message for an open type value of a type that its object set doesn't give the id. */
  wrongType(path: string, type: string, objectSet: string): string {
    return `${path}: ${type} isn't the type for the id in the object set ${objectSet}`;
  },

  /** A SEQUENCE, SET or CHOICE value, as WITH COMPONENTS reads it. */
  structure(choice: boolean, components: () => Asn1Component[]): Structure {
    return new Structure(choice, components);
  },

  /** A component of a value, as WITH COMPONENTS reads it. */
  member(name: string, value: unknown, optional = false): Asn1Component {
    return { name, value, optional };
  },
};
