//! The headless test's part for the clipboard and composition, on the
//! real engine: a paste through the paste key from a clipboard in memory, a copy of a
//! selection, and a composition through the page's IME input, as the
//! element's input handler sends it (`crate::web::element`'s IME; no input
//! method, no window, and never the system's clipboard).
use super::*;
use crate::web::{
    engine::clipboard::{AppClipboard, TEXT},
    input::ime::Ime,
};

/// A text field at the top left of a page that writes into its title the
/// field's text and each paste, copy, composition and input event it saw:
/// `value|event:data,...`, a composition event's name shortened to `c...`.
const TEXT_PAGE: &str = "data:text/html,<title>|</title><body style='margin:0'>\
<input id=f style='position:absolute;left:0;top:0;width:150px;height:30px'>\
<script>const f=document.getElementById('f');const k=[];\
function r(e){const d=e.clipboardData?e.clipboardData.getData('text/plain'):e.data;\
k.push(e.type.replace('composition','c')+':'+(d??''));document.title=f.value+'|'+k.join(',')}\
for(const n of ['paste','copy','compositionstart','compositionupdate','compositionend','input'])\
addEventListener(n,r,true);if(navigator.clipboard)document.title='|async'</script>";

/// The app's clipboard, in memory, with its reads and writes counted.
struct Memory {
    text: String,
    reads: usize,
    writes: usize,
}

impl AppClipboard for Memory {
    fn read_text(&mut self) -> Option<String> {
        self.reads += 1;
        (self.text.len() <= TEXT).then(|| self.text.clone())
    }

    fn write_text(&mut self, text: String) {
        self.text = text;
        self.writes += 1;
    }
}

/// What [`TEXT_PAGE`] wrote into its title.
#[derive(Debug)]
struct Seen {
    value: String,
    events: Vec<String>,
}

/// The page's report once `done` holds, its clipboard served from `memory`
/// as the element serves it, for a page with the keyboard.
fn served_until(page: &Page, memory: &mut Memory, done: impl Fn(&Seen, &Memory) -> bool) -> Seen {
    let deadline = Instant::now() + FRAME_WAIT;
    loop {
        assert!(page.failure().is_none(), "{:?}", page.failure());
        page.serve_clipboard(true, memory);
        let title = page.events().title.unwrap_or_default();
        let (value, events) = title.split_once('|').unwrap_or_default();
        let seen = Seen {
            value: value.to_owned(),
            events: events
                .split(',')
                .filter(|e| !e.is_empty())
                .map(str::to_owned)
                .collect(),
        };
        if done(&seen, memory) {
            return seen;
        }
        drop(page.take_frame());
        assert!(Instant::now() < deadline, "not in {FRAME_WAIT:?}: {seen:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn ctrl(key: &str) -> gpui::Keystroke {
    gpui::Keystroke {
        modifiers: gpui::Modifiers::control(),
        key: key.into(),
        key_char: Some(key.into()),
    }
}

/// The events of `seen` from the first one that starts with `first`.
fn from<'a>(seen: &'a Seen, first: &str) -> &'a [String] {
    let at = seen
        .events
        .iter()
        .rposition(|e| e.starts_with(first))
        .unwrap_or(seen.events.len());
    &seen.events[at..]
}

