// The size limit of one line of the mode `stream`.
import { createHash } from "node:crypto";

/** The most bytes of one line, with its line feed. */
export const LINE_BYTES = 262_144;

// A text of at most so many bytes in its JSON quotes is never cut: an ID, a named value.
const WHOLE_BYTES = 200;

// The bytes of the two fields that a cut adds: ,"cut":true,"full_bytes":<at most 16 digits>
const CUT_BYTES = 42;

const bytesOf = (text) => Buffer.byteLength(text, "utf8");
// The bytes of a text inside its JSON quotes.
const jsonBytes = (text) => bytesOf(JSON.stringify(text)) - 2;

/**
 * An ID as the lines name it: never cut, so the same one in each line. A long ID gets a short form, the
 * hash of its JSON text: UTF-8 has no form for a lone surrogate, so two IDs could give one hash.
 */
export function lineId(id) {
  const json = JSON.stringify(id);
  return bytesOf(json) - 2 <= WHOLE_BYTES ? id : `sha256:${createHash("sha256").update(json).digest("hex")}`;
}

// The same value, with `change` applied to each text in it.
function mapTexts(value, change) {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((entry) => mapTexts(entry, change));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, mapTexts(entry, change)]));
}

// The longest start of a text that takes at most `limit` bytes in JSON.
function cutText(text, limit) {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += jsonBytes(character);
    if (bytes > limit) break;
    end += character.length;
  }
  return text.slice(0, end);
}

// The largest limit for each single text with which all of them take at most `room` bytes.
function commonLimit(sizes, room) {
  let low = 0;
  let high = LINE_BYTES;
  while (low < high) {
    const limit = Math.ceil((low + high) / 2);
    if (sizes.reduce((sum, size) => sum + Math.min(size, limit), 0) <= room) low = limit;
    else high = limit - 1;
  }
  return low;
}

/**
 * The JSON text of one line, without its line feed, inside LINE_BYTES. A line that is too long keeps
 * the start of its longest texts: it gets `cut: true`, and `full_bytes`, the bytes of these texts in
 * full. `type` and each text inside WHOLE_BYTES are never cut.
 */
export function fitLine({ type, ...fields }) {
  const json = JSON.stringify({ type, ...fields });
  const most = LINE_BYTES - 1;
  if (bytesOf(json) <= most) return json;

  const sizes = [];
  mapTexts(fields, (text) => sizes.push(jsonBytes(text)));
  const room = most - CUT_BYTES - (bytesOf(json) - sizes.reduce((sum, size) => sum + size, 0));
  const limit = commonLimit(sizes, room);
  // Too long even with each text at WHOLE_BYTES: a list with too many entries.
  if (limit < WHOLE_BYTES) {
    const short = Object.entries(fields).map(([key, entry]) => [key, Array.isArray(entry) ? [] : entry]);
    return fitLine({ type, ...Object.fromEntries(short), cut: true, full_bytes: bytesOf(json) });
  }
  let full = 0;
  const cut = mapTexts(fields, (text) => {
    if (jsonBytes(text) <= limit) return text;
    full += bytesOf(text);
    return cutText(text, limit);
  });
  return JSON.stringify({ type, ...cut, cut: true, full_bytes: full });
}
