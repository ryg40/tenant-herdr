//! Gate G4, pass rule 4: the Rust canonical round trip of the `herdr-app`
//! document fixtures of tenant-vscode (`tools/conformance/fixtures/herdr-app-doc`).
//! Each fixture is read as a `Document`, put into an empty model and captured
//! again; the capture must equal the input, so the app keeps every field of a
//! document that another writer (the TypeScript module) wrote.
//!
//! Run on demand: `HERDR_DOC_FIXTURES=<folder>[:<folder>...] cargo test
//! mirror_fixtures -- --ignored --nocapture`.
use crate::{mirror::Document, model::Model};
use serde_json::{Map, Number, Value};
use std::path::{Path, PathBuf};

/// Fixtures the fixture README marks as refused by Rust, which must fail to
/// decode.
const REFUSED: &[&str] = &["bad-shape.json"];

/// Largest integer magnitude exactly representable in `f64` (2^53).
const MAX_SAFE_INT: i128 = 1 << 53;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DiffKind {
    Lost,
    Added,
    Value,
    NonFiniteF32,
}

#[derive(Debug, PartialEq, Eq)]
struct Difference {
    path: String,
    kind: DiffKind,
}

struct Mismatch {
    diff: Difference,
    detail: String,
}

impl Mismatch {
    fn format(&self) -> String {
        format!("{}: {}", self.diff.path, self.detail)
    }
}

/// Position in the `Document` and `layout.rs` schema, used only to select the
/// typed `f32` fields for `f32` rounding without touching `props` or unknown
/// records.
#[derive(Clone, Copy)]
enum Schema {
    Exact,
    F32,
    F32Pair,
    Padding,
    Document,
    Spaces,
    Space,
    Tabs,
    Tab,
    Node,
    Nodes,
    Content,
    Float,
    Floats,
    Size,
    Line,
    Background,
    FocusLook,
    Header,
    PaneFrame,
}

fn object_field_schema(schema: Schema, x: &Map<String, Value>, y: &Map<String, Value>, key: &str) -> Schema {
    match schema {
        Schema::Document => match key {
            "spaces" => Schema::Spaces,
            _ => Schema::Exact,
        },
        Schema::Space => match key {
            "tabs" => Schema::Tabs,
            _ => Schema::Exact,
        },
        Schema::Tab => match key {
            "root" => Schema::Node,
            _ => Schema::Exact,
        },
        Schema::Node => {
            let kind = x.get("type").and_then(Value::as_str);
            let same_kind = kind.is_some() && kind == y.get("type").and_then(Value::as_str);
            match key {
                "size" => Schema::Size,
                "min"
                | "max"
                | "radius"
                | "gap"
                | "font_size"
                | "terminal_line_height"
                | "terminal_cell_width"
                | "terminal_scroll_speed"
                | "terminal_opacity" => Schema::F32,
                "padding" => Schema::Padding,
                "terminal_padding" | "traffic_lights" => Schema::F32Pair,
                "background" => Schema::Background,
                "border" | "divider" => Schema::Line,
                "focus" => Schema::FocusLook,
                "floating" => Schema::Floats,
                "content" if same_kind && kind == Some("block") => Schema::Content,
                "children" if same_kind && matches!(kind, Some("row" | "column" | "stack")) => Schema::Nodes,
                "header" if same_kind && kind == Some("stack") => Schema::Header,
                _ => Schema::Exact,
            }
        }
        Schema::Content => {
            let is_context = |m: &Map<String, Value>| !m.contains_key("mod") && (m.contains_key("tab") || m.contains_key("context"));
            match key {
                "pane" if is_context(x) && is_context(y) => Schema::PaneFrame,
                _ => Schema::Exact,
            }
        }
        Schema::Float => match key {
            "content" => Schema::Content,
            "peek" => Schema::F32,
            _ => Schema::Exact,
        },
        Schema::Size => match key {
            "px" | "weight" => Schema::F32,
            _ => Schema::Exact,
        },
        Schema::Line => match key {
            "width" => Schema::F32,
            _ => Schema::Exact,
        },
        Schema::Background => match key {
            "angle" if x.contains_key("gradient") && y.contains_key("gradient") => Schema::F32,
            _ => Schema::Exact,
        },
        Schema::FocusLook => match key {
            "border" => Schema::Line,
            _ => Schema::Exact,
        },
        Schema::Header => match key {
            "height" => Schema::F32,
            _ => Schema::Exact,
        },
        Schema::PaneFrame => match key {
            "header" => Schema::Header,
            "background" => Schema::Background,
            "border" | "focus" => Schema::Line,
            "radius" | "gap" => Schema::F32,
            _ => Schema::Exact,
        },
        Schema::Exact | Schema::F32 | Schema::F32Pair | Schema::Padding | Schema::Spaces | Schema::Tabs | Schema::Nodes | Schema::Floats => {
            Schema::Exact
        }
    }
}

