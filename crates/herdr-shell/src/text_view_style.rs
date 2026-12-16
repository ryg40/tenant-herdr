//! HERDR-FORK: the optional `style` argument of `TextView.html` and
//! `TextView.markdown`.
//!
//! A script passes concrete colors and pixel sizes. Each field it gives
//! replaces one part of the theme's [`TextViewStyle`]; each field it omits
//! keeps the theme's value, so a call without a style draws as before. The
//! field table below is the one list: the parser, its errors and the
//! generated `TextViewStyleOptions` declaration all read it.

use std::fmt::Write as _;

use gpui::{FontWeight, Hsla, Pixels, StyleRefinement, Styled as _, relative, rems};
use gpui_base::TextViewStyle;

use crate::{host_modules::HostValue, value::Bridged};

/// The largest pixel length a style field takes. Larger values draw nothing
/// useful and only risk huge glyphs or layouts.
const MAX_LENGTH: f64 = 1024.;
/// The smallest font size a style field takes, in script pixels. Script
/// pixels follow the app zoom, whose smallest value is 0.5, so this is 2 px
/// there. gpui-base gives a line at least 1.25 times its size (a heading) or
/// [`MIN_MULTIPLIER`] times (a code block), so every line is at least 2 px
/// before GPUI snaps it to device pixels; the snap rounds half toward zero,
/// so a line under 0.5 device px would become 0 and stop advancing.
const MIN_TEXT_SIZE: f64 = 4.;
/// The smallest line-height multiplier a style field takes. Under 1 the lines
/// of a code block overlap; with it and [`MIN_TEXT_SIZE`] a line keeps 2 px.
const MIN_MULTIPLIER: f64 = 1.;
/// The largest line-height multiplier a style field takes.
const MAX_MULTIPLIER: f64 = 10.;
/// Heading levels `h1` to `h6`.
const HEADING_LEVELS: usize = 6;

/// The parsed style of one `TextView`. `None` and an empty list keep the
/// theme's value.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct TextViewStyleOptions {
    foreground: Option<Hsla>,
    muted_foreground: Option<Hsla>,
    link: Option<Hsla>,
    selection: Option<Hsla>,
    code_background: Option<Hsla>,
    border: Option<Hsla>,
    heading_color: Option<Hsla>,
    heading_sizes: Vec<Pixels>,
    heading_weight: Option<f32>,
    inline_code_color: Option<Hsla>,
    inline_code_background: Option<Hsla>,
    paragraph_gap: Option<Pixels>,
    code_block_radius: Option<Pixels>,
    code_block_border: Option<Pixels>,
    code_block_padding_x: Option<Pixels>,
    code_block_padding_y: Option<Pixels>,
    code_text_size: Option<Pixels>,
    code_line_height: Option<f32>,
}

struct Field {
    name: &'static str,
    /// The TypeScript type of the field.
    kind: &'static str,
    doc: &'static str,
    set: fn(&mut TextViewStyleOptions, &HostValue) -> Result<(), String>,
    given: fn(&TextViewStyleOptions) -> bool,
}

/// One line per field: its name, TypeScript type, parser and documentation.
macro_rules! fields {
    ($($name:ident: $kind:literal = $parse:ident, $doc:literal;)*) => {
        static FIELDS: &[Field] = &[$(Field {
            name: stringify!($name),
            kind: $kind,
            doc: $doc,
            set: |options, value| {
                options.$name = $parse(value)?.into();
                Ok(())
            },
            given: |options| Given::given(&options.$name),
        },)*];
    };
}

fields! {
    foreground: "string" = color, "Body text. Default: the theme's `foreground`.";
    muted_foreground: "string" = color, "Block quotes, list markers, `h6` and the language label of a code block. Default: the theme's `muted_foreground`.";
    link: "string" = color, "Link text. Default: the theme's `primary`.";
    selection: "string" = color, "The wash behind selected text; use a translucent color. Default: the theme's `selection`.";
    code_background: "string" = color, "Code blocks and table header rows. Default: the theme's `accent`.";
    border: "string" = color, "Borders of code blocks and tables, and rules. Default: the theme's `border`.";
    heading_color: "string" = color, "Heading text, every level. Default: the body text color (`muted_foreground` for `h6`).";
    heading_sizes: "number[]" = heading_sizes, "Heading font sizes in pixels, 4 to 1024 each, `h1` first, 1 to 6 entries. A level past the list keeps its default: the body size times 1.8, 4/3, 17/15, 1, 14/15, 13/15.";
    heading_weight: "number" = weight, "Heading font weight, 100 to 900, every level. Default: 600.";
    inline_code_color: "string" = color, "Inline code text. Default: the color of the text around it.";
    inline_code_background: "string" = color, "Inline code background. Default: the theme's `accent`.";
    paragraph_gap: "number" = length, "The gap below a block in pixels, 0 to 1024. Headings, rules, blocks inside a list and the last block have their own gaps. Default: 0.75 rem.";
    code_block_radius: "number" = length, "Corner radius of code blocks in pixels. Default: 0.";
    code_block_border: "number" = length, "Border width of code blocks in pixels; 0 draws none. Default: 1.";
    code_block_padding_x: "number" = length, "Left and right padding of code blocks in pixels. Default: 16.";
    code_block_padding_y: "number" = length, "Top and bottom padding of code blocks in pixels. Default: 14, and 28 at the top of a block with a language. The language label sits 7 px below the top right corner, so a smaller top padding lets a long first line run under it.";
    code_text_size: "number" = text_size, "Font size of code block text in pixels, 4 to 1024. Default: the theme's mono size (13).";
    code_line_height: "number" = multiplier, "Line height of code block text as a multiple of its size, 1 to 10. Default: 1.6.";
}

