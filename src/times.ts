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

import type { BitBuffer } from "./bit-buffer.ts";
import { Bounds } from "./values.ts";

function require(condition: boolean, message: () => string = () => "Not a time value"): asserts condition {
  if (!condition) throw new RangeError(message());
}

/**
 * A date (X.680 Table 7).  The year is the century for the form C.
 *
 * @param form C, Y, YM, YMD, YD, YW or YWD
 */
export interface TimeDate {
  readonly form: string;
  readonly year: number;
  readonly month: number;
  readonly week: number;
  readonly day: number;
}

/**
 * A time of day.  The minutes and seconds are -1 when absent, the fraction is the digits after the
 * decimal sign or "", and the difference the minutes added to UTC for the zone LD.
 */
export interface TimeOfDay {
  readonly hours: number;
  readonly minutes: number;
  readonly seconds: number;
  readonly fraction: string;
  readonly zone: string;
  readonly difference: number;
}

/** A date, a time or both */
export interface TimePoint {
  readonly date: TimeDate | null;
  readonly time: TimeOfDay | null;
}

/** A duration: each component of DURATION_PARTS, or -1 when absent, and the digits of the fraction of the last */
export interface TimeDuration {
  readonly parts: number[];
  readonly fraction: string;
}

const DESIGNATORS = "YMWDHMS";
const DATE_FORMS = ["C", "Y", "YM", "YMD", "YD", "YW", "YWD"];

/** The accuracy of a time as the Time property has it: H, HM or HMS, then Fn for n digits of fraction */
export function accuracy(time: TimeOfDay): string {
  return (time.minutes < 0 ? "H" : time.seconds < 0 ? "HM" : "HMS") + (time.fraction === "" ? "" : `F${time.fraction.length}`);
}

function basicOf(point: TimePoint): string {
  return point.date === null ? "Time" : point.time === null ? "Date" : "Date-Time";
}

function last(duration: TimeDuration): number {
  for (let i = duration.parts.length - 1; i >= 0; i--) if (duration.parts[i]! >= 0) return i;
  return -1;
}

/**
 * A value of TIME or of a useful time type (X.680 38): its value notation read into the time
 * components that the encodings need, and written back in the canonical form of X.690 11.9.  A port
 * of the TimeValue of the Java runtime.
 */
export class TimeValue {
  static readonly BASIC = "Basic";
  static readonly DATE = "Date";
  static readonly YEAR = "Year";
  static readonly TIME = "Time";
  static readonly ZONE = "Local-or-UTC";
  static readonly INTERVAL_TYPE = "Interval-type";
  static readonly SE_POINT = "SE-point";
  static readonly RECURRENCE = "Recurrence";
  static readonly MIDNIGHT = "Midnight";

  /**
   * @param basic Date, Time, Date-Time, Interval or Rec-Interval
   * @param start The point of a date or time, or the start point of an interval
   * @param end The end point of an interval
   * @param intervalType SE, D, SD or DE for an interval, else null
   * @param recurrence The digits of the number of recurrences, "" for unlimited, or null if it doesn't recur
   */
  readonly basic: string;
  readonly start: TimePoint | null;
  readonly end: TimePoint | null;
  readonly duration: TimeDuration | null;
  readonly intervalType: string | null;
  readonly recurrence: string | null;

  constructor(basic: string, start: TimePoint | null, end: TimePoint | null, duration: TimeDuration | null,
    intervalType: string | null, recurrence: string | null) {
    this.basic = basic;
    this.start = start;
    this.end = end;
    this.duration = duration;
    this.intervalType = intervalType;
    this.recurrence = recurrence;
  }

  static point(point: TimePoint): TimeValue {
    return new TimeValue(basicOf(point), point, null, null, null, null);
  }

  /** Reads a value notation, without its quotation marks, or throws RangeError */
  static parse(text: string): TimeValue {
    try {
      return new Reader(text).value();
    } catch {
      throw new RangeError(`Not a time value: ${text}`);
    }
  }

  /** The canonical form of a value notation (X.690 11.9) */
  static canonical(text: string): string {
    return TimeValue.parse(text).toString();
  }

  /** The canonical value notation (X.690 11.9.1), with no quotation marks */
  toString(): string {
    let out = this.recurrence === null ? "" : `R${this.recurrence}/`;
    switch (this.intervalType) {
      case "SE":
        out += writePoint(this.start!, null) + "/" + writePoint(this.end!, this.start);
        break;
      case "D":
        out += writeDuration(this.duration!);
        break;
      case "SD":
        out += writePoint(this.start!, null) + "/" + writeDuration(this.duration!);
        break;
      case "DE":
        out += writeDuration(this.duration!) + "/" + writePoint(this.end!, null);
        break;
      default:
        out += writePoint(this.start!, null);
    }
    return out;
  }

