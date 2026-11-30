// shapes.js: the hairline shapes in numbers (px). look.js gives them to the mods as HAIRLINE_SHAPES.
// Pure (no import of "herdr" or "gpui-kit"), so the pure helpers of a mod and `node --test` load it.
// The pill shapes stay where each mod has them.
export const HAIRLINE_SHAPES = {
  border: 1,
  radius: { panel: 0, card: 4, control: 4, input: 4, chip: 3, badge: 999, dot: 999 },
  rowHeight: 24,
  controlHeight: 22,
  inputHeight: 24,
  dot: 6,
  gap: 6,
  sectionGap: 12,
  padX: 10,
  tabUnderline: 2,
  progress: 3,
  fontSize: { body: 12, small: 11, label: 10 },
};
