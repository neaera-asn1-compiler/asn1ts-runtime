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

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BitString, Constraints, EnumValue, checkConstraints, hexToBytes, type Asn1Constraint, type Checked,
} from "@neaeraconsulting/asn1ts-runtime";

// Tests each factory of Constraints: its notation (X.680 49 to 51) and its violation messages.

const { component } = Constraints;

/** The violations of a value, after checking that permits agrees with them. */
function violations(constraint: Asn1Constraint, value: unknown, strict = false): string[] {
  const found: string[] = [];
  constraint.check(value, "v", strict, found);
  assert.equal(constraint.permits(value, strict), found.length === 0, `permits and check of ${String(value)}`);
  return found;
}

/** A SEQUENCE { apples INTEGER, pears INTEGER OPTIONAL }, as WITH COMPONENTS reads it. */
function basket(apples?: number, pears?: number) {
  return Constraints.structure(false, () => [Constraints.member("apples", apples),
    Constraints.member("pears", pears, true)]);
}

/** A CHOICE { plum INTEGER, pear INTEGER }. */
function pick(name: string, value: number) {
  return Constraints.structure(true, () => [Constraints.member(name, value)]);
}

test("ranges", () => {
  const count = Constraints.range(0, 7);
  assert.equal(count.describe(), "0..7");
  assert.deepEqual(violations(count, 8), ["v: 8 is not in (0..7)"]);
  assert.deepEqual(violations(count, 7), []);
  assert.equal(Constraints.range(null, null).describe(), "MIN..MAX");
  assert.equal(Constraints.value(5).describe(), "5");
  // A bound past a 64-bit number (X.680 51.4)
  const unsigned = Constraints.rangeUpTo(0, "18446744073709551615");
  assert.equal(unsigned.describe(), "0..18446744073709551615");
  assert.ok(unsigned.permits(18446744073709551615n, false));
  assert.deepEqual(violations(unsigned, 18446744073709551616n), ["v: 18446744073709551616 is not in (0..18446744073709551615)"]);
  assert.ok(!unsigned.permits(-1n, false));
  assert.ok(count.permits("not a number", false));
  const wide = Constraints.wideRange("-9223372036854775809", "0");
  assert.equal(wide.describe(), "-9223372036854775809..0");
  assert.ok(wide.permits(-9223372036854775809n, false));
  assert.ok(wide.permits(-1, false));
  assert.ok(!wide.permits(1, false));
  assert.equal(Constraints.wideRange(null, null).describe(), "MIN..MAX");
});

test("single values", () => {
  // X.680 51.2
  const yes = Constraints.bool(true);
  assert.equal(yes.describe(), "TRUE");
  assert.deepEqual(violations(yes, false), ["v: FALSE is not in (TRUE)"]);
  const ripe = Constraints.text("ripe");
  assert.deepEqual(violations(ripe, "raw"), ['v: "raw" is not in ("ripe")']);
  assert.deepEqual(violations(ripe, "ripe"), []);
  assert.ok(ripe.permits(3, false));
  const pear = Constraints.name("pear");
  assert.deepEqual(violations(pear, new EnumValue("apple")), ["v: apple is not in (pear)"]);
  assert.deepEqual(violations(pear, new EnumValue("pear")), []);
  const hex = Constraints.hex("00FF");
  assert.ok(hex.permits(hexToBytes("00ff"), false));
  assert.ok(hex.permits(BitString.fromHex("00FF"), false));
  assert.deepEqual(violations(hex, hexToBytes("01")), ["v: '01'H is not in ('00FF'H)"]);
  assert.ok(hex.permits(5, false));
  const bits = Constraints.bits("0101");
  assert.ok(bits.permits(BitString.fromBinaryString("0101"), false));
  assert.deepEqual(violations(bits, BitString.fromBinaryString("011")), ["v: '011'B is not in ('0101'B)"]);
  // Named bits as the bits that are set (X.680 22.4)
  const set = Constraints.bitsSet(2, 0, 0);
  assert.equal(set.describe(), "{0, 2}");
  assert.ok(set.permits(BitString.of(3, 0, 2), false));
  assert.ok(!set.permits(BitString.of(3, 0), false));
  const anything = Constraints.unchecked("CONSTRAINED BY {}");
  assert.equal(anything.describe(), "CONSTRAINED BY {}");
  assert.ok(anything.permits("whatever", true));
});

test("time settings and ranges", () => {
  // X.680 51.10 and 51.11
  const date = Constraints.settings("Basic=Date");
  assert.equal(date.describe(), 'SETTINGS "Basic=Date"');
  assert.ok(date.permits("2026-07-04", false));
  assert.ok(!date.permits("15:30:00", false));
  assert.ok(!date.permits("not a time", false));
  const july = Constraints.timeRange("2026-07-01", "2026-07-31");
  assert.equal(july.describe(), '"2026-07-01".."2026-07-31"');
  assert.ok(july.permits("2026-07-04", false));
  assert.deepEqual(violations(july, "2026-08-01"), ['v: "2026-08-01" is not in ("2026-07-01".."2026-07-31")']);
  assert.ok(!july.permits("not a time", false));
});