  /** The property settings of the value, by property name */
  settings(): Map<string, string> {
    const settings = new Map<string, string>();
    const point = this.start ?? this.end;
    if (this.intervalType === null) {
      settings.set(TimeValue.BASIC, basicOf(point!));
    } else {
      settings.set(TimeValue.BASIC, this.basic);
      settings.set(TimeValue.INTERVAL_TYPE, this.intervalType);
      if (point !== null) settings.set(TimeValue.SE_POINT, basicOf(point));
    }
    if (point !== null) {
      if (point.date !== null) {
        settings.set(TimeValue.DATE, point.date.form);
        settings.set(TimeValue.YEAR, yearSetting(point.date));
      }
      if (point.time !== null) {
        settings.set(TimeValue.TIME, accuracy(point.time));
        settings.set(TimeValue.ZONE, point.time.zone);
      }
    }
    if (this.recurrence !== null) {
      settings.set(TimeValue.RECURRENCE, this.recurrence === "" ? "Unlimited" : `R${this.recurrence.length}`);
    }
    for (const p of [this.start, this.end]) {
      const midnight = p?.time ? midnightOf(p.time) : null;
      if (midnight !== null) {
        settings.set(TimeValue.MIDNIGHT, midnight);
        break;
      }
    }
    return settings;
  }

  /** Whether the value is in the subtype of SETTINGS with the list (X.680 51.10.5) */
  hasSettings(list: string): boolean {
    const own = this.settings();
    for (const [name, setting] of TimeValue.settingsOf(list)) {
      const value = own.get(name);
      if (value !== undefined && value !== setting) return false;
    }
    return true;
  }

  /** Reads the "PropertySettingsList" of SETTINGS (X.680 51.10.2) */
  static settingsOf(list: string): Map<string, string> {
    const settings = new Map<string, string>();
    for (const pair of list.trim().split(/\s+/)) {
      if (pair === "") continue;
      const equals = pair.indexOf("=");
      require(equals > 0, () => `Not a property setting: ${pair}`);
      settings.set(pair.substring(0, equals), pair.substring(equals + 1));
    }
    return settings;
  }

  /** The row of X.691 Table 2 for the date and year settings, 1 to 14, or 0 if there is none */
  static dateRow(settings: Map<string, string>): number {
    const form = settings.get(TimeValue.DATE);
    const year = settings.get(TimeValue.YEAR);
    if (form === undefined || year === undefined) return 0;
    const k = DATE_FORMS.indexOf(form);
    return k < 0 ? 0 : 2 * k + (year === "Basic" ? 1 : 2);
  }

  /** The row of X.691 Table 2 for the time settings, 15 to 32, or 0 if there is none */
  static timeRow(settings: Map<string, string>): number {
    const accuracy = settings.get(TimeValue.TIME);
    const zone = ["L", "Z", "LD"].indexOf(settings.get(TimeValue.ZONE) ?? "");
    if (accuracy === undefined || zone < 0) return 0;
    const fraction = accuracy.indexOf("F");
    const first = ["H", "HM", "HMS"].indexOf(fraction < 0 ? accuracy : accuracy.substring(0, fraction));
    if (first < 0) return 0;
    return 15 + 3 * first + (fraction < 0 ? 0 : 9) + zone;
  }

  /**
   * The main, date and time rows of X.691 Table 2 for the settings, with 0 for a row that is not
   * needed, or all 0 if no row applies.  For a type, rows 33, 36, 40, 43, 46, 50 and 53 take only
   * the date rows 7 to 10, 13 and 14 (32.1.2); a value has every date row.
   */
  static rows(settings: Map<string, string>, type: boolean): [number, number, number] {
    const basic = settings.get(TimeValue.BASIC);
    const date = TimeValue.dateRow(settings);
    const time = TimeValue.timeRow(settings);
    const dateOfDateTime = date > 0 && (!type || (date >= 7 && date <= 10) || date >= 13);
    switch (basic) {
      case "Date":
        return date > 0 ? [date, 0, 0] : [0, 0, 0];
      case "Time":
        return time > 0 ? [time, 0, 0] : [0, 0, 0];
      case "Date-Time":
        return dateOfDateTime && time > 0 ? [33, date, time] : [0, 0, 0];
      case "Interval":
      case "Rec-Interval": {
        const intervalType = settings.get(TimeValue.INTERVAL_TYPE);
        const base = basic === "Interval" ? 34 : 44;
        if (intervalType === "D") return [base + 3, 0, 0];
        const first = intervalType === "SE" ? base : intervalType === "SD" ? base + 4 : intervalType === "DE" ? base + 7 : -1;
        if (first < 0) return [0, 0, 0];
        switch (settings.get(TimeValue.SE_POINT)) {
          case "Date":
            return date > 0 ? [first, date, 0] : [0, 0, 0];
          case "Time":
            return time > 0 ? [first + 1, 0, time] : [0, 0, 0];
          case "Date-Time":
            return dateOfDateTime && time > 0 ? [first + 2, date, time] : [0, 0, 0];
          default:
            return [0, 0, 0];
        }
      }
      default:
        return [0, 0, 0];
    }
  }

  /** The Date setting of a date row of X.691 Table 2, 1 to 14 */
  static dateForm(row: number): string {
    return DATE_FORMS[Math.floor((row - 1) / 2)]!;
  }

  /** The accuracy H, HM or HMS of a time row of X.691 Table 2, 15 to 32 */
  static timeAccuracy(row: number): string {
    return ["H", "HM", "HMS"][Math.floor((row - 15) / 3) % 3]!;
  }