/// Whether a field holds a value of the script.
trait Given {
    fn given(&self) -> bool;
}

impl<T> Given for Option<T> {
    fn given(&self) -> bool {
        self.is_some()
    }
}

impl<T> Given for Vec<T> {
    fn given(&self) -> bool {
        !self.is_empty()
    }
}

/// Reads the `style` argument. `null` and `undefined` give `None`: the theme
/// style, unchanged. The error text becomes the script's `TypeError`.
pub(crate) fn parse(value: &HostValue) -> Result<Option<TextViewStyleOptions>, String> {
    let fields = match value {
        HostValue::Null => return Ok(None),
        HostValue::Object(fields) => fields,
        other => {
            return Err(format!(
                "TextView style must be a plain object, got {}",
                describe(other)
            ));
        }
    };
    let mut options = TextViewStyleOptions::default();
    for (key, value) in fields {
        let Some(field) = FIELDS.iter().find(|field| field.name == key) else {
            let names = FIELDS.iter().map(|field| field.name).collect::<Vec<_>>();
            return Err(format!(
                "TextView style has no field `{key}`; its fields are {}",
                names.join(", ")
            ));
        };
        // An `undefined` field (`link: theme().ansi4`, say) keeps the theme's value.
        if value.is_null() {
            continue;
        }
        (field.set)(&mut options, value)
            .map_err(|error| format!("TextView style `{key}` {error}"))?;
    }
    Ok(Some(options))
}

impl TextViewStyleOptions {
    /// `style` with every given field replaced.
    pub(crate) fn apply(&self, mut style: TextViewStyle, rem_size: Pixels) -> TextViewStyle {
        if let Some(color) = self.foreground {
            style = style.with_foreground(color);
        }
        if let Some(color) = self.muted_foreground {
            style = style.with_muted_foreground(color);
        }
        if let Some(color) = self.link {
            style = style.with_link(color);
        }
        if let Some(color) = self.selection {
            style = style.with_selection(color);
        }
        if let Some(color) = self.code_background {
            style = style.with_code_background(color);
        }
        if let Some(color) = self.border {
            style = style.with_border(color);
        }
        if let Some(gap) = self.paragraph_gap {
            style = style.with_paragraph_gap(rems(gap / rem_size));
        }
        if self.heading_color.is_some() || !self.heading_sizes.is_empty() || self.heading_weight.is_some() {
            let mut levels: [StyleRefinement; HEADING_LEVELS] =
                std::array::from_fn(|index| style.heading(index as u8 + 1));
            for (index, level) in levels.iter_mut().enumerate() {
                if let Some(color) = self.heading_color {
                    level.text.color = Some(color);
                }
                if let Some(size) = self.heading_sizes.get(index) {
                    level.text.font_size = Some((*size).into());
                }
                if let Some(weight) = self.heading_weight {
                    level.text.font_weight = Some(FontWeight(weight));
                }
            }
            style = style.with_heading(move |level| {
                levels[usize::from(level.clamp(1, HEADING_LEVELS as u8)) - 1].clone()
            });
        }
        if self.inline_code_color.is_some() || self.inline_code_background.is_some() {
            let mut inline_code = style.inline_code();
            if let Some(color) = self.inline_code_color {
                inline_code.color = Some(color);
            }
            if let Some(color) = self.inline_code_background {
                inline_code.background_color = Some(color);
            }
            style = style.with_inline_code(inline_code);
        }
        let code_block_given = [
            self.code_block_radius,
            self.code_block_border,
            self.code_block_padding_x,
            self.code_block_padding_y,
            self.code_text_size,
        ]
        .iter()
        .any(Option::is_some)
            || self.code_line_height.is_some();
        if code_block_given {
            let mut block = style.code_block().clone();
            if let Some(radius) = self.code_block_radius {
                block = block.rounded(radius);
            }
            if let Some(width) = self.code_block_border {
                block = block.border(width);
            }
            if let Some(padding) = self.code_block_padding_x {
                block = block.px(padding);
            }
            if let Some(padding) = self.code_block_padding_y {
                block = block.py(padding);
            }
            if let Some(size) = self.code_text_size {
                block = block.text_size(size);
            }
            if let Some(multiple) = self.code_line_height {
                block = block.line_height(relative(multiple));
            }
            style = style.with_code_block(block);
        }
        style
    }

