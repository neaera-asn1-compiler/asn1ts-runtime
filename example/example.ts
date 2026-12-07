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

import { Uper, Jer, checkConstraints, toHex } from "@neaeraconsulting/asn1ts-runtime";
import * as UperCodec from "./generated/fruit/Fruit_Basket/UperCodec.ts";
import * as JerCodec from "./generated/fruit/Fruit_Basket/JerCodec.ts";
import * as Checks from "./generated/fruit/Fruit_Basket/Checks.ts";

const octets = Uper.encode(UperCodec.Basket, { apples: 3 });
const basket = Uper.decode(UperCodec.Basket, octets);
console.log("UPER:", toHex(octets));
console.log("JER:", Jer.encode(JerCodec.Basket, basket));
console.log("Violations:", checkConstraints(Checks.Basket, { apples: 30 }));
