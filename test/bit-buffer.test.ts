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
import { BigBounds, BitBuffer, Bounds, UperRuntime, parseJson, writeJson } from "@neaeraconsulting/asn1ts-runtime";

// The wire layer of the runtime, with octets worked out by hand from X.691 10 and 11: numbers past 32 and 53
// bits, which a number of JavaScript doesn't hold in its bitwise operators or at all.

test("bits of a buffer", () => {
  const bits = new BitBuffer();
  bits.append(5, 3);
  bits.append(true);
  bits.append(0xffffffff, 32);
  bits.append(2 ** 40 + 3, 41);
  bits.append(-1n, 64);
  assert.equal(bits.length, 3 + 1 + 32 + 41 + 64);
  assert.equal(bits.consumeLong(3), 5);
  assert.equal(bits.consumeBit(), true);
  assert.equal(bits.consumeLong(32), 0xffffffff);
  assert.equal(bits.consumeLong(41), 2 ** 40 + 3);
  assert.equal(bits.consumeBig(64), 2n ** 64n - 1n);
  assert.ok(bits.isEmpty);
  assert.throws(() => new BitBuffer().consumeLong(54), RangeError);
});

test("a view shares the array and copies it before it is appended to", () => {
  const bits = BitBuffer.wrap(Uint8Array.of(0xab, 0xcd, 0xef));
  const head = bits.consume(12);
  assert.equal(head.hexString(), "AB C0".replace(" ", ""));
  head.append(1, 4);
  assert.equal(head.hexString(), "ABC1");
  assert.equal(bits.consumeLong(12), 0xdef);
});

test("aligned fields", () => {
  const bits = new BitBuffer();
  bits.append(1, 1);
  bits.padToOctet();
  bits.append(0x5a, 8);
  assert.equal(bits.hexString(), "805A");
  const read = BitBuffer.wrap(bits.toByteArray());
  assert.equal(read.consumeBit(), true);
  read.skipToOctet();
  assert.equal(read.peekOctet(0), 0x5a);
  assert.equal(read.consumeLong(8), 0x5a);
});

test("constrained whole numbers of up to 53 bits are numbers", () => {
  const bits = new BitBuffer();
  const max = Number.MAX_SAFE_INTEGER;
  UperRuntime.appendInteger(bits, max, new Bounds(0, max), "Big");
  assert.equal(bits.length, 53);
  assert.equal(UperRuntime.consumeInteger(BitBuffer.wrap(bits.toByteArray()), new Bounds(0, max)), max);
  // Past what a number holds, an unconstrained number is refused rather than rounded
  const wide = new BitBuffer();
  UperRuntime.appendUnconstrainedWholeNumber(wide, 2n ** 60n);
  assert.throws(() => UperRuntime.consumeUnconstrainedWholeNumber(BitBuffer.wrap(wide.toByteArray())), RangeError);
});

test("an INTEGER of any size", () => {
  const range = new BigBounds(null, null);
  for (const number of [0n, -1n, 2n ** 70n, -(2n ** 70n) - 1n]) {
    const bits = new BitBuffer();
    UperRuntime.appendBigInteger(bits, number, range, "Any");
    assert.equal(UperRuntime.consumeBigInteger(BitBuffer.wrap(bits.toByteArray()), range), number);
  }
});

test("JSON keeps the order of members and the text of numbers", () => {
  const text = '{"b":1,"a":[true,null,"x\\n\\u0001"],"c":123456789012345678901234567890}';
  assert.equal(writeJson(parseJson(text)), text);
});