  /** The Local-or-UTC setting of a time row of X.691 Table 2, 15 to 32 */
  static timeZone(row: number): string {
    return ["L", "Z", "LD"][(row - 15) % 3]!;
  }

  /** The date of a point, which has the form of the date row, or throws RangeError */
  static dateOf(point: TimePoint | null, row: number, type: string): TimeDate {
    const date = point?.date ?? null;
    require(date !== null && date.form === TimeValue.dateForm(row), () => `${type} has a date of the form ${TimeValue.dateForm(row)}`);
    return date;
  }

  /** The time of a point, which has the accuracy and zone of the time row and the digits of fraction */
  static timeOf(point: TimePoint | null, row: number, digits: number, type: string): TimeOfDay {
    const time = point?.time ?? null;
    const wanted = TimeValue.timeAccuracy(row) + (row >= 24 ? `F${digits}` : "");
    require(time !== null && accuracy(time) === wanted && time.zone === TimeValue.timeZone(row),
      () => `${type} has a time of the accuracy ${wanted} and the zone ${TimeValue.timeZone(row)}`);
    return time;
  }

  /** Whether the value is in the range of the two values, as a duration range or a time point range */
  static inRange(value: TimeValue, lower: TimeValue, upper: TimeValue): boolean {
    if (lower.intervalType === "D" && lower.recurrence === null) {
      return value.duration !== null && value.intervalType === "D" && value.recurrence === null
        && durationInRange(value.duration, lower.duration!, upper.duration!);
    }
    const low = lower.start;
    const point = value.start;
    if (low === null || lower.intervalType !== null || point === null || value.intervalType !== null) return false;
    const settings = value.settings();
    const bound = lower.settings();
    settings.delete(TimeValue.MIDNIGHT);
    bound.delete(TimeValue.MIDNIGHT);
    if (settings.size !== bound.size || [...settings].some(([k, v]) => bound.get(k) !== v)) return false;
    if (point.time !== null && point.time.zone === "LD" && point.time.difference !== low.time!.difference) return false;
    return comparePoints(low, point) <= 0 && comparePoints(point, upper.start!) <= 0;
  }

  /** The value notation without the characters that the universal type of the tag leaves out (X.690 8.26) */
  static contents(canonical: string, tag: number): string {
    const removed = REMOVED[tag] ?? "";
    return [...canonical].filter((c) => !removed.includes(c)).join("");
  }

  /** The value notation of the contents octets of a type of the tag, with the characters put back */
  static notation(contents: string, tag: number): string {
    let text: string | null;
    switch (tag) {
      case 31:
        text = contents.length === 8 ? `${contents.substring(0, 4)}-${contents.substring(4, 6)}-${contents.substring(6)}` : null;
        break;
      case 32:
        text = contents.length === 6 ? `${contents.substring(0, 2)}:${contents.substring(2, 4)}:${contents.substring(4)}` : null;
        break;
      case 33:
        text = contents.length === 14
          ? `${TimeValue.notation(contents.substring(0, 8), 31)}T${TimeValue.notation(contents.substring(8), 32)}` : null;
        break;
      case 34:
        text = `P${contents}`;
        break;
      default:
        text = contents;
    }
    if (text === null) throw new RangeError(`Not a time value: ${contents}`);
    TimeValue.parse(text);
    return text;
  }
}

const REMOVED: Record<number, string> = { 31: "-", 32: ":", 33: "-:T", 34: "P" };

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function writePoint(point: TimePoint, startPoint: TimePoint | null): string {
  let out = "";
  if (point.date !== null) {
    out += writeDate(point.date);
    if (point.time !== null) out += "T";
  }
  if (point.time !== null) out += writeTime(point.time, startPoint?.time ?? null);
  return out;
}

function writeDate(date: TimeDate): string {
  const magnitude = Math.abs(date.year);
  if (date.form === "C") return (date.year < 0 ? "-" : magnitude >= 100 ? "+" : "") + pad(magnitude, 2) + "C";
  let out = (date.year < 0 ? "-" : date.year > 9999 ? "+" : "") + pad(magnitude, 4);
  switch (date.form) {
    case "YM":
      out += `-${pad(date.month, 2)}`;
      break;
    case "YMD":
      out += `-${pad(date.month, 2)}-${pad(date.day, 2)}`;
      break;
    case "YD":
      out += `-${pad(date.day, 3)}`;
      break;
    case "YW":
      out += `-W${pad(date.week, 2)}`;
      break;
    case "YWD":
      out += `-W${pad(date.week, 2)}-${date.day}`;
      break;
  }
  return out;
}

// The time difference of an end point that is that of its start is left out (X.690 11.9.1 c)
function writeTime(time: TimeOfDay, startTime: TimeOfDay | null): string {
  let out = pad(time.hours, 2);
  if (time.minutes >= 0) out += `:${pad(time.minutes, 2)}`;
  if (time.seconds >= 0) out += `:${pad(time.seconds, 2)}`;
  if (time.fraction !== "") out += `.${time.fraction}`;
  if (time.zone === "Z") {
    out += "Z";
  } else if (time.zone === "LD" && (startTime === null || startTime.difference !== time.difference || startTime.zone !== "LD")) {
    const difference = Math.abs(time.difference);
    out += (time.difference < 0 ? "-" : "+") + pad(Math.floor(difference / 60), 2);
    if (difference % 60 !== 0) out += `:${pad(difference % 60, 2)}`;
  }
  return out;
}

