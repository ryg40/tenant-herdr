import { shared, setShared } from "herdr";

// HERDR-FORK: frame screens cannot import mods/_lib/editor/features.js. Keep its defaults here too.
const EDITOR_SWITCHES = [
  ["enabled", false, "Editor (Neovim) per space", "Use the nvim-editor mod in all local spaces."],
  ["column", true, "Editor column"],
  ["chrome", true, "Native tab line and status bar"],
  ["tree", true, "Files open in the editor", "Click a file in the tree to edit it instead of previewing it."],
  ["preview", true, "File preview", "Switch between source and rendered Markdown or HTML in the editor column."],
  ["side", true, "Side panel (marks and queue)"],
  ["pickr", true, "Pickr block selection", "Select whole blocks of text for comments."],
  ["queue", true, "Send queue", "Send one queued message when the coordinator stops."],
  ["lazyvim", true, "LazyVim base", "Use LazyVim at startup if you installed it."],
  ["wrap", true, "Word wrap", "Wrap long lines at word boundaries and keep the indent. Applies to editors that start after the change."],
];

function editorFeatures() {
  const saved = shared("editor.features");
  const features = saved && typeof saved === "object" && !Array.isArray(saved) ? { ...saved } : {};
  for (const [key, fallback] of EDITOR_SWITCHES) {
    if (typeof features[key] !== "boolean") features[key] = fallback;
  }
  return features;
}

export const editorPage = {
  editor(t) {
    const features = editorFeatures();
    const toggle = (key) => {
      // The mod can change the master switch while this page is open.
      const current = editorFeatures();
      if (key !== "enabled" && !current.enabled) return;
      setShared("editor.features", { ...current, [key]: !current[key] });
    };
    const rows = EDITOR_SWITCHES.map(([key, , title, about]) => {
      const disabled = key !== "enabled" && !features.enabled;
      const control = this.toggle(t, `st-editor-${key}`, features[key], disabled ? null : () => toggle(key));
      return this.row(t, title, about, control).when(disabled, el => el.opacity(0.65));
    });
    return this.group(t, "Editor", rows, "For a personal layout, run scripts/mods-local layout-plan <name> --apply.");
  },
};
