// The retained controls of the panel: one native editor per editable TextField, and one native
// slider per editable Slider, for each surface lifetime, keyed "<token>/<component ID>". Pure: no
// import from "herdr" or "gpui-kit". The editor comes from `make({ long, placeholder, value }, entry)`:
// the view makes an InputState or a TextareaState and sends its focus, blur and change events here.
// The slider comes from `make({ slider: { min: 0, max: last, step: 1, value } }, entry)`, over the stop indices of its
// range (tree.js, sliderRange): the view makes a SliderState and sends its change events here (slide()). A test gives
// stand-ins.
// Runs in init, a task or a handler, never in render.
import { A2UI_DRAFT_KEY, boundPath } from "./a2ui-core.js";
import { nodes, sliderAt, sliderHolds, sliderValue, surfaceTree } from "./tree.js";
import { clipLine, writeInput } from "./surfaces.js";
import { covers, inputText, pathsOf, readAt } from "./paths.js";

// True when a retained control still fits the item that the tree draws now: the same kind and binding, and the same
// variant and draft key (a text field) or range (a slider).
const fits = (item, entry) => item.kind === entry.kind && item.binding === entry.binding
  && (item.kind === "slider"
    ? item.min === entry.min && item.max === entry.max && item.step === entry.step && item.rounds === entry.rounds && item.count === entry.count && item.last === entry.last
    : item.long === entry.long && item.draftKey === entry.draftKey);

function pickFocusTarget(added, claimed, map, carried) {
  const sameKey = ({ entry, surface }) => !claimed.has(entry.key)
    && map.get(entry.key) === entry
    && (surface.replacedToken === carried.token || surface.token === carried.token)
    && surface.id === carried.surfaceId
    && entry.draftKey === carried.draftKey;
  return added.find((item) => sameKey(item) && item.entry.componentId === carried.componentId)
    ?? added.find((item) => sameKey(item) && item.entry.long === carried.long)
    ?? added.find(sameKey)
    ?? null;
}

export class Controls {
  constructor(surfaces, make) {
    this.surfaces = surfaces;
    this.make = make;
    this.map = new Map();
    // An action of these surfaces is held while an editor shows other data than it would send (surfaces.js).
    surfaces.editors = this;
  }

  /** The editor of a key, or null. */
  state(key) { return this.map.get(key)?.state ?? null; }

  /** True while the editor of a key has the keyboard. */
  isFocused(key) { return Boolean(this.map.get(key)?.focused); }

  /**
   * One frame of the stream: the surfaces apply it whole, then the editors follow. A refused frame
   * changes nothing but its error line, so no editor follows it. Returns the result of apply().
   */
  frame(data) {
    const applied = this.surfaces.apply(data);
    if (applied.ok) this.sync();
    return applied;
  }

  // The fields and sliders that the surfaces draw now, by key. A surface whose tree fails keeps the error on its card.
  wanted(token) {
    const wanted = new Map();
    for (const surface of this.surfaces.list()) {
      if (token !== undefined && surface.token !== token) continue;
      try {
        for (const item of nodes(surfaceTree(surface))) if ((item.kind === "textField" || item.kind === "slider") && item.control !== null) wanted.set(item.control, { item, surface });
      } catch (failure) {
        surface.error = clipLine(`Surface ${surface.id} could not be drawn: ${failure?.message ?? failure}`);
      }
    }
    return wanted;
  }