fn array_item_schema(schema: Schema, len: usize) -> Schema {
    match schema {
        Schema::Spaces => Schema::Space,
        Schema::Tabs => Schema::Tab,
        Schema::Nodes => Schema::Node,
        Schema::Floats => Schema::Float,
        Schema::Padding | Schema::F32Pair if len == 2 => Schema::F32,
        _ => Schema::Exact,
    }
}

fn as_exact_int(n: &Number) -> Option<i128> {
    n.as_u64().map(i128::from).or_else(|| n.as_i64().map(i128::from))
}

fn int_eq_float(i: i128, f: f64) -> bool {
    i.abs() <= MAX_SAFE_INT && f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INT as f64 && f as i128 == i
}

fn exact_number_equal(a: &Number, b: &Number) -> bool {
    match (as_exact_int(a), as_exact_int(b)) {
        (Some(ia), Some(ib)) => ia == ib,
        (Some(i), None) => b.as_f64().is_some_and(|f| int_eq_float(i, f)),
        (None, Some(i)) => a.as_f64().is_some_and(|f| int_eq_float(i, f)),
        (None, None) => match (a.as_f64(), b.as_f64()) {
            (Some(fa), Some(fb)) => fa.is_finite() && fb.is_finite() && fa == fb,
            _ => false,
        },
    }
}

fn compare_f32(a: &Number, b: &Number, path: &str) -> Option<Mismatch> {
    let fa = a.as_f64().map(|x| x as f32).filter(|x| x.is_finite());
    let fb = b.as_f64().map(|x| x as f32).filter(|x| x.is_finite());
    match (fa, fb) {
        (Some(x), Some(y)) if x == y => None,
        (Some(_), Some(_)) => Some(Mismatch {
            diff: Difference { path: path.to_owned(), kind: DiffKind::Value },
            detail: format!("input {a} capture {b}"),
        }),
        _ => Some(Mismatch {
            diff: Difference { path: path.to_owned(), kind: DiffKind::NonFiniteF32 },
            detail: format!("non-finite f32: input {a} capture {b}"),
        }),
    }
}

/// The first path where `a` (the input) and `b` (the capture) differ.
fn first_difference(a: &Value, b: &Value, schema: Schema, path: &str) -> Option<Mismatch> {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for (key, l) in x {
                let at = format!("{path}.{key}");
                match y.get(key) {
                    Some(r) => {
                        let field_schema = object_field_schema(schema, x, y, key);
                        if let Some(d) = first_difference(l, r, field_schema, &at) {
                            return Some(d);
                        }
                    }
                    None => {
                        return Some(Mismatch {
                            diff: Difference { path: at, kind: DiffKind::Lost },
                            detail: "lost by Rust".into(),
                        });
                    }
                }
            }
            for key in y.keys() {
                if !x.contains_key(key) {
                    return Some(Mismatch {
                        diff: Difference { path: format!("{path}.{key}"), kind: DiffKind::Added },
                        detail: "added by Rust".into(),
                    });
                }
            }
            None
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
            let item_schema = array_item_schema(schema, x.len());
            x.iter()
                .zip(y)
                .enumerate()
                .find_map(|(i, (l, r))| first_difference(l, r, item_schema, &format!("{path}[{i}]")))
        }
        (Value::Number(na), Value::Number(nb)) => match schema {
            Schema::F32 | Schema::Padding => compare_f32(na, nb, path),
            _ if exact_number_equal(na, nb) => None,
            _ => Some(Mismatch {
                diff: Difference { path: path.to_owned(), kind: DiffKind::Value },
                detail: format!("input {a} capture {b}"),
            }),
        },
        _ if a == b => None,
        _ => Some(Mismatch {
            diff: Difference { path: path.to_owned(), kind: DiffKind::Value },
            detail: format!("input {a} capture {b}"),
        }),
    }
}