    /// The given fields, in table order, for the description dump.
    pub(crate) fn field_names(&self) -> Vec<&'static str> {
        FIELDS
            .iter()
            .filter(|field| (field.given)(self))
            .map(|field| field.name)
            .collect()
    }
}

/// The `TextViewStyleOptions` interface of `gpui-kit.d.ts`.
pub(crate) fn declaration() -> String {
    let mut out = String::new();
    out.push_str("  /**\n");
    out.push_str("   * The optional style of `TextView.html` and `TextView.markdown`. Each field\n");
    out.push_str("   * replaces one part of the theme's look; an omitted, `null` or `undefined`\n");
    out.push_str("   * field keeps the theme's value. Colors are `#rgb`, `#rrggbb` or `#rrggbbaa`\n");
    out.push_str("   * strings, such as the values of `theme()`; lengths are pixels. An unknown\n");
    out.push_str("   * field or a bad value throws a `TypeError`.\n");
    out.push_str("   */\n");
    out.push_str("  export interface TextViewStyleOptions {\n");
    for field in FIELDS {
        let _ = writeln!(out, "    /** {} */", field.doc);
        let _ = writeln!(out, "    {}?: {} | null;", field.name, field.kind);
    }
    out.push_str("  }\n");
    out
}

fn color(value: &HostValue) -> Result<Hsla, String> {
    let HostValue::Str(text) = value else {
        return Err(format!("must be a color string such as \"#1a2b3c\", got {}", describe(value)));
    };
    // `#` and 3, 6 or 8 ASCII hex digits, checked here: the shared parser
    // reads 6 and 8 digits as one number, which also takes a sign (`#+12345`).
    let well_formed = text.strip_prefix('#').is_some_and(|digits| {
        matches!(digits.len(), 3 | 6 | 8) && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
    });
    if !well_formed {
        return Err(format!("must be #rgb, #rrggbb or #rrggbbaa, got {}", describe(value)));
    }
    Bridged::Str(text.clone())
        .as_color()
        .map_err(|error| format!("must be a color: {}", error.message()))
}

/// The script's number, unnarrowed: every bound is checked on it, so a value
/// that rounds into range as an `f32` (`-1e-100` to `-0.0`) is still refused.
fn number(value: &HostValue) -> Result<f64, String> {
    let HostValue::Number(number) = value else {
        return Err(format!("must be a number, got {}", describe(value)));
    };
    if !number.is_finite() {
        return Err(format!("must be a finite number, got {number}"));
    }
    Ok(*number)
}

/// A gap, padding, radius or border width: 0 to [`MAX_LENGTH`] pixels.
fn length(value: &HostValue) -> Result<Pixels, String> {
    let number = number(value)?;
    if !(0. ..=MAX_LENGTH).contains(&number) {
        return Err(format!("must be 0 to {MAX_LENGTH} pixels, got {number}"));
    }
    Ok(crate::value::scaled_px(number as f32))
}

/// A font size: [`MIN_TEXT_SIZE`] to [`MAX_LENGTH`] pixels.
fn text_size(value: &HostValue) -> Result<Pixels, String> {
    let number = number(value)?;
    if !(MIN_TEXT_SIZE..=MAX_LENGTH).contains(&number) {
        return Err(format!("must be {MIN_TEXT_SIZE} to {MAX_LENGTH} pixels, got {number}"));
    }
    Ok(crate::value::scaled_px(number as f32))
}

/// A line height as a multiple of the font size: [`MIN_MULTIPLIER`] to [`MAX_MULTIPLIER`].
fn multiplier(value: &HostValue) -> Result<f32, String> {
    let number = number(value)?;
    if !(MIN_MULTIPLIER..=MAX_MULTIPLIER).contains(&number) {
        return Err(format!("must be {MIN_MULTIPLIER} to {MAX_MULTIPLIER}, got {number}"));
    }
    Ok(number as f32)
}

fn weight(value: &HostValue) -> Result<f32, String> {
    let number = number(value)?;
    if !(100. ..=900.).contains(&number) {
        return Err(format!("must be 100 to 900, got {number}"));
    }
    Ok(number as f32)
}

fn heading_sizes(value: &HostValue) -> Result<Vec<Pixels>, String> {
    let HostValue::Array(sizes) = value else {
        return Err(format!("must be an array of numbers, got {}", describe(value)));
    };
    if sizes.is_empty() || sizes.len() > HEADING_LEVELS {
        return Err(format!(
            "must hold 1 to {HEADING_LEVELS} sizes, got {}",
            sizes.len()
        ));
    }
    sizes
        .iter()
        .enumerate()
        .map(|(index, size)| text_size(size).map_err(|error| format!("[{index}] {error}")))
        .collect()
}

fn describe(value: &HostValue) -> String {
    match value {
        HostValue::Null => "null".into(),
        HostValue::Bool(flag) => format!("boolean ({flag})"),
        HostValue::Number(number) => format!("number ({number})"),
        HostValue::Str(text) => format!("string ({text:?})"),
        HostValue::Array(_) => "an array".into(),
        HostValue::Object(_) => "an object".into(),
    }
}