  /**
   * Brings the editors in line with the surfaces (one surface lifetime when `token` is given). Rule:
   * an editor shows the data model and never writes it; only a change by the user writes (change()).
   * A new editable field gets an editor. A field that is gone or read-only, or whose variant or
   * binding changed, loses its editor; its successor starts from the data model. A changed
   * placeholder gets a new editor (the native state has no setter for it) that keeps the text, the
   * selection and the focus. An editor without focus shows the data model's whole text; without
   * `keepUnsent`, one with focus keeps the user's text and selection while an action that reads it
   * waits (differs()); with `keepUnsent`, a focused editor also follows changes to the data model
   * at its path and keeps its selection only when the text is unchanged.
   * A slider shows the data model's value (tree.js, `at`) and never writes it; a new binding or
   * range gets a new slider (the native state has no setter for its range).
   */
  sync(token) {
    const wanted = this.wanted(token);
    // Each stale editor leaves the map before any native call: a failure below cannot leave one that still writes.
    const stale = [];
    const carryFocus = [];
    for (const [key, entry] of this.map) {
      if (token !== undefined && entry.token !== token) continue;
      const item = wanted.get(key)?.item;
      if (!item || !fits(item, entry)) {
        if (this.surfaces.keepUnsent && entry.kind === "textField" && entry.focused && entry.draftKey !== null) {
          let value = null, range = null;
          try { value = entry.state.value(); } catch { /* ignore */ }
          try { range = typeof entry.state.selected_range === "function" ? entry.state.selected_range() : null; } catch { /* ignore */ }
          carryFocus.push({
            token: entry.token, surfaceId: entry.surfaceId, componentId: entry.componentId,
            draftKey: entry.draftKey, long: entry.long, value, range,
          });
        }
        this.map.delete(key);
        stale.push(entry);
      }
    }
    for (const entry of stale) this.native(entry, () => entry.state.release());
    const added = [];
    for (const [key, { item, surface }] of wanted) {
      if (item.kind === "slider") {
        this.native({ key, kind: "slider", surfaceId: surface.id, token: surface.token }, () => this.place(this.map.get(key) ?? this.addSlider(key, item, surface), item.at));
        continue;
      }
      this.native({ key, surfaceId: surface.id, token: surface.token }, () => {
        const target = { surface, component: surface.components.get(item.id) };
        // The model's whole text: the draw budget may have cut item.text.
        const text = inputText(surface, target.component);
        const old = this.map.get(key);
        const entry = !old ? this.add(key, item, surface, text) : item.placeholder !== old.placeholder ? this.renew(old, item, surface, text) : old;
        if (!old?.focused || this.surfaces.keepUnsent) this.show(entry, target);
        if (!old) added.push({ entry, surface, text });
      });
    }
    if (carryFocus.length > 0 && added.length > 0) {
      const claimed = new Set();
      for (const carried of carryFocus) {
        const match = pickFocusTarget(added, claimed, this.map, carried);
        if (!match) continue;
        claimed.add(match.entry.key);
        this.native(match.entry, () => {
          if (carried.range && carried.value === match.text && typeof match.entry.state.set_selected_range === "function") {
            match.entry.state.set_selected_range(carried.range);
          }
          if (typeof match.entry.state.focus === "function") match.entry.state.focus();
        });
      }
    }
    if (this.surfaces.keepUnsent) {
      for (const surface of this.surfaces.list()) {
        if (token === undefined || surface.token === token) surface.replacedToken = null;
      }
    }
  }

  // A call into the native editor of one field, or the native slider of one Slider. A failure stays an error of its card
  // (or of the connection, when the card is gone): the control of that key goes, so it writes nothing, and the others go on.
  native({ key, kind, surfaceId, token }, work) {
    try { work(); } catch (failure) {
      const entry = this.map.get(key);
      if (entry) {
        this.map.delete(key);
        try { entry.state?.release(); } catch { /* the editor is gone from the map: it writes nothing */ }
      }
      const line = clipLine(`Surface ${surfaceId}: ${kind === "slider" ? "a slider" : "a text field"} failed: ${failure?.message ?? failure}`);
      const surface = this.surfaces.current(surfaceId, token);
      if (surface) surface.error = line; else this.surfaces.error = line;
    }
  }

  add(key, item, surface, text) {
    const entry = {
      key, kind: "textField", token: surface.token, surfaceId: surface.id, componentId: item.id,
      long: item.long, draftKey: item.draftKey ?? null, binding: item.binding, placeholder: item.placeholder, focused: false, syncing: false, state: null,
    };
    entry.state = this.make({ long: item.long, placeholder: item.placeholder, value: text }, entry);
    this.map.set(key, entry);
    return entry;
  }

  renew(entry, item, surface, text) {
    const { focused } = entry;
    const current = focused ? entry.state.value() : text;
    const value = focused && !this.surfaces.keepUnsent ? current : text;
    const range = focused && value === current && typeof entry.state.selected_range === "function" ? entry.state.selected_range() : null;
    this.map.delete(entry.key);
    entry.state.release();
    const next = this.add(entry.key, item, surface, value);
    if (focused) {
      if (range && typeof next.state.set_selected_range === "function") next.state.set_selected_range(range);
      next.state.focus();
    }
    return next;
  }

  setText(entry, text) {
    entry.syncing = true;
    try { entry.state.set_value(text); } finally { entry.syncing = false; }
  }

  // The editor shows the data model's whole text, and writes nothing. A one-line field whose text has line breaks
  // has no editor (tree.js), so the native editor can hold the text as it is.
  show(entry, { surface, component }) {
    const text = inputText(surface, component);
    if (entry.state.value() !== text) this.setText(entry, text);
  }

  addSlider(key, item, surface) {
    const entry = {
      key, kind: "slider", token: surface.token, surfaceId: surface.id, componentId: item.id,
      binding: item.binding, min: item.min, max: item.max, step: item.step, rounds: item.rounds, count: item.count, last: item.last,
      syncing: false, state: null,
    };
    // The native slider runs over the stop indices, so its first and last positions are min and max (tree.js, sliderValue).
    entry.state = this.make({ slider: { min: 0, max: item.last, step: 1, value: item.at } }, entry);
    this.map.set(key, entry);
    return entry;
  }