test("sizes", () => {
  // X.680 51.5: SIZE counts items, octets, bits or characters
  const size = Constraints.size(Constraints.range(1, 3));
  assert.equal(size.describe(), "SIZE (1..3)");
  assert.deepEqual(violations(size, [1, 2, 3, 4]), ["v: size 4 is not in (SIZE (1..3))"]);
  assert.deepEqual(violations(size, new Uint8Array(0)), ["v: size 0 is not in (SIZE (1..3))"]);
  assert.deepEqual(violations(size, BitString.fromBinaryString("10101")), ["v: size 5 is not in (SIZE (1..3))"]);
  // A character past the Basic Multilingual Plane is one character
  assert.deepEqual(violations(size, "a\u{1F34A}b"), []);
  assert.ok(size.permits(12, false));
});

test("alphabets", () => {
  // X.680 51.7
  const abc = Constraints.from(Constraints.chars("a", "c"));
  assert.equal(abc.describe(), 'FROM ("a".."c")');
  assert.deepEqual(violations(abc, "abd"), ['v: the character "d" is not in (FROM ("a".."c"))']);
  assert.deepEqual(violations(abc, "aé"), ['v: the character "é" is not in (FROM ("a".."c"))']);
  assert.deepEqual(violations(abc, "\u{1F34A}"), ['v: the character "\u{1F34A}" is not in (FROM ("a".."c"))']);
  assert.ok(abc.permits(5, false));
  const fruit = Constraints.from(Constraints.text("\u{1F34A}\u{1F34E}"));
  assert.deepEqual(violations(fruit, "\u{1F34E}\u{1F34A}"), []);
  // The alphabets of X.680 41
  assert.equal(Constraints.numericString().describe(), "NumericString");
  assert.ok(Constraints.numericString().permits("12 34", false));
  assert.ok(!Constraints.numericString().permits("12a", false));
  assert.deepEqual(violations(Constraints.printableString(), "a*"), ['v: the character "*" is not in (PrintableString)']);
  assert.ok(Constraints.printableString().permits("Fig (ripe), 2/3 = ok?", false));
  assert.ok(!Constraints.visibleString().permits("a\u0007", false));
  assert.ok(Constraints.visibleString().permits("a~ b", false));
  assert.ok(Constraints.ia5String().permits("a\u0007", false));
  assert.ok(!Constraints.ia5String().permits("é", false));
});

test("set operations", () => {
  // X.680 46: unions, intersections and EXCEPT, with nested ones in parentheses
  const low = Constraints.range(0, 3);
  const high = Constraints.range(10, 12);
  const either = Constraints.union(low, high);
  assert.equal(either.describe(), "0..3 | 10..12");
  assert.deepEqual(violations(either, 5), ["v: 5 is not in (0..3 | 10..12)"]);
  assert.ok(either.permits(11, false));
  assert.equal(Constraints.union(low), low);
  const both = Constraints.intersection(either, Constraints.range(0, 10));
  assert.equal(both.describe(), "(0..3 | 10..12) ^ 0..10");
  assert.deepEqual(violations(both, 11), ["v: 11 is not in (0..10)"]);
  assert.equal(Constraints.intersection(low), low);
  const notFive = Constraints.except(Constraints.range(0, 10), Constraints.value(5));
  assert.equal(notFive.describe(), "0..10 EXCEPT 5");
  assert.deepEqual(violations(notFive, 5), ["v: 5 is not in (0..10 EXCEPT 5)"]);
  assert.ok(notFive.permits(6, false));
  const notZero = Constraints.allExcept(Constraints.value(0));
  assert.equal(notZero.describe(), "ALL EXCEPT 0");
  assert.ok(!notZero.permits(0, false));
  assert.equal(Constraints.allExcept(either).describe(), "ALL EXCEPT (0..3 | 10..12)");
});

test("extensible constraints", () => {
  // X.680 50: a value outside the root is a violation only in a strict check
  const root = Constraints.extensible(Constraints.range(0, 7));
  assert.equal(root.describe(), "0..7, ...");
  assert.deepEqual(violations(root, 9), []);
  assert.deepEqual(violations(root, 9, true), ["v: 9 is not in (0..7)"]);
  const added = Constraints.extensible(Constraints.range(0, 7), Constraints.value(9));
  assert.equal(added.describe(), "0..7, ..., 9");
  assert.deepEqual(violations(added, 9, true), []);
  assert.deepEqual(violations(added, 10, true), ["v: 10 is not in (0..7, ..., 9)"]);
  assert.equal(Constraints.union(root, Constraints.value(9)).describe(), "(0..7, ...) | 9");
});

test("included types", () => {
  // X.680 51.3: a contained subtype, resolved lazily
  const small = Constraints.includes("Small", () => Constraints.range(0, 3));
  assert.equal(small.describe(), "Small");
  assert.deepEqual(violations(small, 4), ["v: 4 is not in (0..3)"]);
  assert.ok(small.permits(2, false));
  const open = Constraints.includes("Open", () => null);
  assert.deepEqual(violations(open, 4), []);
});

