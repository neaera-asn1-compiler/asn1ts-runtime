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
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Checks that each unit of the Open ASN.1 Test Suite in test/suite encodes, decodes and rejects its
// vectors as the suite expects.  A unit is one ASN.1 source of the suite, usually a single .asn file of
// modules on one feature.

interface Bridge {
  types(): string;
  decode(type: string, encoding: string, hex: string, strict: boolean): string;
  encode(type: string, encoding: string, json: string, strict: boolean): string;
}

interface Result {
  readonly ok: boolean;
  readonly value?: string;
  readonly error?: string;
  readonly violations?: string[];
}

interface Row {
  readonly scope: string;
  readonly module: string;
  readonly type: string;
  readonly label: string;
  readonly encoding: string;
  readonly octets: string;
  readonly jer: string;
  readonly clause: string;
}

const suite = join(dirname(fileURLToPath(import.meta.url)), "suite");

function rows(unit: string): Row[] {
  const lines = readFileSync(join(suite, "vectors", `${unit}.tsv`), "utf-8").split("\n").slice(1);
  return lines.filter((line) => line.length > 0).map((line) => {
    const [scope, module, type, label, encoding, octets, jer, clause] = line.split("\t");
    return { scope: scope!, module: module!, type: type!, label: label!, encoding: encoding!, octets: octets!,
      jer: jer!, clause: clause! };
  });
}

function call(text: string): Result {
  return JSON.parse(text) as Result;
}

// The problem with a row, or null if it passes
function check(bridge: Bridge, row: Row): string | null {
  const type = `${row.module}.${row.type}`;
  const encoding = row.encoding;
  const octets = row.octets.toUpperCase();
  const encode = (json: string): Result => call(bridge.encode(type, encoding, json, false));
  const decode = (hex: string): Result => call(bridge.decode(type, encoding, hex, false));
  if (row.scope === "main") {
    const written = encode(row.jer);
    if (!written.ok) return `encode: ${written.error}`;
    // Where the clauses let the sender choose, the row has each encoding, with | between them
    const forms = row.octets === "-" ? [written.value!] : octets.split("|");
    if (!forms.includes(written.value!)) return `written as ${written.value}, where ${row.clause} gives ${octets}`;
    for (const form of forms) {
      const read = decode(form);
      if (!read.ok) return `decode: ${read.error}`;
      if (read.violations!.length > 0) return `read with violations ${read.violations!.join("; ")}`;
      const again = encode(read.value!);
      if (!again.ok) return `encode again: ${again.error}`;
      if (!forms.includes(again.value!)) return `read as ${read.value}, written again as ${again.value}`;
    }
    return null;
  }
  if (row.scope === "decode-only") {
    const read = decode(octets);
    // A value with an item or an alternative of a later version is read, and has no JSON, which the bridge gives
    if (row.jer === "" && !read.ok && /An unknown .* can't be written/.test(read.error!)) return null;
    if (!read.ok) return `decode: ${read.error}`;
    for (const canonical of ["der", "oer", "uper"]) {
      const of = (json: string): Result => call(bridge.encode(type, canonical, json, false));
      const expected = of(row.jer);
      const actual = of(read.value!);
      if (!expected.ok && !actual.ok) continue;
      if (expected.value !== actual.value) return `read as ${read.value}, where ${row.clause} gives ${row.jer}`;
      return null;
    }
    return `no encoding writes ${row.jer}`;
  }
  const refused = row.octets === "-" ? encode(row.jer) : decode(octets);
  if (!refused.ok || refused.violations!.length > 0) return null;
  return `accepted as ${refused.value}, where ${row.clause} refuses it`;
}

const units = readdirSync(suite, { withFileTypes: true }).filter((it) => it.isDirectory() && it.name !== "vectors")
  .map((it) => it.name).sort();

test("every unit has its bridge and its vectors", () => {
  assert.ok(units.length >= 40, `${units.length} units`);
  for (const unit of units) {
    assert.ok(readdirSync(join(suite, unit)).includes("bridge.ts"), unit);
  }
});

for (const unit of units) {
  test(`suite ${unit}`, async () => {
    const bridge = await import(`./suite/${unit}/bridge.ts`) as Bridge;
    const types = new Set(JSON.parse(bridge.types()) as string[]);
    const problems: string[] = [];
    for (const row of rows(unit)) {
      if (!types.has(`${row.module}.${row.type}`)) {
        problems.push(`${row.module}.${row.type}: no such type`);
        continue;
      }
      let problem: string | null;
      try {
        problem = check(bridge, row);
      } catch (e) {
        problem = String(e);
      }
      if (problem !== null) {
        problems.push(`${row.scope} ${row.module}.${row.type} ${row.label} ${row.encoding}: ${problem}`);
      }
    }
    assert.deepEqual(problems.slice(0, 20), [], `${problems.length} problems`);
  });
}
