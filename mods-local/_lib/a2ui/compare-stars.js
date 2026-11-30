// compare-stars.js: the star rating helpers that a2ui-core.js imports, for the a2ui mod.
// Source: tenant-pi, packages/walkr/src/compare-stars.js (the last change of the file:
// 2026-11-10; sha256 36b7e9c1c4b30832bdf02ad298bdc3026d1dcec50d0286a285c63e31c3f63d01).
// The code is the owner's own (tenant-pi, MIT). Below this header: source lines 1-21, unchanged.
//
// MIT License
//
// Copyright (c) 2026 The tenant-pi authors
// Copyright (c) 2026 Peter Yang (the LICENSE of packages/walkr)
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

// The session rating. The record saves a whole number from 1 to 10. The page shows it as five stars:
// one point is one half star, so 7 shows as 3.5 stars. Shared by the store and the page.
export const RATING_MIN = 1;
export const RATING_MAX = 10;

export const isRating = (value) => Number.isInteger(value) && value >= RATING_MIN && value <= RATING_MAX;

/** "3.5 of 5 stars" for 7. "Not rated" for no rating. */
export function starsLabel(value) {
  return isRating(value) ? `${value / 2} of 5 stars` : "Not rated";
}

/** A short text form for lists: "★★★½" for 7, "" for no rating. */
export function starsText(value) {
  return isRating(value) ? "★".repeat(Math.floor(value / 2)) + (value % 2 ? "½" : "") : "";
}

/** The next rating for an arrow key: -1 or +1 half star, inside the limits. No rating starts at the lowest. */
export function stepRating(value, by) {
  return isRating(value) ? Math.min(RATING_MAX, Math.max(RATING_MIN, value + by)) : RATING_MIN;
}