// A component that is zero is left out unless it is the least significant (X.690 11.9.1 d)
function writeDuration(duration: TimeDuration): string {
  let out = "P";
  const least = last(duration);
  let inTime = false;
  for (let k = 0; k < 7; k++) {
    const part = duration.parts[k]!;
    if (part < 0 || (part === 0 && k !== least)) continue;
    if (k >= 4 && !inTime) {
      out += "T";
      inTime = true;
    }
    out += String(part);
    if (k === least && duration.fraction !== "") out += `.${duration.fraction}`;
    out += DESIGNATORS[k];
  }
  return out;
}

function yearSetting(date: TimeDate): string {
  const digits = String(Math.abs(date.year)).length + (date.form === "C" ? 2 : 0);
  if (digits > 4) return `L${digits}`;
  if (date.year < 0) return "Negative";
  return date.year >= (date.form === "C" ? 15 : 1582) ? "Basic" : "Proleptic";
}

function midnightOf(time: TimeOfDay): string | null {
  const zero = time.minutes <= 0 && time.seconds <= 0 && /^0*$/.test(time.fraction);
  if (!zero) return null;
  return time.hours === 24 ? "End" : time.hours === 0 ? "Start" : null;
}

// Two points with the same settings
function comparePoints(a: TimePoint, b: TimePoint): number {
  if (a.date !== null) {
    const x = [a.date.year, a.date.month, a.date.week, a.date.day];
    const y = [b.date!.year, b.date!.month, b.date!.week, b.date!.day];
    for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return x[k]! < y[k]! ? -1 : 1;
  }
  if (a.time !== null) {
    const x = [a.time.hours, a.time.minutes, a.time.seconds];
    const y = [b.time!.hours, b.time!.minutes, b.time!.seconds];
    for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return x[k]! < y[k]! ? -1 : 1;
    return a.time.fraction < b.time!.fraction ? -1 : a.time.fraction > b.time!.fraction ? 1 : 0;
  }
  return 0;
}

function durationInRange(value: TimeDuration, lower: TimeDuration, upper: TimeDuration): boolean {
  const least = last(lower);
  if (last(value) !== least || last(upper) !== least || value.fraction.length !== lower.fraction.length) return false;
  for (let k = 0; k < least; k++) if (value.parts[k] !== lower.parts[k]) return false;
  return compareDurations(lower, value, least) <= 0 && compareDurations(value, upper, least) <= 0;
}

function compareDurations(a: TimeDuration, b: TimeDuration, least: number): number {
  if (a.parts[least] !== b.parts[least]) return a.parts[least]! < b.parts[least]! ? -1 : 1;
  return a.fraction < b.fraction ? -1 : a.fraction > b.fraction ? 1 : 0;
}

class Reader {
  private i = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  value(): TimeValue {
    let recurrence: string | null = null;
    if (this.peek() === "R") {
      this.i++;
      recurrence = this.digits(0);
      this.expect("/");
    }
    const slash = this.text.indexOf("/", this.i);
    let value: TimeValue;
    if (slash < 0) {
      value = this.peek() === "P" ? new TimeValue("Interval", null, null, this.duration(), "D", null) : TimeValue.point(this.point(null));
    } else if (this.peek() === "P") {
      const duration = this.duration();
      this.expect("/");
      value = new TimeValue("Interval", null, this.point(null), duration, "DE", null);
    } else {
      const start = this.point(null);
      this.expect("/");
      value = this.peek() === "P"
        ? new TimeValue("Interval", start, null, this.duration(), "SD", null)
        : new TimeValue("Interval", start, this.point(start), null, "SE", null);
    }
    require(this.i === this.text.length);
    if (recurrence !== null) {
      require(value.basic === "Interval");
      value = new TimeValue("Rec-Interval", value.start, value.end, value.duration, value.intervalType, recurrence);
    }
    require(value.start === null || value.end === null || basicOf(value.start) === basicOf(value.end));
    return value;
  }

  // A point; an end point can leave out the time difference of the start (X.680 Table 7)
  private point(startPoint: TimePoint | null): TimePoint {
    const isTime = this.text.length >= this.i + 2 && this.isDigit(this.i) && this.isDigit(this.i + 1)
      && (this.i + 2 === this.text.length || ":.,Z+-/".includes(this.text[this.i + 2]!));
    if (isTime) return { date: null, time: this.time(startPoint) };
    const date = this.date();
    if (this.peek() === "T") {
      this.i++;
      return { date, time: this.time(startPoint) };
    }
    return { date, time: null };
  }