pub(super) fn clipboard_and_composition(engine: &Engine) {
    let page = engine.create_page(TEXT_PAGE, size(200, 100), 1.0).unwrap();
    let mut memory = Memory {
        text: "pasted-1".into(),
        reads: 0,
        writes: 0,
    };
    // Servo's asynchronous clipboard stays off: the page has no
    // `navigator.clipboard`.
    let loaded = events_until(&page, |events| !events.loading && events.title.is_some());
    assert_eq!(loaded.title.as_deref(), Some("|"));
    page.focus(true).unwrap();
    click(&page, 20.0, 15.0);
    // The field asks for an input method; its area, device pixels at scale
    // 1, starts at the page's corner and holds the field.
    served_until(&page, &mut memory, |_, _| page.input_method().is_some());
    let request = page.input_method().unwrap();
    let area = request.position;
    assert_eq!((area.min.x, area.min.y), (0, 0), "{area:?}");
    assert!(area.width() >= 150 && area.height() >= 30, "{area:?}");

    // The paste key: the page reads the clipboard once and gets its text.
    press(&page, &ctrl("v"), gpui::Modifiers::control());
    let seen = served_until(&page, &mut memory, |seen, _| seen.value == "pasted-1");
    assert!(
        seen.events.contains(&"paste:pasted-1".to_owned()),
        "{seen:?}"
    );
    assert_eq!(memory.reads, 1);
    eprintln!("paste: {:?}", seen.events);

    // Select all, then the copy key: one change, the field's text.
    memory.text = "other".into();
    press(&page, &ctrl("a"), gpui::Modifiers::control());
    press(&page, &ctrl("c"), gpui::Modifiers::control());
    let seen = served_until(&page, &mut memory, |_, memory| memory.writes > 0);
    assert_eq!((memory.text.as_str(), memory.writes), ("pasted-1", 1));
    eprintln!("copy: {:?}", seen.events);

    // A composition at the end of the text, through the page's IME input:
    // Servo's start, updates and end, and the committed text in the field.
    click(&page, 140.0, 15.0);
    for ime in [
        Ime::Marked("に".into()),
        Ime::Marked("にほ".into()),
        Ime::Commit("日本".into()),
    ] {
        page.ime(request.serial, ime).unwrap();
    }
    // Servo fires each `input` event as a task after the composition's.
    let seen = served_until(&page, &mut memory, |seen, _| {
        seen.value == "pasted-1日本" && seen.events.iter().any(|e| e == "cend:日本")
    });
    let composed: Vec<&str> = from(&seen, "cstart")
        .iter()
        .map(String::as_str)
        .filter(|e| e.starts_with('c'))
        .collect();
    assert_eq!(
        composed,
        [
            "cstart:",
            "cupdate:に",
            "cupdate:にほ",
            "cupdate:日本",
            "cend:日本"
        ]
    );
    eprintln!("composition: {:?}", from(&seen, "cstart"));

    // A focus loss ends an open composition as it is.
    page.ime(request.serial, Ime::Marked("か".into())).unwrap();
    served_until(&page, &mut memory, |seen, _| seen.value == "pasted-1日本か");
    page.focus(false).unwrap();
    let seen = served_until(&page, &mut memory, |seen, _| {
        seen.events.iter().any(|e| e == "cend:か")
    });
    assert_eq!(seen.value, "pasted-1日本か");

    // A navigation ends the engine's record: the next document's first
    // marked text starts a composition of its own.
    page.focus(true).unwrap();
    click(&page, 140.0, 15.0);
    served_until(&page, &mut memory, |_, _| page.input_method().is_some());
    page.ime(
        page.input_method().unwrap().serial,
        Ime::Marked("さ".into()),
    )
    .unwrap();
    served_until(&page, &mut memory, |seen, _| seen.value.ends_with('さ'));
    let next = format!("{TEXT_PAGE}<!-- next -->");
    page.navigate(&next).unwrap();
    served_until(&page, &mut memory, |_, _| {
        page.events().url.as_deref() == Some(url::Url::parse(&next).unwrap().as_str())
            && page.events().title.as_deref() == Some("|")
    });
    // The old document hid its input method as it unloaded.
    served_until(&page, &mut memory, |_, _| page.input_method().is_none());
    click(&page, 20.0, 15.0);
    // No read is left open: with no answer from the UI, the engine fails
    // the paste's read at its deadline, and Servo's paste gets no text.
    let reads = memory.reads;
    let asked = Instant::now();
    press(&page, &ctrl("v"), gpui::Modifiers::control());
    let deadline = asked + FRAME_WAIT;
    while !page.events().title.unwrap_or_default().contains("paste:") {
        assert!(Instant::now() < deadline, "the read is still open");
        drop(page.take_frame());
        std::thread::sleep(Duration::from_millis(20));
    }
    eprintln!("an unanswered read failed after {:?}", asked.elapsed());
    assert_eq!(memory.reads, reads, "the UI read nothing");
    page.ime(
        page.input_method().unwrap().serial,
        Ime::Marked("し".into()),
    )
    .unwrap();
    let seen = served_until(&page, &mut memory, |seen, _| seen.value == "し");
    assert_eq!(
        from(&seen, "paste").get(1).map(String::as_str),
        Some("cstart:"),
        "{seen:?}"
    );
    page.focus(false).unwrap();
    page.close().unwrap();
}
