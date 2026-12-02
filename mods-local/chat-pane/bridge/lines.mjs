// Lines of a byte stream. Only the line feed ends a line: the Node module readline also splits at
// U+2028 and U+2029 (Node 24), and JSON text can hold these characters raw.

const LINE_FEED = 0x0a;

/**
 * Yields each line as UTF-8 text, without its line feed. Bytes after the last line feed are no line.
 * A line above `maxBytes` gives null: its bytes are dropped as they come.
 */
export async function* splitLines(stream, maxBytes = Infinity) {
  let parts = [];
  let size = 0;
  const add = (bytes) => {
    size += bytes.length;
    if (size <= maxBytes) parts.push(bytes);
    else parts = [];
  };
  for await (const chunk of stream) {
    let from = 0;
    for (let at = chunk.indexOf(LINE_FEED); at !== -1; at = chunk.indexOf(LINE_FEED, from)) {
      add(chunk.subarray(from, at));
      yield size <= maxBytes ? Buffer.concat(parts).toString("utf8") : null;
      parts = [];
      size = 0;
      from = at + 1;
    }
    add(chunk.subarray(from));
  }
}

/** The JSON object of a text, or null. */
export function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