  private date(): TimeDate {
    let sign = 0;
    if (this.peek() === "+" || this.peek() === "-") {
      sign = this.peek() === "-" ? -1 : 1;
      this.i++;
    }
    const digits = this.digits(1);
    if (this.peek() === "C") {
      this.i++;
      require(sign === 0 ? digits.length === 2 : (sign < 0 && digits.length === 2) || digits.length >= 3);
      return { form: "C", year: (sign < 0 ? -1 : 1) * Number(digits), month: 0, week: 0, day: 0 };
    }
    require(sign === 0 ? digits.length === 4 : (sign < 0 && digits.length === 4) || digits.length >= 5);
    const year = (sign < 0 ? -1 : 1) * Number(digits);
    require(Number.isSafeInteger(year));
    require(!(sign !== 0 && digits.length === 4 && year === 0));
    if (this.peek() !== "-") return { form: "Y", year, month: 0, week: 0, day: 0 };
    this.i++;
    if (this.peek() === "W") {
      this.i++;
      const week = this.number(2, 1, 53);
      if (this.peek() !== "-") return { form: "YW", year, month: 0, week, day: 0 };
      this.i++;
      return { form: "YWD", year, month: 0, week, day: this.number(1, 1, 7) };
    }
    const part = this.digits(2);
    if (part.length === 3) return { form: "YD", year, month: 0, week: 0, day: check(Number(part), 1, 366) };
    require(part.length === 2);
    const month = check(Number(part), 1, 12);
    if (this.peek() !== "-") return { form: "YM", year, month, week: 0, day: 0 };
    this.i++;
    return { form: "YMD", year, month, week: 0, day: this.number(2, 1, 31) };
  }

  private time(startPoint: TimePoint | null): TimeOfDay {
    const hours = this.number(2, 0, 24);
    let minutes = -1;
    let seconds = -1;
    if (this.peek() === ":") {
      this.i++;
      minutes = this.number(2, 0, 59);
      if (this.peek() === ":") {
        this.i++;
        seconds = this.number(2, 0, 60);
      }
    }
    let fraction = "";
    if (this.peek() === "." || this.peek() === ",") {
      this.i++;
      fraction = this.digits(1);
    }
    require(!(hours === 24 && (minutes > 0 || seconds > 0 || !/^0*$/.test(fraction))));
    let zone = "L";
    let difference = 0;
    if (this.peek() === "Z") {
      this.i++;
      zone = "Z";
    } else if (this.peek() === "+" || this.peek() === "-") {
      const sign = this.peek() === "-" ? -1 : 1;
      this.i++;
      difference = this.number(2, 0, 15) * 60;
      if (this.peek() === ":") {
        this.i++;
        difference += this.number(2, 0, 59);
      }
      require(difference <= 15 * 60);
      difference *= sign;
      zone = "LD";
    } else if (startPoint?.time?.zone === "LD") {
      zone = "LD";
      difference = startPoint.time.difference;
    }
    return { hours, minutes, seconds, fraction, zone, difference };
  }

  private duration(): TimeDuration {
    this.expect("P");
    const parts = [-1, -1, -1, -1, -1, -1, -1];
    let fraction = "";
    let inTime = false;
    let next = 0;
    let any = false;
    while (this.i < this.text.length && fraction === "") {
      if (this.peek() === "T") {
        require(!inTime);
        inTime = true;
        this.i++;
        next = Math.max(next, 4);
        continue;
      }
      if (!this.isDigit(this.i)) break;
      const integral = this.digits(1);
      require(!(integral.length > 1 && integral[0] === "0"));
      if (this.peek() === "." || this.peek() === ",") {
        this.i++;
        fraction = this.digits(1);
      }
      const designator = this.text[this.i++];
      let index = -1;
      for (let k = inTime ? 4 : 0; k < (inTime ? 7 : 4); k++) {
        if (DESIGNATORS[k] === designator && k >= next) {
          index = k;
          break;
        }
      }
      require(index >= 0);
      parts[index] = Number(integral);
      require(Number.isSafeInteger(parts[index]));
      next = index + 1;
      any = true;
    }
    require(any && !(inTime && parts[4]! < 0 && parts[5]! < 0 && parts[6]! < 0));
    if (parts[2]! >= 0) require(parts.every((p, k) => k === 2 || p < 0));
    return { parts, fraction };
  }

  private peek(): string {
    return this.i < this.text.length ? this.text[this.i]! : "\0";
  }

  private expect(c: string): void {
    require(this.peek() === c);
    this.i++;
  }

  private isDigit(at: number): boolean {
    return at < this.text.length && this.text[at]! >= "0" && this.text[at]! <= "9";
  }

  private digits(least: number): string {
    const from = this.i;
    while (this.isDigit(this.i)) this.i++;
    require(this.i - from >= least);
    return this.text.substring(from, this.i);
  }

  private number(count: number, min: number, max: number): number {
    const digits = this.digits(count);
    require(digits.length === count);
    return check(Number(digits), min, max);
  }
}

function check(value: number, min: number, max: number): number {
  require(value >= min && value <= max);
  return value;
}

/** What the PER of the times needs of UperRuntime or AperRuntime */
export interface PerNumbers {
  appendInteger(bits: BitBuffer, number: number, range: Bounds, type: string): void;
  consumeInteger(bits: BitBuffer, range: Bounds): number;
  appendUnconstrainedWholeNumber(bits: BitBuffer, number: number | bigint): void;
  consumeUnconstrainedWholeNumber(bits: BitBuffer): number;
  consumeBigUnconstrained(bits: BitBuffer): bigint;
  appendSemiConstrainedWholeNumber(bits: BitBuffer, number: number | bigint, min: number | bigint): void;
  consumeSemiConstrainedWholeNumber(bits: BitBuffer, min: number): number;
}