test("items of a list", () => {
  // X.680 51.8.3: WITH COMPONENT
  const digits = Constraints.withComponent(Constraints.range(0, 9));
  assert.equal(digits.describe(), "WITH COMPONENT (0..9)");
  assert.deepEqual(violations(digits, [1, 12, 3]), ["v[1]: 12 is not in (0..9)"]);
  assert.ok(digits.permits("not a list", false));
  assert.equal(Constraints.itemType(Constraints.range(0, 9)).describe(), "WITH COMPONENT (0..9)");
});

test("components of a sequence", () => {
  // X.680 51.8.6 to 51.8.9: a full specification makes listed components PRESENT by default and unlisted
  // OPTIONAL ones ABSENT
  const full = Constraints.withComponents(false, component("apples", Constraints.range(0, 5)));
  assert.equal(full.describe(), "WITH COMPONENTS {apples (0..5)}");
  assert.deepEqual(violations(full, basket(3)), []);
  assert.deepEqual(violations(full, basket(3, 1)),
    ["v.pears: is present, but isn't listed in WITH COMPONENTS {apples (0..5)}"]);
  assert.deepEqual(violations(full, basket()), ["v.apples: is absent, but has to be PRESENT"]);
  assert.deepEqual(violations(full, basket(9)), ["v.apples: 9 is not in (0..5)"]);
  const noPears = Constraints.withComponents(true, component("pears", "ABSENT"));
  assert.equal(noPears.describe(), "WITH COMPONENTS {..., pears ABSENT}");
  assert.deepEqual(violations(noPears, basket(3, 1)), ["v.pears: is present, but has to be ABSENT"]);
  assert.deepEqual(violations(noPears, basket(3)), []);
  const pears = Constraints.componentTypes(component("pears", Constraints.range(1, 2), "PRESENT"));
  assert.equal(pears.describe(), "WITH COMPONENTS {..., pears (1..2) PRESENT}");
  assert.deepEqual(violations(pears, basket(3)), ["v.pears: is absent, but has to be PRESENT"]);
  assert.deepEqual(violations(pears, basket(3, 4)), ["v.pears: 4 is not in (1..2)"]);
  assert.ok(full.permits("not a structure", false));
});

test("components of a choice", () => {
  // For a CHOICE, PRESENT and ABSENT apply to the chosen alternative (X.680 51.8.10)
  const pear = Constraints.withComponents(true, component("pear", "PRESENT"));
  assert.deepEqual(violations(pear, pick("plum", 3)), ["v.plum: is chosen, but pear has to be PRESENT"]);
  assert.deepEqual(violations(pear, pick("pear", 3)), []);
  const noPlum = Constraints.withComponents(true, component("plum", "ABSENT"));
  assert.deepEqual(violations(noPlum, pick("plum", 3)), ["v.plum: is chosen, but has to be ABSENT"]);
  const onlyPear = Constraints.withComponents(false, component("pear", Constraints.range(0, 2)));
  assert.deepEqual(violations(onlyPear, pick("plum", 3)),
    ["v.plum: is chosen, but isn't listed in WITH COMPONENTS {pear (0..2)}"]);
  assert.deepEqual(violations(onlyPear, pick("pear", 3)), ["v.pear: 3 is not in (0..2)"]);
  assert.deepEqual(violations(Constraints.withComponents(true), pick("plum", 3)), []);
  // A failed union lists the reason for each alternative
  assert.deepEqual(violations(Constraints.union(pear, onlyPear), pick("plum", 3)),
    ["v: none of the 2 alternatives of the constraint is satisfied [v.plum: is chosen, but pear has to be PRESENT; " +
      "v.plum: is chosen, but isn't listed in WITH COMPONENTS {pear (0..2)}]"]);
});

test("long descriptions are cut", () => {
  const many = Constraints.union(...Array.from({ length: 60 }, (_, i) => Constraints.value(1000 + i)));
  const found = violations(many, 1);
  assert.equal(found.length, 1);
  assert.ok(found[0]!.endsWith(" ...)"), found[0]);
  assert.ok(found[0]!.length < 230, found[0]);
});

test("object set messages", () => {
  assert.equal(Constraints.unknownId("v.item", "Crops"), "v.item: the id isn't in the object set Crops");
  assert.equal(Constraints.wrongType("v.item", "Apple", "Crops"),
    "v.item: Apple isn't the type for the id in the object set Crops");
});

test("checked values", () => {
  const weight: Checked<number> = {
    name: "Weight",
    check(value, path, strict, violations) {
      Constraints.range(0, 100).check(value, `${path}.grams`, strict, violations);
    },
  };
  assert.deepEqual(checkConstraints(weight, 101), ["Weight.grams: 101 is not in (0..100)"]);
  assert.deepEqual(checkConstraints(weight, 50, true), []);
  assert.deepEqual(violations(Constraints.realRange(0, 1, false, false), 2.5), ["v: 2.5 is not in (0..1)"]);
});
