//! Input to a page: GPUI's keys, pointer and wheel as Servo's input events,
//! and the rules of who gets which. Pure mapping and state; the engine
//! sends the events ([`super::engine`]) and the element gathers them
//! ([`super::element`]). Ported from the browser engine of an
//! earlier implementation.
//!
//! Composition (IME) is [`ime`]: the one receiver for each
//! character, and Servo's composition events. The clipboard is
//! the engine's (`super::engine::clipboard`): the paste, copy and cut keys
//! are keys here. Still refused in one place (`super::engine::refused`):
//! context menus, file choosers, dialogs and drag and drop. New windows are
//! the host's (`super::engine::host::opened`, private to the engine).
pub mod buttons;
pub mod cursor;
pub mod ime;
pub mod keys;
pub mod modifiers;
pub mod order;
pub mod pointer;