// The alternatives immediate, near-future and near-past of YEAR-ENCODING
const YEARS: [number, number][] = [[2005, 2020], [2021, 2276], [1749, 2004]];
// The upper bounds of the roots of the components of DURATION-INTERVAL-ENCODING
const PART_ROOTS = [31, 15, 63, 31, 31, 63, 63];

/**
 * TIME and the useful time types in PER (X.691 32), UNALIGNED or ALIGNED: the types of Table 2,
 * written field by field, which is how PER would write those types, and MIXED-ENCODING (32.11).
 * The rows are those of Table 2, 1 to 53.
 */
export class TimePer {
  private readonly per: PerNumbers;

  constructor(per: PerNumbers) {
    this.per = per;
  }

  /** The value with the rows that a type has for every value, or with main 0 those of its own (32.11) */
  append(bits: BitBuffer, text: string, main: number, date: number, time: number, digits: number, type: string): void {
    const value = TimeValue.parse(text);
    const own = TimeValue.rows(value.settings(), false);
    if (main === 0) {
      require(own[0] > 0, () => `${type} has no row of X.691 Table 2 for ${text}`);
      this.int(bits, own[0] - 1, 0, 52);
      this.row(bits, value, own[0], -1, -1, 0, type);
      return;
    }
    require(own[0] === main && own[1] === date && own[2] === time, () => `${type} can't be ${text}, which has other settings`);
    this.row(bits, value, main, date, time, digits, type);
  }

  consume(bits: BitBuffer, main: number, date: number, time: number, digits: number, type: string): string {
    if (main !== 0) return this.consumeRow(bits, main, date, time, digits, type).toString();
    const row = this.consumeInt(bits, 0, 52) + 1;
    return this.consumeRow(bits, row, -1, -1, 0, type).toString();
  }

  // The type of a main row.  date and time are -1 in MIXED-ENCODING, where DATE-TYPE and TIME-TYPE
  // say them, as FRACTIONAL-TIME and TIME-TYPE say the digits of a fraction
  private row(bits: BitBuffer, value: TimeValue, main: number, date: number, time: number, digits: number, type: string): void {
    const mixed = date < 0;
    const start = value.start;
    if (main <= 14) {
      this.date(bits, TimeValue.dateOf(start, main, type), main);
    } else if (main <= 32) {
      const n = !mixed ? digits : start?.time?.fraction.length ?? 0;
      if (mixed && main >= 24) this.per.appendSemiConstrainedWholeNumber(bits, n, 1);
      this.time(bits, TimeValue.timeOf(start, main, n, type), main);
    } else if (main === 33) {
      this.point(bits, start!, 2, date, time, mixed, digits, type);
    } else if (main === 37) {
      this.duration(bits, value.duration!);
    } else if (main >= 44) {
      const recurrence = value.recurrence!;
      bits.append(recurrence !== "");
      if (recurrence !== "") this.per.appendUnconstrainedWholeNumber(bits, BigInt(recurrence));
      this.interval(bits, value, main - 10, date, time, mixed, digits, type);
    } else {
      this.interval(bits, value, main, date, time, mixed, digits, type);
    }
  }

  private interval(bits: BitBuffer, value: TimeValue, main: number, date: number, time: number, mixed: boolean, digits: number,
    type: string): void {
    if (main <= 36) {
      this.point(bits, value.start!, main - 34, date, time, mixed, digits, type);
      this.point(bits, value.end!, main - 34, date, time, mixed, digits, type);
    } else if (main === 37) {
      this.duration(bits, value.duration!);
    } else if (main <= 40) {
      this.point(bits, value.start!, main - 38, date, time, mixed, digits, type);
      this.duration(bits, value.duration!);
    } else {
      this.duration(bits, value.duration!);
      this.point(bits, value.end!, main - 41, date, time, mixed, digits, type);
    }
  }

  // A date (0), time (1) or date and time (2): in MIXED-ENCODING as DATE-TYPE and TIME-TYPE (32.11.7, 32.11.8)
  private point(bits: BitBuffer, point: TimePoint, kind: number, date: number, time: number, mixed: boolean, digits: number,
    type: string): void {
    if (kind !== 1) {
      const row = mixed ? TimeValue.dateRow(TimeValue.point(point).settings()) : date;
      if (mixed) this.int(bits, row - 1, 0, 13);
      this.date(bits, TimeValue.dateOf(point, row, type), row);
    }
    if (kind !== 0) {
      const row = mixed ? TimeValue.timeRow(TimeValue.point(point).settings()) : time;
      const n = mixed ? point.time?.fraction.length ?? 0 : digits;
      if (mixed) {
        bits.append(row >= 24);
        if (row >= 24) this.per.appendSemiConstrainedWholeNumber(bits, n, 1);
        this.int(bits, row - 15, 0, 17);
      }
      this.time(bits, TimeValue.timeOf(point, row, n, type), row);
    }
  }