#[cfg(test)]
fn compare_documents(input: &Value, captured: &Value) -> Option<Difference> {
    first_difference(input, captured, Schema::Document, "$").map(|m| m.diff)
}

/// The capture of `input` after a read into an empty model (`machine` = None),
/// or the decode error.
fn round_trip(input: &Value) -> Result<Value, serde_json::Error> {
    let doc: Document = serde_json::from_value(input.clone())?;
    let mut model = Model::default();
    doc.replace(&mut model, None);
    serde_json::to_value(Document::capture(&model, None))
}

/// What a fixture gives: `Ok(())` or why it fails.
fn check(name: &str, text: &str) -> Result<(), String> {
    let input: Value = serde_json::from_str(text).map_err(|e| format!("not JSON: {e}"))?;
    let captured = round_trip(&input);
    if REFUSED.contains(&name) {
        return match captured {
            Err(_) => Ok(()),
            Ok(_) => Err("the README marks it refused by Rust, but Rust decodes it".into()),
        };
    }
    let captured = captured.map_err(|e| format!("Rust cannot decode it: {e}"))?;
    match first_difference(&input, &captured, Schema::Document, "$") {
        None => Ok(()),
        Some(m) => Err(m.format()),
    }
}

struct Count {
    /// `.json` files listed in the folders, counted apart from the check loop.
    files: usize,
    round_trip: usize,
    refused: usize,
}

fn count_json_files(folder: &Path) -> std::io::Result<usize> {
    let mut files = 0;
    for entry in std::fs::read_dir(folder)? {
        if entry?.path().extension().is_some_and(|x| x == "json") {
            files += 1;
        }
    }
    Ok(files)
}

fn json_files(folder: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut files = vec![];
    for entry in std::fs::read_dir(folder)? {
        let path = entry?.path();
        if path.extension().is_some_and(|x| x == "json") {
            files.push(path);
        }
    }
    files.sort();
    Ok(files)
}

/// Checks every `.json` file of the folders; the failures, by file.
fn check_folders(folders: &[PathBuf]) -> (Count, Vec<String>) {
    let mut count = Count { files: 0, round_trip: 0, refused: 0 };
    let mut failures = vec![];
    for folder in folders {
        match count_json_files(folder) {
            Ok(n) => count.files += n,
            Err(e) => failures.push(format!("{}: count scan: {e}", folder.display())),
        }
        let files = match json_files(folder) {
            Ok(files) => files,
            Err(e) => {
                failures.push(format!("{}: list scan: {e}", folder.display()));
                continue;
            }
        };
        for path in files {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_owned();
            let result = std::fs::read_to_string(&path).map_err(|e| e.to_string()).and_then(|text| check(&name, &text));
            match result {
                Ok(()) if REFUSED.contains(&name.as_str()) => count.refused += 1,
                Ok(()) => count.round_trip += 1,
                Err(e) => failures.push(format!("{}: {e}", path.display())),
            }
        }
    }
    (count, failures)
}

fn folders(var: Option<std::ffi::OsString>) -> Result<Vec<PathBuf>, String> {
    let var = var.ok_or("HERDR_DOC_FIXTURES is not set: give the fixture folders")?;
    let folders: Vec<PathBuf> = std::env::split_paths(&var).filter(|p| p != Path::new("")).collect();
    if folders.is_empty() {
        return Err("HERDR_DOC_FIXTURES names no folder".into());
    }
    Ok(folders)
}

/// The whole check: an error when the variable is unset, a folder or file
/// fails, no fixture round-trips, or fewer files are checked than are listed.
fn run(var: Option<std::ffi::OsString>) -> Result<Count, String> {
    let folders = folders(var)?;
    let (count, failures) = check_folders(&folders);
    let checked = count.round_trip + count.refused;
    println!(
        "herdr-app doc fixtures: {} files in {} folders, {checked} checked: round trip {}, refused as marked {}; failed {}",
        count.files,
        folders.len(),
        count.round_trip,
        count.refused,
        failures.len()
    );
    if !failures.is_empty() {
        return Err(failures.join("\n"));
    }
    if count.round_trip == 0 {
        return Err("no fixture went through the round trip".into());
    }
    if checked < count.files {
        return Err(format!("short count: {checked} checked of {} files", count.files));
    }
    Ok(count)
}

