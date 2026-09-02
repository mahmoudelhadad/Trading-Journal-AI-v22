import {
  DAY_MS,
  MINUTE_MS,
  isHistoricalRoot,
  type HistoricalBar,
  type HistoricalSeriesIdentity,
} from '@apptypes/marketData.js';

const DAY_DOMAIN = 'TJAI:ReplayConditionalDayAuthority';
const RANGE_DOMAIN = 'TJAI:ReplayConditionalRangeAuthority';
const FORMAT_VERSION = 1;
const TIMEFRAME_1M = 0x01;
const MAX_U32 = 0xffff_ffff;
const MAX_DAY_BARS = 1440;
const UTC_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOWERCASE_SHA256_PATTERN = /^[0-9a-f]{64}$/;

export type DayAuthorityInput = {
  series: HistoricalSeriesIdentity;
  day: string;
} & (
  | { state: 'ABSENT'; bars?: never }
  | { state: 'PRESENT'; bars: readonly HistoricalBar[] }
);

export interface RangeAuthorityDay {
  day: string;
  digest: string | Uint8Array;
}

export interface RangeAuthorityInput {
  series: HistoricalSeriesIdentity;
  fromExclusiveUtcMs: number;
  throughInclusiveUtcMs: number;
  days: readonly RangeAuthorityDay[];
}

class ByteWriter {
  private readonly bytes: number[] = [];

  u8(value: number): void {
    this.bytes.push(value);
  }

  u32be(value: number): void {
    const buffer = new ArrayBuffer(4);
    new DataView(buffer).setUint32(0, value, false);
    this.raw(new Uint8Array(buffer));
  }

  u64be(value: number): void {
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setBigUint64(0, BigInt(normalizeZero(value)), false);
    this.raw(new Uint8Array(buffer));
  }

  f64be(value: number): void {
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setFloat64(0, normalizeZero(value), false);
    this.raw(new Uint8Array(buffer));
  }

  text(value: string, label: string): void {
    validateCanonicalString(value, label);
    const encoded = new TextEncoder().encode(value);
    if (encoded.byteLength > MAX_U32) throw new RangeError(`${label} is too long to encode.`);
    this.u32be(encoded.byteLength);
    this.raw(encoded);
  }

  raw(value: Uint8Array): void {
    for (const byte of value) this.bytes.push(byte);
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function validateCanonicalString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string.`);
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) throw new TypeError(`${label} contains an unpaired surrogate.`);
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new TypeError(`${label} contains an unpaired surrogate.`);
    }
  }
  if (value.normalize('NFC') !== value) throw new TypeError(`${label} must already be Unicode NFC.`);
}

function validateU32(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(`${label} must be an unsigned 32-bit integer.`);
  }
}

function validateU64Number(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a nonnegative safe integer.`);
  }
}

function utcDayStart(day: unknown): number {
  validateCanonicalString(day, 'UTC day');
  const match = day.match(UTC_DAY_PATTERN);
  if (match === null) throw new TypeError('UTC day must use exact YYYY-MM-DD syntax.');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const utcMs = Date.parse(`${day}T00:00:00.000Z`);
  const roundTrip = new Date(utcMs);
  if (!Number.isFinite(utcMs)
    || roundTrip.getUTCFullYear() !== year
    || roundTrip.getUTCMonth() + 1 !== month
    || roundTrip.getUTCDate() !== date) {
    throw new RangeError('UTC day must be an actual UTC calendar date.');
  }
  return utcMs;
}