  private consumeRow(bits: BitBuffer, main: number, date: number, time: number, digits: number, type: string): TimeValue {
    const mixed = date < 0;
    if (main <= 14) return TimeValue.point({ date: this.consumeDate(bits, main), time: null });
    if (main <= 32) {
      const n = main < 24 ? 0 : mixed ? this.per.consumeSemiConstrainedWholeNumber(bits, 1) : digits;
      return TimeValue.point({ date: null, time: this.consumeTime(bits, main, n, type) });
    }
    if (main === 33) return TimeValue.point(this.consumePoint(bits, 2, date, time, digits, type));
    if (main === 37) return new TimeValue("Interval", null, null, this.consumeDuration(bits, type), "D", null);
    if (main >= 44) {
      const recurrence = bits.consumeBit() ? String(this.per.consumeBigUnconstrained(bits)) : "";
      const interval = this.consumeInterval(bits, main - 10, date, time, digits, type);
      return new TimeValue("Rec-Interval", interval.start, interval.end, interval.duration, interval.intervalType, recurrence);
    }
    return this.consumeInterval(bits, main, date, time, digits, type);
  }

  private consumeInterval(bits: BitBuffer, main: number, date: number, time: number, digits: number, type: string): TimeValue {
    if (main <= 36) {
      const start = this.consumePoint(bits, main - 34, date, time, digits, type);
      return new TimeValue("Interval", start, this.consumePoint(bits, main - 34, date, time, digits, type), null, "SE", null);
    }
    if (main === 37) return new TimeValue("Interval", null, null, this.consumeDuration(bits, type), "D", null);
    if (main <= 40) {
      const start = this.consumePoint(bits, main - 38, date, time, digits, type);
      return new TimeValue("Interval", start, null, this.consumeDuration(bits, type), "SD", null);
    }
    const duration = this.consumeDuration(bits, type);
    return new TimeValue("Interval", null, this.consumePoint(bits, main - 41, date, time, digits, type), duration, "DE", null);
  }

  private consumePoint(bits: BitBuffer, kind: number, date: number, time: number, digits: number, type: string): TimePoint {
    const mixed = date < 0;
    const d = kind === 1 ? null : this.consumeDate(bits, mixed ? this.consumeInt(bits, 0, 13) + 1 : date);
    let t: TimeOfDay | null = null;
    if (kind !== 0) {
      if (mixed) {
        const fraction = bits.consumeBit();
        const n = fraction ? this.per.consumeSemiConstrainedWholeNumber(bits, 1) : 0;
        const row = this.consumeInt(bits, 0, 17) + 15;
        require((row >= 24) === fraction, () => `${type} has a TIME-TYPE whose number-of-digits doesn't fit its row`);
        t = this.consumeTime(bits, row, n, type);
      } else {
        t = this.consumeTime(bits, time, digits, type);
      }
    }
    return { date: d, time: t };
  }

  // The date types of 32.2: CENTURY, YEAR and the ANY- forms, with the month, day or week
  private date(bits: BitBuffer, date: TimeDate, row: number): void {
    const basic = row % 2 === 1;
    if (date.form === "C") {
      if (basic) this.int(bits, date.year, 0, 99);
      else this.per.appendUnconstrainedWholeNumber(bits, date.year);
      return;
    }
    if (basic) this.year(bits, date.year);
    else this.per.appendUnconstrainedWholeNumber(bits, date.year);
    switch (date.form) {
      case "YM":
        this.int(bits, date.month, 1, 12);
        break;
      case "YMD":
        this.int(bits, date.month, 1, 12);
        this.int(bits, date.day, 1, 31);
        break;
      case "YD":
        this.int(bits, date.day, 1, 366);
        break;
      case "YW":
        this.int(bits, date.week, 1, 53);
        break;
      case "YWD":
        this.int(bits, date.week, 1, 53);
        this.int(bits, date.day, 1, 7);
        break;
    }
  }

  private consumeDate(bits: BitBuffer, row: number): TimeDate {
    const form = TimeValue.dateForm(row);
    const basic = row % 2 === 1;
    const none = { month: 0, week: 0, day: 0 };
    if (form === "C") {
      return { form, year: basic ? this.consumeInt(bits, 0, 99) : this.per.consumeUnconstrainedWholeNumber(bits), ...none };
    }
    const year = basic ? this.consumeYear(bits) : this.per.consumeUnconstrainedWholeNumber(bits);
    switch (form) {
      case "YM":
        return { form, year, ...none, month: this.consumeInt(bits, 1, 12) };
      case "YMD": {
        const month = this.consumeInt(bits, 1, 12);
        return { form, year, ...none, month, day: this.consumeInt(bits, 1, 31) };
      }
      case "YD":
        return { form, year, ...none, day: this.consumeInt(bits, 1, 366) };
      case "YW":
        return { form, year, ...none, week: this.consumeInt(bits, 1, 53) };
      case "YWD": {
        const week = this.consumeInt(bits, 1, 53);
        return { form, year, ...none, week, day: this.consumeInt(bits, 1, 7) };
      }
      default:
        return { form, year, ...none };
    }
  }

