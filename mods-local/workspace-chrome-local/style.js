// Pure style metrics for workspace-chrome-local: hairline shapes vs shipped defaults.

import { HAIRLINE_SHAPES as DEFAULT_SHAPES } from "../_lib/shapes.js";

export function chromeStyle(hairline, shapes = DEFAULT_SHAPES) {
  const s = shapes && typeof shapes === "object" ? shapes : DEFAULT_SHAPES;
  const radius = s.radius && typeof s.radius === "object" ? s.radius : DEFAULT_SHAPES.radius;
  const fontSize = s.fontSize && typeof s.fontSize === "object" ? s.fontSize : DEFAULT_SHAPES.fontSize;

  if (!hairline) {
    return {
      borderWidth: 1,
      headerBorderBottom: 0,
      headerPadLeft: 14,
      headerPadRight: 10,
      headerGap: 4,
      headerTextSize: 13.5,
      brandGap: 8,
      brandSize: 20,
      brandRadius: 5,
      buttonSize: 26,
      buttonRadius: 6,
      headerIconSize: 15,
      footerPadX: 8,
      footerPadTop: 4,
      footerPadBottom: 8,
      footerJustifyCenter: false,
      footerTextSize: 13,
      footerRowHeight: 28,
      footerRowPadX: 8,
      footerRowGap: 9,
      footerRowRadius: 8,
      footerIconSize: 14,
      footerAddMachineColor: "dim",
      readyDotSize: 6,
      readyDotRadius: 999,
    };
  }

  return {
    borderWidth: s.border ?? DEFAULT_SHAPES.border,
    headerBorderBottom: s.border ?? DEFAULT_SHAPES.border,
    headerPadLeft: s.padX ?? DEFAULT_SHAPES.padX,
    headerPadRight: s.padX ?? DEFAULT_SHAPES.padX,
    headerGap: 4,
    headerTextSize: fontSize.body ?? DEFAULT_SHAPES.fontSize.body,
    brandGap: (s.gap ?? DEFAULT_SHAPES.gap) + 2,
    brandSize: 18,
    brandRadius: radius.control ?? DEFAULT_SHAPES.radius.control,
    buttonSize: s.controlHeight ?? DEFAULT_SHAPES.controlHeight,
    buttonRadius: radius.control ?? DEFAULT_SHAPES.radius.control,
    headerIconSize: 14,
    footerPadX: 0,
    footerPadTop: 4,
    footerPadBottom: 4,
    footerJustifyCenter: true,
    footerTextSize: fontSize.body ?? DEFAULT_SHAPES.fontSize.body,
    footerRowHeight: s.rowHeight ?? DEFAULT_SHAPES.rowHeight,
    footerRowPadX: s.padX ?? DEFAULT_SHAPES.padX,
    footerRowGap: (s.gap ?? DEFAULT_SHAPES.gap) + 2,
    footerRowRadius: radius.panel ?? DEFAULT_SHAPES.radius.panel,
    footerIconSize: 13,
    footerAddMachineColor: "muted",
    readyDotSize: s.dot ?? DEFAULT_SHAPES.dot,
    readyDotRadius: radius.dot ?? DEFAULT_SHAPES.radius.dot,
  };
}