#[test]
#[ignore = "needs HERDR_DOC_FIXTURES"]
fn herdr_app_doc_fixtures_round_trip() {
    if let Err(e) = run(std::env::var_os("HERDR_DOC_FIXTURES")) {
        panic!("{e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(name: &str, files: &[(&str, &str)]) -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let seq = NEXT.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
            let path = std::env::temp_dir().join(format!("herdr-doc-fixtures-{}-{nanos}-{seq}-{name}", std::process::id()));
            std::fs::create_dir(&path).unwrap();
            let guard = Self(path);
            for (file, text) in files {
                std::fs::write(guard.0.join(file), text).unwrap();
            }
            guard
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_check_fails_without_folders_or_fixtures() {
        assert!(run(None).is_err(), "unset");
        let empty = ScratchDir::new("empty", &[("README.md", "not a fixture")]);
        assert!(run(Some(empty.path().as_os_str().to_owned())).is_err(), "zero fixtures");
    }

    /// Fractional `padding` and typed `f32` fields round-trip equal; dropped
    /// keys, `props` drift under `root`/`weight`, non-finite `f32` values, and
    /// unsafe-integer drift fail with structured path and kind.
    #[test]
    fn the_check_fails_on_a_field_rust_drops() {
        let doc = json!({
            "spaces": [{
                "id": "s",
                "name": "w",
                "folder": "/w",
                "color": "teal",
                "tabs": [{
                    "id": "t",
                    "name": "",
                    "root": {
                        "id": "t",
                        "type": "row",
                        "children": [
                            {
                                "id": "p1",
                                "type": "block",
                                "content": { "terminal": "t1" },
                                "size": { "weight": 0.6 },
                                "padding": 0.6
                            },
                            {
                                "id": "p2",
                                "type": "block",
                                "content": {
                                    "mod": "m",
                                    "props": { "root": { "weight": 0.6 } }
                                },
                                "padding": [0.6, 1.2]
                            }
                        ]
                    }
                }]
            }]
        });

        let captured = round_trip(&doc).unwrap();
        assert_eq!(compare_documents(&doc, &captured), None);

        let mut with_dropped = doc.clone();
        with_dropped["spaces"][0]["tabs"][0]["root"]["children"][0]
            .as_object_mut()
            .unwrap()
            .insert("sise".into(), json!({ "weight": 0.6 }));
        let captured_dropped = round_trip(&with_dropped).unwrap();
        assert_eq!(
            compare_documents(&with_dropped, &captured_dropped),
            Some(Difference {
                path: "$.spaces[0].tabs[0].root.children[0].sise".into(),
                kind: DiffKind::Lost,
            })
        );

        let mut props_drift = doc.clone();
        props_drift["spaces"][0]["tabs"][0]["root"]["children"][1]["content"]["props"]["root"]["weight"] = json!(0.6000000238418579_f64);
        assert_eq!(
            compare_documents(&doc, &props_drift),
            Some(Difference {
                path: "$.spaces[0].tabs[0].root.children[1].content.props.root.weight".into(),
                kind: DiffKind::Value,
            })
        );

        let mut overflow = doc.clone();
        overflow["spaces"][0]["tabs"][0]["root"]["max"] = json!(1e39_f64);
        let mut as_null = doc.clone();
        as_null["spaces"][0]["tabs"][0]["root"]["max"] = Value::Null;
        assert_eq!(
            compare_documents(&overflow, &as_null).map(|d| d.path),
            Some("$.spaces[0].tabs[0].root.max".into())
        );
        assert_eq!(
            compare_documents(&overflow, &overflow).map(|d| d.path),
            Some("$.spaces[0].tabs[0].root.max".into())
        );

        let mut unsafe_a = doc.clone();
        unsafe_a["spaces"][0]["big"] = json!(9_007_199_254_740_993_u64);
        let mut unsafe_b = doc.clone();
        unsafe_b["spaces"][0]["big"] = json!(9_007_199_254_740_992_u64);
        assert_eq!(
            compare_documents(&unsafe_a, &unsafe_b),
            Some(Difference {
                path: "$.spaces[0].big".into(),
                kind: DiffKind::Value,
            })
        );
    }
}