function utcDayFromTimestamp(utcMs: number): string {
  const date = new Date(utcMs);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(date.getTime()) || year < 0 || year > 9999) {
    throw new RangeError('Range falls outside the four-digit UTC day domain.');
  }
  return `${String(year).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function writeSeries(writer: ByteWriter, series: HistoricalSeriesIdentity): void {
  if (series === null || typeof series !== 'object') throw new TypeError('Series must be an object.');
  validateCanonicalString(series.root, 'Series root');
  if (!isHistoricalRoot(series.root)) throw new RangeError(`Unsupported historical root "${series.root}".`);
  validateU32(series.expiryYear, 'Expiry year');
  if (!Number.isInteger(series.expiryMonth) || series.expiryMonth < 1 || series.expiryMonth > 12) {
    throw new RangeError('Expiry month must be an integer from 1 through 12.');
  }
  if (series.timeframe !== '1m') throw new RangeError('Only canonical 1-minute authority is supported.');
  writer.text(series.root, 'Series root');
  writer.u32be(series.expiryYear);
  writer.u8(series.expiryMonth);
  writer.u8(TIMEFRAME_1M);
}

function validateBar(bar: HistoricalBar, index: number, dayStart: number, previousTimestamp: number | null): void {
  if (bar === null || typeof bar !== 'object') throw new TypeError(`Bar ${index} must be an object.`);
  validateU64Number(bar.t, `Bar ${index} timestamp`);
  if (bar.t + MINUTE_MS > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`Bar ${index} close timestamp must remain a safe integer.`);
  }
  if (bar.t % MINUTE_MS !== 0) throw new RangeError(`Bar ${index} timestamp must be minute-aligned.`);
  if (bar.t < dayStart || bar.t >= dayStart + DAY_MS) {
    throw new RangeError(`Bar ${index} timestamp must belong to the encoded UTC day.`);
  }
  if (previousTimestamp !== null && bar.t <= previousTimestamp) {
    throw new RangeError('PRESENT bar timestamps must be strictly increasing and unique.');
  }

  for (const field of ['o', 'h', 'l', 'c'] as const) {
    const value = bar[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`Bar ${index} ${field} must be a finite, strictly positive number.`);
    }
  }
  if (bar.h < Math.max(bar.o, bar.c)) throw new RangeError(`Bar ${index} high is below open or close.`);
  if (bar.l > Math.min(bar.o, bar.c)) throw new RangeError(`Bar ${index} low is above open or close.`);
  validateU64Number(bar.v, `Bar ${index} volume`);
}

function writeDayHeader(writer: ByteWriter, series: HistoricalSeriesIdentity, day: string): number {
  const dayStart = utcDayStart(day);
  writer.text(DAY_DOMAIN, 'Day authority domain');
  writer.u8(FORMAT_VERSION);
  writeSeries(writer, series);
  writer.text(day, 'UTC day');
  return dayStart;
}

function digestBytes(value: string | Uint8Array, label: string): Uint8Array {
  if (typeof value === 'string') {
    validateCanonicalString(value, label);
    if (!LOWERCASE_SHA256_PATTERN.test(value)) {
      throw new TypeError(`${label} must be exactly 64 lowercase hexadecimal characters.`);
    }
    return Uint8Array.from(value.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  }
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) {
    throw new TypeError(`${label} must contain exactly 32 raw bytes.`);
  }
  return new Uint8Array(value);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) throw new Error('SHA-256 is unavailable.');
  const digest = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Provider-neutral canonical encoding of a supported historical series. */
export function encodeSeriesAuthority(series: HistoricalSeriesIdentity): Uint8Array {
  const writer = new ByteWriter();
  writeSeries(writer, series);
  return writer.finish();
}

/** Canonical semantic day bytes. Revision, source, and import provenance are intentionally not represented. */
export function encodeDayAuthority(input: DayAuthorityInput): Uint8Array {
  if (input === null || typeof input !== 'object') throw new TypeError('Day authority input must be an object.');
  const writer = new ByteWriter();
  const dayStart = writeDayHeader(writer, input.series, input.day);
  if (input.state === 'ABSENT') {
    if ('bars' in input) throw new TypeError('ABSENT authority must not supply bars.');
    writer.u8(0x00);
    writer.u32be(0);
    return writer.finish();
  }
  if (input.state !== 'PRESENT') throw new TypeError('Day authority state must be ABSENT or PRESENT.');
  if (!Array.isArray(input.bars) || input.bars.length < 1 || input.bars.length > MAX_DAY_BARS) {
    throw new RangeError('PRESENT authority must contain between 1 and 1440 bars.');
  }
  writer.u8(0x01);
  writer.u32be(input.bars.length);
  let previousTimestamp: number | null = null;
  input.bars.forEach((bar, index) => {
    validateBar(bar, index, dayStart, previousTimestamp);
    writer.u64be(bar.t);
    writer.f64be(bar.o);
    writer.f64be(bar.h);
    writer.f64be(bar.l);
    writer.f64be(bar.c);
    writer.u64be(bar.v);
    previousTimestamp = bar.t;
  });
  return writer.finish();
}

/** SHA-256 ID of the exact canonical Day Authority bytes, as lowercase hex. */
export function computeDayAuthorityId(input: DayAuthorityInput): Promise<string> {
  return sha256Hex(encodeDayAuthority(input));
}

/**
 * UTC start-days capable of containing a minute-aligned bar start whose close is in
 * `(fromExclusiveUtcMs, throughInclusiveUtcMs]`.
 */
export function deriveCoveredUtcDays(fromExclusiveUtcMs: number, throughInclusiveUtcMs: number): string[] {
  validateU64Number(fromExclusiveUtcMs, 'Range start');
  validateU64Number(throughInclusiveUtcMs, 'Range end');
  if (throughInclusiveUtcMs <= fromExclusiveUtcMs) {
    throw new RangeError('Range end must be greater than range start.');
  }
  const firstCapableStart = Math.floor(fromExclusiveUtcMs / MINUTE_MS) * MINUTE_MS;
  const lastCapableStart = Math.floor((throughInclusiveUtcMs - MINUTE_MS) / MINUTE_MS) * MINUTE_MS;
  if (lastCapableStart < firstCapableStart || lastCapableStart < 0) return [];

  const firstDayStart = Math.floor(firstCapableStart / DAY_MS) * DAY_MS;
  const lastDayStart = Math.floor(lastCapableStart / DAY_MS) * DAY_MS;
  const result: string[] = [];
  for (let dayStart = firstDayStart; dayStart <= lastDayStart; dayStart += DAY_MS) {
    result.push(utcDayFromTimestamp(dayStart));
  }
  return result;
}

/** Canonical range bytes embedding each covered day's raw semantic SHA-256 digest. */
export function encodeRangeAuthority(input: RangeAuthorityInput): Uint8Array {
  if (input === null || typeof input !== 'object') throw new TypeError('Range authority input must be an object.');
  const coveredDays = deriveCoveredUtcDays(input.fromExclusiveUtcMs, input.throughInclusiveUtcMs);
  if (!Array.isArray(input.days)) throw new TypeError('Range authority days must be an array.');
  if (input.days.length !== coveredDays.length) {
    throw new RangeError('Range authority entries must exactly match the derived covered-day set.');
  }

  const writer = new ByteWriter();
  writer.text(RANGE_DOMAIN, 'Range authority domain');
  writer.u8(FORMAT_VERSION);
  writeSeries(writer, input.series);
  writer.u64be(input.fromExclusiveUtcMs);
  writer.u64be(input.throughInclusiveUtcMs);
  writer.u32be(coveredDays.length);
  for (let index = 0; index < coveredDays.length; index++) {
    const entry = input.days[index];
    if (entry === null || typeof entry !== 'object') throw new TypeError(`Range day ${index} must be an object.`);
    utcDayStart(entry.day);
    if (entry.day !== coveredDays[index]) {
      throw new RangeError('Range authority days must be strictly ascending, unique, and exactly cover the range.');
    }
    writer.text(entry.day, `Range day ${index}`);
    writer.raw(digestBytes(entry.digest, `Range day ${index} digest`));
  }
  return writer.finish();
}

/** SHA-256 ID of the exact canonical Range Authority bytes, as lowercase hex. */
export function computeRangeAuthorityId(input: RangeAuthorityInput): Promise<string> {
  return sha256Hex(encodeRangeAuthority(input));
}
