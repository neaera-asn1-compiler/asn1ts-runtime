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
  AperRuntime, Asn1Real, BerRuntime, BitBuffer, Constraints, JerRuntime, JsonNumber, OerRuntime, Reals, UperRuntime, hexToBytes,
  parseJson, same, toHex, writeJson,
} from "@neaeraconsulting/asn1ts-runtime";

// REAL with octets worked out by hand from X.690 8.5 and 11.3.1: base 2, F = 0, an odd mantissa and the fewest
// octets of each part.

function value(hex: string, strict = false): number {
  return Reals.value(hexToBytes(hex), strict).double;
}

test("DER contents of numbers", () => {
  const cases: [number, string][] = [
    [1, "800001"],
    [0.5, "80FF01"],
    [-2.5, "C0FF05"],
    [3, "800003"],
    [1024, "800A01"],
    [2 ** 127, "807F01"],
    [2 ** 128, "81008001"],
    [2 ** -128, "808001"],
    [2 ** -129, "81FF7F01"],
    [0.1, "80C90CCCCCCCCCCCCD"],
    [5e-324, "81FBCE01"],
    [Number.MAX_VALUE, "8103CB1FFFFFFFFFFFFF"],
    [0, ""],
    [-0, "43"],
    [Infinity, "40"],
    [-Infinity, "41"],
    [NaN, "42"],
  ];
  for (const [number, hex] of cases) {
    assert.equal(toHex(Reals.octets(Asn1Real.of(number))), hex, String(number));
    assert.ok(Object.is(value(hex, true), number), hex);
  }
});

