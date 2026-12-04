// A saved session as one Markdown document, made from the detail that the
// reader (walkr_read.py) already bounded, in the order of the earlier
// app's document.rs: header, brief, questions, options, pick, outcome, ratings.
// Pure: no import of "herdr" or "gpui-kit".
//
// Every field is untrusted text. `plain` escapes it, so markup in a title or
// a brief shows as text. A Markdown option keeps its Markdown, but `markdown`
// breaks every `<` (raw HTML, autolinks) and every `![` (images), so no HTML
// renders and nothing loads. The view makes links inert. An HTML option is
// never shown: only its size.

const STATUS = { open: "Waiting for a pick", submitted: "Picked" };
// Directly after `<` or between `!` and `[`: it ends an HTML tag, an autolink
// or an image before it starts, and it draws nothing.
const BREAK = "\u200B";

/** Text that reads as itself in Markdown: no markup, line breaks kept. */
export function plain(text) {
  return String(text)
    .split(/\r\n|\r|\n/)
    .map((line) => line
      // Any ASCII punctuation may carry a backslash in CommonMark.
      .replace(/[!-/:-@[-`{-~]/g, (c) => `\\${c}`)
      // Leading blanks would make a code block; these are no blanks to Markdown.
      .replace(/^[ \t]+/, (lead) => lead.replace(/ /g, "&#160;").replace(/\t/g, "&#160;&#160;&#160;&#160;")))
    .reduce((out, line, index, lines) => {
      if (index === 0) return line;
      // A line after a text line is a hard break; an empty line ends the paragraph.
      return lines[index - 1] && line ? `${out}  \n${line}` : `${out}\n${line}`;
    }, "");
}

/**
 * A Markdown option as Markdown without HTML and images. A fence still open
 * at its end is closed, so the rest of the document is not taken into it.
 */
export function markdown(text) {
  const lines = String(text).replace(/</g, `<${BREAK}`).replace(/!\[/g, `!${BREAK}[`).split(/\r\n|\r|\n/);
  let fence = null;
  for (const line of lines) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) fence = open[1];
  }
  if (fence) lines.push(fence);
  return lines.join("\n");
}

/** Local "YYYY-MM-DD HH:MM" of a time in milliseconds. */
export function localTime(ms) {
  if (ms === null || ms === undefined) return "";
  const d = new Date(ms);
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** How long ago `ms` was, short: "now", "5m", "3h", "2d", else the date. */
export function age(ms, now) {
  if (ms === null || ms === undefined) return "";
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 30 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
  return localTime(ms).slice(0, 10);
}

/** Text in `mark` (`**` or `*`), or nothing when it is blank. */
function marked(mark, text) {
  const trimmed = String(text).trim();
  return trimmed ? `${mark}${plain(trimmed)}${mark}` : "";
}

const RATING_MIN = 1;
const RATING_MAX = 4;
// Older entries have no scale field. Their values count half stars from 1 to 10 (tenant-pi compare-stars.js).
const LEGACY_STARS = [null, 1, 1, 2, 2, 3, 3, 3, 3, 3, 4];

/** Whole stars (1 to 4) for a rating entry, or null for an out-of-range value or unknown scale. */
export function ratingStars(value, scale) {
  if (scale === RATING_MAX) {
    return Number.isInteger(value) && value >= RATING_MIN && value <= RATING_MAX ? value : null;
  }
  if ((scale === undefined || scale === null) && Number.isInteger(value)) {
    return value >= 1 && value < LEGACY_STARS.length ? LEGACY_STARS[value] : null;
  }
  return null;
}

/** Rating text for one entry: "★★★☆ 3 of 4 stars", or "Not rated" when out of range or unknown scale. */
export function formatRating(value, scale) {
  const count = ratingStars(value, scale);
  if (count === null) return "Not rated";
  return `${"★".repeat(count)}${"☆".repeat(RATING_MAX - count)} ${count} of ${RATING_MAX} stars`;
}

/** The Markdown of a detail of the reader's `detail` command. */
export function sessionDocument(detail) {
  const out = [];
  const title = detail.title.trim() ? detail.title : "Untitled session";
  out.push(`# ${plain(title)}`);
  const meta = [localTime(detail.created), STATUS[detail.status], detail.workflow].filter(Boolean);
  if (meta.length) out.push(plain(meta.join(" · ")));

  out.push("## Brief", detail.brief ? plain(detail.brief) : "");

  if (detail.clarifications.length || detail.clarificationsOmitted) {
    out.push("## Questions and answers");
    for (const item of detail.clarifications) out.push(marked("**", item.question), plain(item.answer));
    if (detail.clarificationsOmitted) out.push(`*Questions and answers not shown: ${detail.clarificationsOmitted}.*`);
  }

  const picked = detail.result?.pick ?? null;
  out.push("## Options");
  for (const option of detail.options) {
    out.push(`### ${plain(option.label || option.id)}${picked !== null && picked === option.id ? " (Picked)" : ""}`);
    if (option.summary) out.push(marked("*", option.summary));
    if (option.body.format === "markdown") out.push(markdown(option.body.text));
    else if (option.body.format === "text") out.push(plain(option.body.text));
    else out.push(`*HTML option, ${Math.ceil(option.body.bytes / 1024)} KB. It is drawn only in the live Walkr page.*`);
    if (option.body.cut) out.push("*The rest of this option is not shown.*");
    const comment = detail.result?.comments.find((item) => item.option === option.id);
    if (comment) out.push("**Comment**", plain(comment.comment));
  }
  if (detail.optionsOmitted) out.push(`*Options not shown: ${detail.optionsOmitted}.*`);

  out.push("## Pick");
  if (!detail.result) {
    out.push("*Waiting for a pick.*");
  } else {
    if (picked === null) {
      out.push("*None of the options was picked.*");
    } else {
      const option = detail.options.find((item) => item.id === picked);
      out.push(marked("**", option ? option.label || option.id : picked));
    }
    if (detail.result.commentsOmitted) out.push(`*Comments not shown: ${detail.result.commentsOmitted}.*`);
    if (detail.result.note) out.push("### Note", plain(detail.result.note));
  }

  if (detail.outcome !== null) out.push("## Outcome", plain(detail.outcome));

  if (detail.ratings.length) {
    out.push("## Ratings");
    // Newest first.
    for (const rating of [...detail.ratings].reverse()) {
      out.push(formatRating(rating?.value, rating?.scale));
      if (rating?.note) out.push(plain(rating.note));
    }
    const earlier = detail.ratingsTotal - detail.ratings.length;
    if (earlier > 0) out.push(`*Earlier ratings not shown: ${earlier}.*`);
  }
  // Blocks apart: a block of the record cannot run into the next one.
  return `${out.filter((block) => block !== "").join("\n\n")}\n`;
}