  // YEAR-ENCODING (32.2.3)
  private year(bits: BitBuffer, year: number): void {
    let choice = YEARS.findIndex(([lo, hi]) => year >= lo && year <= hi);
    if (choice < 0) choice = 3;
    this.int(bits, choice, 0, 3);
    if (choice === 3) this.per.appendUnconstrainedWholeNumber(bits, year);
    else this.int(bits, year, YEARS[choice]![0], YEARS[choice]![1]);
  }

  private consumeYear(bits: BitBuffer): number {
    const choice = this.consumeInt(bits, 0, 3);
    return choice === 3 ? this.per.consumeUnconstrainedWholeNumber(bits) : this.consumeInt(bits, YEARS[choice]![0], YEARS[choice]![1]);
  }

  // The time types of 32.3: hours, minutes, seconds, the fraction, then TIME-DIFFERENCE
  private time(bits: BitBuffer, time: TimeOfDay, row: number): void {
    this.int(bits, time.hours, 0, 24);
    if (time.minutes >= 0) this.int(bits, time.minutes, 0, 59);
    if (time.seconds >= 0) this.int(bits, time.seconds, 0, 60);
    if (row >= 24) this.fraction(bits, BigInt(time.fraction));
    if (time.zone === "LD") {
      const minutes = Math.abs(time.difference);
      bits.append(minutes % 60 !== 0);
      bits.append(time.difference < 0);
      this.int(bits, Math.floor(minutes / 60), 0, 15);
      if (minutes % 60 !== 0) this.int(bits, minutes % 60, 1, 59);
    }
  }

  private consumeTime(bits: BitBuffer, row: number, digits: number, type: string): TimeOfDay {
    const wanted = TimeValue.timeAccuracy(row);
    const hours = this.consumeInt(bits, 0, 24);
    const minutes = wanted !== "H" ? this.consumeInt(bits, 0, 59) : -1;
    const seconds = wanted === "HMS" ? this.consumeInt(bits, 0, 60) : -1;
    const fraction = row >= 24 ? fractionDigits(this.consumeFraction(bits), digits, type) : "";
    const zone = TimeValue.timeZone(row);
    let difference = 0;
    if (zone === "LD") {
      const withMinutes = bits.consumeBit();
      const negative = bits.consumeBit();
      difference = this.consumeInt(bits, 0, 15) * 60 + (withMinutes ? this.consumeInt(bits, 1, 59) : 0);
      require(difference <= 900, () => `${type} has a time difference of more than 15 hours`);
      if (negative) difference = -difference;
    }
    return { hours, minutes, seconds, fraction, zone, difference };
  }

  // DURATION-INTERVAL-ENCODING (32.6): a component that is zero is sent only if it is the least significant
  private duration(bits: BitBuffer, duration: TimeDuration): void {
    const least = last(duration);
    const sent = duration.parts.map((part, k) => part > 0 || (k === least && part === 0));
    sent.forEach((it) => bits.append(it));
    bits.append(duration.fraction !== "");
    for (let k = 0; k < 7; k++) {
      if (sent[k]) this.per.appendInteger(bits, duration.parts[k]!, new Bounds(0, PART_ROOTS[k]!, true), "time");
    }
    if (duration.fraction !== "") {
      this.per.appendInteger(bits, duration.fraction.length, new Bounds(1, 3, true), "time");
      this.fraction(bits, BigInt(duration.fraction));
    }
  }

  private consumeDuration(bits: BitBuffer, type: string): TimeDuration {
    const present: boolean[] = [];
    for (let k = 0; k < 8; k++) present.push(bits.consumeBit());
    const parts = PART_ROOTS.map((root, k) => (present[k] ? this.per.consumeInteger(bits, new Bounds(0, root, true)) : -1));
    let fraction = "";
    if (present[7]) {
      const digits = this.per.consumeInteger(bits, new Bounds(1, 3, true));
      require(digits >= 1 && digits <= 1000, () => `${type} has a fraction of ${digits} digits`);
      fraction = fractionDigits(this.consumeFraction(bits), digits, type);
    }
    require(parts.some((p) => p >= 0) && (parts[2]! < 0 || parts.every((p, k) => k === 2 || p < 0)), () => `${type} isn't a duration`);
    return { parts, fraction };
  }

  // INTEGER (0..999, ..., 1000..MAX)
  private fraction(bits: BitBuffer, value: bigint): void {
    const small = value >= 0n && value <= 999n;
    bits.append(!small);
    if (small) this.int(bits, Number(value), 0, 999);
    else this.per.appendUnconstrainedWholeNumber(bits, value);
  }

  private consumeFraction(bits: BitBuffer): bigint {
    return bits.consumeBit() ? this.per.consumeBigUnconstrained(bits) : BigInt(this.consumeInt(bits, 0, 999));
  }

  private int(bits: BitBuffer, number: number, min: number, max: number): void {
    this.per.appendInteger(bits, number, new Bounds(min, max), "time");
  }

  private consumeInt(bits: BitBuffer, min: number, max: number): number {
    return this.per.consumeInteger(bits, new Bounds(min, max));
  }
}

/** The digits of a fraction of the given number of digits, or throws RangeError */
export function fractionDigits(value: bigint, digits: number, type: string): string {
  const text = String(value).padStart(digits, "0");
  require(text.length === digits, () => `${type} has a fraction of more than ${digits} digits`);
  return text;
}