test("binary forms that aren't DER", () => {
  const cases: [string, number][] = [
    ["900001", 1],
    ["900101", 8],
    ["90FF01", 0.125],
    ["A00101", 16],
    ["840001", 2],
    ["8C0001", 8],
    ["800004", 4],
    ["8200000001", 1],
    ["83010001", 1],
    ["80000001", 1],
    ["C10000" + "02", -2],
  ];
  for (const [hex, number] of cases) {
    assert.ok(Object.is(value(hex), number), hex);
    assert.throws(() => value(hex, true), /isn't in the form of DER/, hex);
  }
});

test("rounding a long mantissa once, to even on a tie", () => {
  assert.equal(value("800020000000000001"), 2 ** 53);
  assert.equal(value("800020000000000003"), 2 ** 53 + 4);
  assert.equal(value("80004000000000000200" + "01"), 2 ** 70 + 2 ** 18);
  assert.equal(value("80004000000000000200" + "00"), 2 ** 70);
  assert.equal(value("81FBCD03"), 2 ** -1073);
  assert.equal(value("81FBCC03"), 2 ** -1074);
});

test("decimal forms", () => {
  const latin = (form: number, text: string) =>
    toHex(Uint8Array.of(form, ...[...text].map((ch) => ch.charCodeAt(0))));
  assert.equal(value(latin(1, "12")), 12);
  assert.equal(value(latin(1, " -12")), -12);
  assert.equal(value(latin(2, "1.5")), 1.5);
  assert.equal(value(latin(2, "1,5")), 1.5);
  assert.equal(value(latin(2, ".5")), 0.5);
  assert.equal(value(latin(3, "15E-1")), 1.5);
  assert.equal(value(latin(3, "-25.E-1")), -2.5);
  assert.equal(value(latin(3, "0.1E1")), 1);
  assert.ok(Object.is(value(latin(3, "-0.E0")), -0));
  assert.equal(value(latin(3, "15.E-1"), true), 1.5);
  assert.equal(value(latin(3, "-1.E+0"), true), -1);
  for (const text of ["1.5E0", "15E-1", "10.E1", "1.E+1", "1.E01", " 1.E1", "+1.E1"]) {
    assert.throws(() => value(latin(3, text), true), /isn't in the NR3 form of DER/, text);
  }
  assert.throws(() => value(latin(2, "1.5"), true), /isn't in the NR3 form of DER/);
  assert.throws(() => value(latin(4, "1")), /The decimal form 04 of REAL is reserved/);
  assert.throws(() => value(latin(1, "")), /A REAL has no digits/);
  assert.throws(() => value(latin(1, "1x")), /isn't a number of ISO 6093: 1x/);
});

test("malformed contents", () => {
  assert.throws(() => value("44"), /The special value 44 of REAL is reserved/);
  assert.throws(() => value("4000"), /A special value of REAL has one octet of contents, not 2/);
  assert.throws(() => value("B00001"), /The base of a REAL is reserved/);
  assert.throws(() => value("83"), /A REAL ends before the length of its exponent/);
  assert.throws(() => value("830001"), /The exponent of a REAL has no octets/);
  assert.throws(() => value("8000"), /A REAL ends before its mantissa/);
  // An exponent in more octets than it needs, which DER refuses
  assert.equal(value("8302000001"), 1);
  assert.equal(value("8302FFFF01"), 0.5);
  assert.throws(() => value("8302000001", true), /The exponent of a REAL is in more octets than it needs/);
  assert.throws(() => value("8302FFFF01", true), /The exponent of a REAL is in more octets than it needs/);
  assert.ok(Object.is(value("8302FF7F01"), 2 ** -129));
});

test("past what a binary64 holds, not an infinity or 0", () => {
  for (const hex of ["817FFF01", "C17FFF01", "81040001"]) {
    assert.throws(() => value(hex), /^RangeError: A REAL is larger than a binary64 holds$/, hex);
  }
  for (const hex of ["818000" + "01", "81FBCC01"]) {
    assert.throws(() => value(hex), /^RangeError: A REAL is nearer to 0 than a binary64 holds$/, hex);
  }
  assert.throws(() => Reals.parse("1e400"), /larger than a binary64 holds/);
  assert.throws(() => Reals.parse("-1e-400"), /nearer to 0 than a binary64 holds/);
  assert.equal(Reals.parse("0e-400"), 0);
});

test("PER, OER and BER", () => {
  for (const runtime of [UperRuntime, AperRuntime]) {
    const bits = new BitBuffer();
    runtime.appendReal(bits, Asn1Real.of(1));
    runtime.appendReal(bits, Asn1Real.of(NaN));
    assert.equal(toHex(bits.toByteArray()), "038000010142");
    const read = BitBuffer.wrap(bits.toByteArray());
    assert.equal(runtime.consumeReal(read).double, 1);
    assert.ok(Number.isNaN(runtime.consumeReal(read).double));
  }

  const oer = new BitBuffer();
  OerRuntime.appendReal(oer, Asn1Real.of(-2.5));
  OerRuntime.appendRealBinary32(oer, Asn1Real.of(1));
  OerRuntime.appendRealBinary32(oer, Asn1Real.of(-Infinity));
  OerRuntime.appendRealBinary64(oer, Asn1Real.of(1));
  OerRuntime.appendRealBinary64(oer, Asn1Real.of(-0));
  assert.equal(toHex(oer.toByteArray()), "03C0FF05" + "3F800000" + "FF800000" + "3FF0000000000000" + "8000000000000000");
  const read = BitBuffer.wrap(oer.toByteArray());
  assert.equal(OerRuntime.consumeReal(read).double, -2.5);
  assert.equal(OerRuntime.consumeRealBinary32(read).double, 1);
  assert.equal(OerRuntime.consumeRealBinary32(read).double, -Infinity);
  assert.equal(OerRuntime.consumeRealBinary64(read).double, 1);
  assert.ok(Object.is(OerRuntime.consumeRealBinary64(read).double, -0));
  assert.throws(() => OerRuntime.appendRealBinary32(new BitBuffer(), Asn1Real.of(0.1)),
    /^RangeError: 0.1 isn't a binary32 of IEEE 754, which OER writes the type as \(X.696 12.2\)$/);
  OerRuntime.appendRealBinary32(new BitBuffer(), Asn1Real.of(NaN));

  const ber = new BitBuffer();
  BerRuntime.appendReal(ber, 9, Asn1Real.of(1));
  BerRuntime.appendReal(ber, 9, Asn1Real.of(0));
  assert.equal(toHex(ber.toByteArray()), "090380000109" + "00");
  const strict = BitBuffer.wrap(hexToBytes("0903800004"));
  strict.strict = true;
  assert.throws(() => BerRuntime.consumeReal(strict, 9, "Weight"), /isn't in the form of DER/);
  assert.equal(BerRuntime.consumeReal(BitBuffer.wrap(hexToBytes("0903800004")), 9, "Weight").double, 4);
});

test("JER", () => {
  const read = (text: string) => JerRuntime.real(parseJson(text), "Weight").double;
  assert.equal(read("1.5"), 1.5);
  assert.equal(read("-2e3"), -2000);
  assert.equal(read("0"), 0);
  assert.ok(Object.is(read('"-0"'), -0));
  assert.equal(read('"INF"'), Infinity);
  assert.equal(read('"-INF"'), -Infinity);
  assert.ok(Number.isNaN(read('"NaN"')));
  assert.equal(read('{"base10Value": 0.1}'), 0.1);
  assert.throws(() => read('"inf"'), /^RangeError: Weight is not a number, INF, -INF, NaN or -0: "inf"$/);
  assert.throws(() => read('{"base10Value": "INF"}'), /^RangeError: Weight is not a number: /);
  assert.throws(() => read('{"base2Value": 1}'), /^RangeError: Weight is not a number: /);
  assert.throws(() => read("true"), /^RangeError: Weight is not a number: true$/);
  assert.throws(() => read("[1]"), /^RangeError: Weight is not a number: /);

  const write = (number: number) => writeJson(JerRuntime.toReal(Asn1Real.of(number)));
  assert.equal(write(1.5), "1.5");
  assert.equal(write(100), "100");
  assert.equal(write(1e21), "1e+21");
  assert.equal(write(5e-7), "5e-7");
  assert.equal(write(0.000001), "0.000001");
  assert.equal(write(5e-324), "5e-324");
  assert.equal(write(-0), '"-0"');
  assert.equal(write(Infinity), '"INF"');
  assert.equal(write(-Infinity), '"-INF"');
  assert.equal(write(NaN), '"NaN"');
  assert.ok(JerRuntime.toReal(Asn1Real.of(2)) instanceof JsonNumber);
});

test("notation, parse and order", () => {
  assert.equal(Reals.notation(NaN), "NOT-A-NUMBER");
  assert.equal(Reals.notation(Infinity), "PLUS-INFINITY");
  assert.equal(Reals.notation(-Infinity), "MINUS-INFINITY");
  assert.equal(Reals.notation(-0), "-0");
  assert.equal(Reals.notation(-1.25), "-1.25");
  assert.throws(() => Reals.number(-0), /is a special value of REAL, not a number/);
  assert.equal(Reals.parse("1.5e2"), 150);
  assert.equal(Reals.parse("1."), 1);
  assert.equal(Reals.parse("-0"), -0);
  assert.equal(Reals.parse(".5"), null);
  assert.equal(Reals.parse("+1"), null);
  assert.equal(Reals.parse("1e"), null);
  const ordered = [-Infinity, -1, -0, 0, 1e-300, 2, Infinity, NaN];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      assert.equal(Reals.compare(ordered[i]!, ordered[j]!), Math.sign(i - j), `${ordered[i]} ${ordered[j]}`);
    }
  }
  assert.ok(Reals.same(NaN, NaN));
  assert.ok(!Reals.same(0, -0));
  assert.ok(same(NaN, NaN));
  assert.ok(!same(0, -0));
});

test("base 10", () => {
  // X.690 11.3.2: the NR3 form, no 0 at either end of the mantissa, and +0 for an exponent of 0
  const values: [string, string][] = [["0.1", "1.E-1"], ["1.25", "125.E-2"], ["100", "1.E2"], ["5", "5.E+0"],
    ["-12.75", "-1275.E-2"], ["6.02E23", "602.E21"], ["1000.0", "1.E3"], ["1E400", "1.E400"]];
  for (const [text, nr3] of values) {
    const real = Asn1Real.base10(text);
    assert.ok(real.isBase10, text);
    const contents = "03" + toHex(Uint8Array.from([...nr3].map((ch) => ch.charCodeAt(0))));
    assert.equal(toHex(Reals.octets(real)), contents, text);
    assert.ok(real.equals(Reals.value(hexToBytes(contents), true)), text);
  }
  // Distinct from the value of base 2, and the same however it is written (X.680 21.3)
  assert.ok(!same(Asn1Real.base10("0.5"), Asn1Real.of(0.5)));
  assert.ok(same(Asn1Real.base10("1.0E2"), Asn1Real.base10(10n, 1)));
  assert.ok(same(Asn1Real.of(0), Asn1Real.base10("0.000")));
  assert.ok(same(Asn1Real.of(-0), Asn1Real.base10("-0")));
  assert.equal(Asn1Real.base10("0.1").double, 0.1);
  // JER: an object of base10Value, or a number where the type has only values of base 10 (X.697 23.1.4)
  assert.equal(writeJson(JerRuntime.toReal(Asn1Real.base10("0.1"))), '{"base10Value":0.1}');
  assert.equal(writeJson(JerRuntime.toReal(Asn1Real.base10("1.25"), true)), "1.25");
  assert.equal(writeJson(JerRuntime.toReal(Asn1Real.base10("1E21"), true)), "1e+21");
  assert.ok(same(JerRuntime.real(parseJson("1.25"), "Price", true), Asn1Real.base10("1.25")));
  assert.ok(same(JerRuntime.real(parseJson("1.25"), "Price"), Asn1Real.of(1.25)));
  assert.equal(Reals.notation(Asn1Real.base10("0.1")), "0.1");
  assert.throws(() => OerRuntime.appendRealBinary64(new BitBuffer(), Asn1Real.base10("0.5")), /is a value of base 10/);
});

test("constraints", () => {
  const zeroToOne = Constraints.realRange(0, 1, false, true);
  assert.equal(zeroToOne.describe(), "0..<1");
  assert.ok(zeroToOne.permits(0, false));
  assert.ok(zeroToOne.permits(0.5, false));
  assert.ok(!zeroToOne.permits(1, false));
  assert.ok(!zeroToOne.permits(-0, false));
  assert.ok(!zeroToOne.permits(NaN, false));
  const positive = Constraints.realRange(0, null, true, false);
  assert.equal(positive.describe(), "0<..MAX");
  assert.ok(positive.permits(Infinity, false));
  assert.ok(!positive.permits(0, false));
  assert.ok(positive.permits(NaN, false));
  assert.equal(Constraints.realRange(null, -0, false, false).describe(), "MIN..-0");
  assert.ok(Constraints.realRange(null, -0, false, false).permits(-Infinity, false));
  assert.ok(Constraints.realRange(null, null, false, false).permits(NaN, false));
  const nan = Constraints.realValue(NaN);
  assert.equal(nan.describe(), "NOT-A-NUMBER");
  assert.ok(nan.permits(NaN, false));
  assert.ok(!nan.permits(1, false));
  assert.equal(Constraints.realRange(Infinity, Infinity, false, false).describe(), "PLUS-INFINITY");
  const violations: string[] = [];
  zeroToOne.check(-0, "weight", false, violations);
  zeroToOne.check(NaN, "weight", false, violations);
  assert.deepEqual(violations, ["weight: -0 is not in (0..<1)", "weight: NOT-A-NUMBER is not in (0..<1)"]);
});
