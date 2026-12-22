// features.js: the switches of the editor in the shared key "editor.features". Pure (no
// import of "herdr"): the caller gives shared() and setShared(), so Node tests load this file.

/** The shared key. It never holds null: an absent key means that the editor is off. */
export const FEATURES_KEY = "editor.features";

/** `enabled` is the master switch. The others apply only while it is true. */
export const DEFAULT_FEATURES = Object.freeze({
  enabled: false, column: true, chrome: true, tree: true, side: true, pickr: true, queue: true, lazyvim: true, preview: true, wrap: true,
});

/** All switches from a shared value. A missing or bad value takes its default; unknown names go. */
export function featuresOf(value) {
  const given = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return Object.fromEntries(Object.entries(DEFAULT_FEATURES)
    .map(([name, fallback]) => [name, typeof given[name] === "boolean" ? given[name] : fallback]));
}

/** True when the switch `name` applies now: it is on and the master switch is on. */
export function featureOn(features, name) {
  return features.enabled === true && features[name] === true;
}

/** The switches now. `shared` is shared() of "herdr". */
export const readFeatures = (shared) => featuresOf(shared(FEATURES_KEY));

/** Writes the switches with `patch` applied, and gives them back. `host`: shared() and setShared() of "herdr". */
export function writeFeatures({ shared, setShared }, patch) {
  const next = featuresOf({ ...readFeatures(shared), ...patch });
  setShared(FEATURES_KEY, next);
  return next;
}