  // The slider stands at `at`, the place of the data model's value in stop indices (tree.js, sliderAt), and writes
  // nothing. The native value is a 32-bit float, so it is compared as one.
  place(entry, at) {
    if (entry.state.value() === Math.fround(at)) return;
    entry.syncing = true;
    try { entry.state.set_value(at); } finally { entry.syncing = false; }
  }

  /**
   * A change of a slider by the user: the one write of a slider. The native position (a stop index,
   * as a 32-bit float) gives the model value (tree.js, sliderValue: the first position min, the last
   * max, each one between them one step), which is written unless the data model's value is at that
   * stop already (tree.js, sliderHolds). After a write the controls of the surface show the new data;
   * after no write (the same stop, or a refused write: a drag sends a change on each pixel) only this
   * slider goes back to the model's value, and no other control syncs. True when the view should
   * redraw: after a write, or when that restore failed and its card shows a new error line.
   */
  slide(entry, raw) {
    if (entry.syncing || typeof raw !== "number" || !Number.isFinite(raw)) return false;
    const surface = this.map.get(entry.key) === entry ? this.surfaces.current(entry.surfaceId, entry.token) : null;
    const component = surface?.components.get(entry.componentId);
    if (!component || component.component !== "Slider" || boundPath(component.value, "") !== entry.binding) return false;
    const changed = !sliderHolds(entry, raw, readAt(surface.data, entry.binding))
      && writeInput(surface, entry.componentId, sliderValue(entry, raw), this.surfaces.limits);
    if (changed) { this.sync(entry.token); return true; }
    this.native(entry, () => this.place(entry, sliderAt(readAt(surface.data, entry.binding), entry)));
    // A failed restore takes this control out (native()) and puts a line on its card: the view draws both. Two sliders
    // of one card can fail with the same line, so the map tells it, not the text.
    return this.map.get(entry.key) !== entry;
  }

  /**
   * The component ID of an editor of `surface` that shows the data at `path` (or above or below
   * it) and whose text is not the data model's now, or null. A focused editor keeps the user's
   * text when the agent writes; an editor that cannot be read is not known to agree. Both paths are
   * in the one spelling of paths.js (pathsOf; the frame check refuses any other), so covers() is exact.
   * A slider stands at the model's value after each sync: tree.js holds a value that it cannot show.
   */
  differs(surface, path) {
    for (const entry of this.map.values()) {
      if (entry.kind !== "textField") continue;
      const component = entry.token === surface.token ? surface.components.get(entry.componentId) : null;
      if (!component || !pathsOf(component.value).some((read) => covers(read, path) || covers(path, read))) continue;
      try {
        if (entry.state.value() === inputText(surface, component)) continue;
      } catch { /* not known to agree */ }
      return entry.componentId;
    }
    return null;
  }

  // The surface and component of an editor that is still current: its own key, its lifetime, and a text field with the
  // binding and the variant that the editor was made for. A stale editor writes nothing, also when a sync failed.
  target(entry) {
    if (entry.kind !== "textField") return null;
    const surface = this.map.get(entry.key) === entry ? this.surfaces.current(entry.surfaceId, entry.token) : null;
    const component = surface?.components.get(entry.componentId);
    const rawKey = component?.["@metadata"]?.extensions?.[A2UI_DRAFT_KEY];
    const draftKey = typeof rawKey === "string" && rawKey.length > 0 ? rawKey : null;
    if (!component || component.component !== "TextField" || boundPath(component.value, "") !== entry.binding || (component.variant === "longText") !== entry.long || draftKey !== entry.draftKey) return null;
    return { surface, component };
  }

  focus(entry) { if (this.map.get(entry.key) === entry) entry.focused = true; }

  /** On blur the editor shows the data model's text again. True when its text changed. */
  blur(entry) {
    entry.focused = false;
    const target = this.target(entry);
    if (!target) return false;
    const before = entry.state.value();
    this.show(entry, target);
    return entry.state.value() !== before;
  }

  /**
   * A change by the user writes the data model at once: the one write of an editor. A write past
   * walkr_maxLength or over the stream limits shows the model's text again. The other editors of
   * the surface then show the model too. True when the view should redraw.
   */
  change(entry) {
    if (entry.syncing) return false;
    const target = this.target(entry);
    if (!target) return false;
    writeInput(target.surface, entry.componentId, entry.state.value(), this.surfaces.limits);
    this.show(entry, target);
    this.sync(entry.token);
    return true;
  }

  releaseAll() {
    const entries = [...this.map.values()];
    this.map.clear();
    for (const entry of entries) try { entry.state.release(); } catch { /* the view is closing: the next editor still goes */ }
  }
}
