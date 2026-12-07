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
import { TimeValue } from "@neaeraconsulting/asn1ts-runtime";

// The value notation of TIME and the useful time types (X.680 38), its canonical form (X.690 11.9), and the
// fields that PER and OER write (X.691 32, X.696 29), worked out by hand.

test("contents octets of the useful time types", () => {
  assert.equal(TimeValue.contents("2026-07-04", 31), "20260704");
  assert.equal(TimeValue.contents("2026-07-04T15:30:00", 33), "20260704153000");
  assert.equal(TimeValue.contents("P2DT3H", 34), "2DT3H");
  assert.equal(TimeValue.notation("153000", 32), "15:30:00");
  assert.throws(() => TimeValue.notation("1530", 32));
});
