# Owner-task rail

Shows open owner tasks from coordinators in the active space as A2UI surfaces (in either the right-rail pop-up form, the bottom two-column form, or the legacy card form) and collapses to nothing when no surface shows in that space.

## Placement (`props.place`)

- **Right rail block (`"place": "right"`)**: opt-in for personal layouts (`layouts-local/tenant-hairline.json` and `layouts-local/tenant-pill.json` omit `owner-rail` so owner cards show on the phone only). Uses two cooperating slots so cards still appear even when `right` starts hidden at app launch:
  - **Always-loaded host slot (`owner-rail` in `work-main`, `"size": { "px": 0 }`)**: stays loaded under `main`, owns the WebSocket connection (`props.address`, optional `props.machine`, `"place": "right"`; or one connection to each producer of `props.sources`, see [Two producers](#two-producers-propssources)), reveals a hidden `right` rail when cards open, and serves as the automatic under-terminal fallback if the right rail cannot show the cards (no matching display block in `right`, a hidden or inactive container on the path from `right` to the display such as `right-panels`, no display bounds, `layout.show` fails, the owner hid `right`, or the rail has no room). In right-mode bottom fallback, open cards always receive a positive usable height whenever the terminal column has room (up to `90 px` or half the column on very short windows), and when a display block on a hidden rail fails to register, the host stays in bottom fallback without repeatedly showing and hiding `right` until the layout, target block, or display registration changes.
  - **Right-rail display slot (`owner-rail-right` at the end of `right-panels` inside `right`, `"props": { "role": "display", "block": "owner-rail-right", "host": "owner-rail" }`, `"size": { "px": 0 }`)**: opens no WebSocket of its own, delegates every button click to the host's connection (so two copies never open two connections or send an answer twice), and renders the one-column cards with no overlay window. A host uses a display block only when that block names this host (or names no host and no other right-mode host exists), every node on the path from `right` to the display is shown, and the display has layout bounds, with no second-choice display. Opening or resizing the block does not take keyboard focus from the terminal; clicking a text field inside a card focuses that field. A single-copy layout that places `owner-rail` directly in `right-panels` also still works when `right` is shown (it cannot wake a rail that starts hidden).
  - **Other panels move up and fixed panels shrink when needed (no overlap)**: while cards show, the mod resizes the display block with `layout.resize`, so weighted panels (`Files`, opt-in panels) shrink into the room above the cards and fixed-height panels (`Artifactr`, `Walkr`) are temporarily lowered toward `1 px` above the panel mod's real fold header (`43 px` for the `42 px` fold header in `mods-local/_lib/fold.js`, while respecting the layout node's `min` as a separate lower limit so `fold.js` never reads a lowered panel as folded even when a personal layout sets `min` below `42`) whenever needed so cards always get a usable height (at least `180 px`, or all the room of the rail when the rail is shorter — temporarily hiding bottom-most siblings only if floors alone exhaust usable room). Clicking the fold header of a lowered panel folds it while keeping its original pre-card height in `rail.folded`, so folding or unfolding while cards show restores the pre-card height after cards close and after an unfold. When cards close, each shrunk or hidden sibling returns to its saved size/visibility (persisted in `shared("owner-rail.sibling-sizes")`, also surviving hot reloads), and each sibling's record is cleared only after its restore command returns without error on the intended layout; a failed or interrupted restore keeps its record for the next load of that layout. Any sibling height or visibility dragged or toggled by hand while cards show stays while open and after close. When all visible siblings in `right-panels` are fixed or folded, the display block fills the remaining room below them and offsets the card frame down to the `Next` height inside itself.
  - **Hidden right rail reveal, layout-switch isolation, and record validation**: when the mod itself shows a hidden `right` rail (or switches a `right` stack) to display cards, it snapshots the rail's panel visibility in `shared("owner-rail.right-shown")` and hides `right` again when cards close — even when child panels such as `Files`, `Artifactr`, or `Walkr` are not individually hidden — unless the owner changed the visibility of `right` or of a panel in it meanwhile (also across hot reloads). Closing a copy during `layout.switch` or app shutdown runs no layout command on another layout and keeps the outgoing layout's restore records so that layout restores cleanly the next time it loads (also after an app restart), before new cards change it. Restore records are read only when their types and direction are valid (`rightWasHidden` is a boolean, sizes are finite numbers, sibling `basePx > appliedPx`, width `basePx < appliedPx`), and a visibility restore record must name both the `right` node and this host's display block (`props.role: "display"`); malformed or mismatched records (for example naming `tree`) are dropped with no layout command.
  - **One-column cards**: reuses the two-column producer contract without changing the producer. Fixed top rows (`header`, non-empty `status_line`, errors, pending-send banner, closed-coordinator mark) stay at the top; below them, one scrollable vertical column draws each open row from `left` as a card (question, wrapping answer buttons, optional confirm row, and `Other answer` field), followed by `right` (answered rows or row list) when non-empty. When the card area is shorter than `220 px` (designed px) or the measured header leaves less than `140 px` (designed px) for the card body, the whole frame (header and cards) scrolls together so every control stays reachable.
  - **How the height is found**: for a single terminal pane in the active tab matching the shown surface's terminal (including terminals on another machine when `props.machine` is set) that is not scrolled up in Ghostty's history (`scroll.from_bottom === 0`, or `scroll` is `null`/absent as on an alternate-screen fullscreen TUI such as Claude Code or a remote pane without scroll metrics), the mod reads the active screen with `hc(["read", <address>, "--json"])`, rechecks the active layout, space, tab, and shown surfaces after the async read before applying geometry, and finds the latest standalone `Next` heading (`Next`, `Next:`, `## Next`, `**Next:**`) followed by tagged `[X]` report items — also while the agent works on a later prompt below the report as long as the heading stays on screen. Using `cols` from `terminals()` (or an estimate / TUI rule width for line-wrapping only when `terminals()` omits `cols`), it computes wrapped visual rows (counting Unicode display cells), matches the first open card row's label (e.g. `[A]`, or `[B]` when `[A]` is already closed) to the corresponding item in the `rows`-row terminal grid, derives cell height from the `main` block's inner height and row count (matching Herdr's `(spare / 2).floor()` centering), derives the vertical offset above the first card text line from what the block draws above it (frame top border, header row, optional `status_line`, any closed/pending/error lines, body padding, card border and padding, and half the first text line height — refined by the live `on_size_change` measurement of the header area), and sizes the display block so the vertical middle of the first card row's text aligns with the vertical middle of that terminal row down to the bottom of `right-panels`. When the target row is near the top of the rail so the header does not fit above it, the block clamps to the top of the room allowed by sibling panels (never leaving the rail or sharing room with another panel).
  - **Cases with no exact height (fallback)**: when the active tab has two or more panes, the lone pane is scrolled up in Ghostty's history (`scroll.from_bottom > 0`), the screen has no `Next` heading with report items (or the heading scrolled off screen), the shown surface belongs to a different terminal than the lone pane (or is an unqualified legacy surface), or `hc read` fails, the block falls back to `380 px` designed height at the bottom of `right-panels` (capped below sibling header rows).
  - **Wider right rail and its limit**: while cards show — in **both** exact and fallback modes — the mod may temporarily widen a pixel-sized `right` node (`size.px`) via `layout.resize`: a baseline of `480 px` or less widens up to `480 px` designed px, and a baseline wider than `480 px` widens by up to `140 px` (`base + 140 px`), always capped by `right.max` and preserving at least `360 px` designed width for the terminal. When `right` has no pixel size (e.g. a weighted `right` node), the mod does not widen it and never overwrites its weight with pixels. The limit is the two-line wrap rule: every `Next` item parsed from the screen (and any surface row not matched on screen, or all surface rows when screen text is unavailable) must still word-wrap into at most two terminal lines at the resulting column count (counting Unicode display cells and computed conservatively from `gridW / cols`). Widening requires a known terminal column count from `terminals()`; where `cols` is not known, or where any `Next` row already takes more than two lines at the baseline width, `right` does not widen. The baseline width is saved per layout in `shared("owner-rail.right-width")` and restored when cards close, also after a hot reload of the mod while cards are showing. If the owner resizes `right` by hand while cards are showing, the mod stops resizing over it and that manual width becomes the width kept on close.
  - **Placement diagnostics**: the mod writes its last placement decision `{ mode, reason, at }` to `shared("owner-rail.place")` whenever `mode` or `reason` changes (keeping the scroll offset out of `reason` so scrolling does not rewrite the record), so `shared.json` records whether placement was `"exact"` or `"fallback"` and why.
- **Bottom strip (default when `props.place` is omitted)**: keeps existing personal layouts working unchanged as a resizable strip under the terminal in `work-main`.

## What it does

- Connects to one local A2UI WebSocket (`props.address`, default `ws://127.0.0.1:18766/a2ui`), or to each producer of `props.sources` (see [Two producers](#two-producers-propssources)), through the loopback guard of `transport.js` (`ws://` on `127.0.0.1`, `localhost` or `[::1]` only). The socket stays open across space switches, even when the rail is collapsed in the active space.
- Resolves each live surface's space from its surface ID and optional `props.machine`:
  - Surface IDs have the form `owner-tasks:<terminal>`, where `<terminal>` is the bare herdr-core terminal ID on the producer's machine (for example `owner-tasks:t13v`).
  - With `"machine": "server-1"` in `props`, the terminal address looked up in Herdr is `server-1/t13v`; without `props.machine`, it is the local address `t13v`.
  - With `props.sources`, each card takes the `machine` of the source that sent it.
  - A surface whose terminal belongs to the active space shows in that space.
  - A surface whose terminal belongs to another space does not show.
  - A legacy surface with no colon part (such as `owner-tasks`), a surface with an invalid terminal ID after the first colon, or a surface whose terminal is not found in any space (ended terminal, disconnected machine, or unlisted) shows in every space, so the rail hides no coordinator question on its own. You can hide the card of a coordinator whose terminal the rail proves ended (see [Cards of closed coordinators](#cards-of-closed-coordinators)).
- Draws every surface that shows in the active space, with no mod header, no fold controls, and no sample surface. Switching spaces keeps all live surfaces, their data models, their retained text/slider controls, and their button notes intact.
  - **Two-column owner surface**: when a single surface shows whose `root` carries `@metadata.extensions.owner_rail_layout === "two-column"` and matches the exact contract shape (`root` is a `Column`, `body` is its last child and a `Row` with exactly `left` then `right` as resolved `Column` nodes), all children of `root` before `body` stay fixed at the top (with wrapping rows so `Close` is not pushed out of a narrow rail), and `left` and `right` sit side by side (50/50) with independent vertical scroll areas (`overflow_y_scrollbar`). Any other shape falls back to drawing the whole tree in one scroll area so every control stays reachable. Below `760 px` of rail width (measured width divided by `settings().zoom`), `left` stacks above `right` with `left` taking its content height up to `60%` of the available body height and `right` taking the rest. When the available body height after chrome (`17 px`) and the measured fixed top drops below `120 px` (wide) or `150 px` (narrow), the whole surface (top and both panels) renders in one scroll area so `Close` and every control stay reachable.
  - **Legacy surfaces and multiple surfaces**: a surface without `owner_rail_layout: "two-column"`, or two or more surfaces shown together in the active space, stack top-to-bottom in creation order inside one vertical scroll area. The 30% height rule and independent scroll panels apply to a single two-column surface only; when a two-column surface shows alongside another surface, its two columns render at natural height inside the outer scroll area so every control of every shown surface stays reachable.
- Sizes its layout block (`props.block`, never guessed from the layout) with `layout.resize`, and collapses it to `0 px` when no surface shows in the active space or the socket closes cleanly:
  - **Two-column height rule**: applies to a single two-column surface only. The rail height is `30%` of the terminal column height (`(window.viewport_size().height - titlebarPx) / zoom - barsPx`), not the content height. The terminal keeps at least `200 px` (designed px) whenever the column is taller than `200 px`: on a short window the rail gets less than `30%`, and when the column is `200 px` or less (for example `270 px` or less at zoom `1.0` with `70 px` of bars) the rail gets `0 px` and nothing shows (make the window taller to restore access; if the column itself is shorter than `200 px`, the terminal is also under `200 px`). Before any valid viewport height arrives, the rail falls back to `270 px` (designed px).
  - **Legacy and multi-surface height rule**: sizes to the shown set's rounded content height between `28 px` and `600 px`, bounded by `window.viewport_size()` and `zoom` so the terminal area above the rail keeps at least `200 px` (designed px) after the layout's fixed vertical bars (`70 px` for `tabs` + `status-row` in the standard layout, computed from the live layout tree) and the rail is never clipped at the bottom. On a `640 px` window at zoom `1.0`, the rail caps at `370 px` (`640 - 70 - 200`); on a `900 px` window it reaches the full `600 px` ceiling. The bound recomputes when the window resizes or zoom changes.
  - **Invalid or missing viewport readings**: while `window.viewport_size()` returns no valid positive height (missing, exception, zero, or non-finite), the rail keeps its last valid height bound whole (a zoom or bar size that changes in the same reading waits for the next valid height). If no viewport reading was ever valid, legacy surfaces use the `600 px` ceiling and a two-column surface uses `270 px`.
  - **Very small windows**: for legacy surfaces, when the window is too short to hold both the rail and a `200 px` terminal, the rail takes what is left without overflowing the column and the header unpins. For example, at zoom `1.0` with `70 px` of bars, a `300 px` window caps a legacy rail at `30 px` and leaves `200 px` for the terminal; a `100 px` window leaves `15 px` for the rail, which is less than its `17 px` vertical chrome so unpinning alone cannot make its controls reachable. Making the window taller restores access.
  - Above the effective cap, legacy surfaces scroll vertically (`overflow_y_scroll`); at or below it, everything fits without scrolling.
- Header pinning for legacy surfaces holds only when exactly one non-two-column surface shows: when its root is a `Column` starting with a `Row`, the leading header row (together with any error lines or pending-send banner above the body) stays pinned above the scroll area while that pinned part measures `120 px` or less **and** leaves at least `160 px` of available room under the rail's height cap (`maxLogicalPx - 17 px chrome - headerHeight`, not the measured body height). If it exceeds `120 px`, it unpins for the rest of that surface's lifetime; if the window is too short to leave `160 px` under the cap, the header unpins until the window has room again so every control stays reachable (within the small-window limit above). When two or more surfaces show in the active space, nothing pins and the whole stacked area scrolls together. A hidden block starts no mod copy, so the rail cannot wake itself.
- Reconnects automatically on a real socket close and sends only `Button` actions with their bound context for the pressed surface; changes to a `ChoicePicker` or `TextField` stay local to that surface's data model until a `Button` is pressed.
  - **Unsent input text across redraws**: a value typed into a `TextField` with `@metadata.extensions.walkr_draftKey` (1–128 visible ASCII characters, not variant `number`) is stored in a per-surface draft map (`(surfaceId, walkr_draftKey)`) separate from the producer model and overlaid only onto a key that has exactly one reachable editable `TextField` (counting only the selected child of each `Tabs`) whose bound path neither equals, covers, nor is covered by the path of any other reachable bound `TextField` — including across root `updateDataModel` writes, same-frame `deleteSurface` + `createSurface` replacements, and temporary views (such as pending views) that hide the input — using the same max-length and model-limit checks as typing (an overlay refused by a limit logs one line and drops only that draft). A keyed `TextField` blocked by that rule shows the producer value and is drawn read-only (as `walkr_readOnly`) while its draft stays kept. Because drafts are not written into the producer model, hiding the input (including switching away from its tab) or switching a path to another key (even in split frames) shows the producer value at once. Each surface keeps at most 32 drafts; when a new key would pass 32, one draft is dropped with one log line by picking the oldest edit in this order: (1) no reachable field and no send in flight, (2) no reachable field with a send in flight, (3) reachable but not overlaid (read-only or blocked) and no send in flight, (4) reachable but not overlaid with a send in flight; drafts currently overlaid onto an editable field are never evicted (if all 32 are overlaid, the new draft is refused with one log line). On replacement, focus and selection follow the exact component ID with the same key first (regardless of variant), then the same key. When the overlay or a producer write changes the value at a focused editor's path, the editor updates to the new value (keeping its selection only when the text is unchanged). An input without `walkr_draftKey` is not kept in the draft map. A draft is dropped on a `deleteSurface` without a same-frame `createSurface`, on a reconnect, on a non-root `updateDataModel` whose path covers or is covered by its current or last bound path (also while the field is hidden), or when a `Button` action carrying its bound path succeeds with the draft text of that edit (clearing rebuilds the overlay and syncs editors immediately without waiting for a new frame; while that send is in flight, incoming model writes do not overlay it; if the send fails, it becomes unsent again; a newer edit survives).
  - Unsent picks and typed text are lost on **Reconnect**, on **Connect anyway**, on a real close of the socket, and on a hot reload of the mod.
- **Pending sends, Reconnect, and Connect anyway**:
  - The rail never drops surfaces, picks, or typed text on silence; no timer ever closes a connection or clears what you see.
  - After a `Button` action is written for a surface, the rail shows a short sending line (`Sending answer…`) for that surface until the first frame for that surface arrives. A frame for another surface does not end this surface's state.
  - That first frame is only the point where the rail stops waiting: any accepted update or delete of that surface ends the state, and the rail matches no receipt of the action. It is not proof of delivery; after it arrives, the producer's own status line is the state. The local `Sent <name> at <time> UTC.` note under the button proves only that the action was written to the socket, not that the producer delivered it.
  - While a surface is waiting for that first frame, pressing any button on that surface again sends nothing and explains why (in the status banner and under the button) until a frame for that surface arrives (which clears both the banner and the blocked-press note under the button) or you press **Reconnect**. Other surfaces remain usable. Once that frame arrives, the rail allows button presses again; any rule against a second press while a send is still running belongs to the producer.
  - After `30 s` without a frame for that surface, the line changes to `No answer from the producer yet.` with a **Reconnect** button.
  - **Reconnect** acts only for the pending state and connection that drew it (a stale click after a frame clears the pending state or after the connection is replaced does nothing). When accepted, it drops all surfaces, collapses the rail, stops the current link unconditionally, waits for positive confirmation that the old socket closed, and opens a fresh connection.
  - If an old socket's close cannot be confirmed (after **Reconnect**, a socket failure, or a hot reload), the rail refuses to open a second socket automatically and stays open showing one plain line explaining why together with a **Connect anyway** button. Without pressing **Connect anyway**, no timer and no reload opens a second socket. Pressing **Connect anyway** forgets the unretired handle for this block and opens one new connection (a second press while a dial is already running does nothing). **Risk**: if the old socket is in fact still open, two sockets can exist until the old one ends.
  - **Known limit**: a silently dead connection or stale SSH forward only becomes visible after a button press (after `30 s` without a reply), because the host answers WebSocket pings itself and does not expose pings or pongs to mods.
- On hot reload, the replacement view claims the block's registry slot immediately and waits for positive confirmation that the previous link closed (bounded by its live deadline) before dialing. The same wait for a confirmed close now also holds after a live `layout.switch`.
- A stop of a view (its close, a hot reload, or a refused reload) ends the view's own run of the link (`Rail.runLink`) at once, so that task does not stay suspended with its reconnect closure. Herdr's script engine can crash when such a task stays suspended (the change needs to be in the old copy: the first reload from an older version still has the old behavior).
- The read of an open connection (`Link.run`) can still wait after that stop. A close of the view (a live `layout.switch` or the window's close) waits for that read to end after the socket's close is confirmed. The host stops waiting for a view's close after a short deadline. A hot reload does not call the old view's `close()`.
- **Click to focus the first text input**: a press on an empty place of the `left` column of a two-column surface (of the whole drawn surface when its tree does not have the two-column shape, or of the drawn body of a legacy one-column surface) puts the keyboard focus and the text cursor into the first live editor that the area draws, in drawing order. A read-only `TextField` has no editor, and the `TextField` child of a `check` button is not drawn, so both are skipped. A press on a control (a button, a text field, a checkbox, a choice option, a slider, a star, a tab or a scrollbar) does what it did before: the rule leaves it alone and stops nothing, so the focus goes where it went without the rule. With no live editor in the area, a press does nothing new; a press on a draw that a later frame or input changed focuses nothing. The rule never takes the focus by itself: not on a new frame, a space switch or a reload.
- Mod-level keyboard commands (`focusable`, `nextCommand`) are not enabled in this version.

## Cards of closed coordinators

When a coordinator hands its work to a new pane, its terminal ends, but the producer can keep its surface. The rail marks such a card when it can prove the end, and lets you hide it.

- How the rail proves the end: herdr-core numbers the terminals of a machine with one counter and never gives a number again. Within one ID length, a later number sorts later in the core's alphabet (`0123456789bcdfghjkmnpqrstvwxyz`), and the core sends the terminals of a machine to Herdr on one ordered stream, in the order it made them or in text order. So when a live terminal of the same machine has a later ID of the same length, the coordinator's terminal came to Herdr before it or with it. When it is not in the live list, it ended.
- The rail marks a card as closed only when all of these hold:
  - The surface ID is `owner-tasks:<id>`, and `<id>` is a terminal ID as the core makes it: `t`, then `1` to `9`, then symbols of that alphabet.
  - `props.machine` is absent, empty, or a valid machine name. An invalid name (for example one with a space at its end) gives "not known", not this computer.
  - `machines()` lists that machine (this computer when `props.machine` is absent) with layout `ready`.
  - No live terminal in `terminals()` has the address (`<machine>/<id>`, or `<id>` on this computer).
  - A live terminal of the same machine has an ID of the same length that sorts later.
- In every other case the rail cannot tell, and the card shows as before, with no mark and no new control. This includes a terminal that Herdr has not listed yet and a list that is stale after a lost subscription: such a terminal sorts after each listed terminal of its length.
- The cost of the length rule: at a length boundary the rail cannot tell. For example, `t9` with only `t10` live gives no mark, because `t10` sorts before `t9` as text and Herdr can receive the terminals of a machine in text order.
- A marked card follows the space rule: a card whose pane is still in a space shows only there, and any other card shows in every space. Above it, the rail draws one line, `The pane of this coordinator is closed.`, with a **Dismiss** button. The line counts in the rail's height.
- The buttons of a marked card still send their actions. The producer decides what to do with them.
- **Dismiss** hides that card in this rail. It sends nothing to the producer and changes no other card. When it was the only card in the space, the rail collapses to `0 px`.
  - The dismissal is kept for that surface ID in this view only, across space switches.
  - After a new connection of the socket, the producer sends the same card again. It stays hidden while its terminal stays closed, or while the rail cannot tell.
  - It ends when the rail sees a live terminal with that address again, also while the socket is down: the card shows again, because a question of a live coordinator is never hidden.
  - It ends when a frame of the producer deletes the surface (`deleteSurface`), also when the same frame creates it again: the new surface shows.
- **Limits**:
  - The dismissal is kept only in the memory of the rail's view. A restart of the app, a reload of the mod, or a switch to another layout forgets it. The card shows again when the producer sends it to a space where it shows, and it has the mark only when the rail proves the end again.
  - After a gap of the socket, a new question under the same surface ID cannot be told from a replay of the old one: it stays hidden while the terminal stays closed. A delete during the gap is not seen.
  - The rail cannot tell why a terminal ended: a handoff, a pane closed by hand, and a finished program look the same.
  - Removing the surface of a closed coordinator is the producer's work (`tenant-pi`). **Dismiss** only hides it in this rail.

## Two-column layout contract

A surface opts into the two-column form using standard A2UI v1.0 components (`Text`, `Row`, `Column`, `Button`, `TextField`) and extension keys in `@metadata.extensions`:

- **Component IDs and exact shape**:
  - `root` (`Column`): carries `"@metadata": { "extensions": { "owner_rail_layout": "two-column" } }`. All children of `root` before `body` (such as `header` and optional `status_line`) stay fixed at the top when there is room. `header` may omit `btn_send` while the coordinator is working (locked state with a `status_line`), and the mod does not depend on any child ID of `header`.
  - `body` (`Row`, must be the last child of `root`): must have exactly two children in order, `left` (`Column`, the focused row with side-by-side answer buttons in `answers` and the `focused_other` text field; in the stacked form each unanswered row in `left` has its own answer `Row` `answers_<label>`, and a `Row` with the id `answers` or the prefix `answers_` wraps its buttons) then `right` (`Column`, the list of open owner rows), both resolved `Column` nodes. Any other shape (an extra child under `body`, a child under `root` after `body`, or a missing/non-`Column` side) uses the whole-tree fallback in one scroll area so no control is dropped.
- **Role extensions**:
  - `owner_rail_role: "check"` with `owner_rail_checked: true | false` on a `Button`: drawn as a `24 × 24` check box; clicking sends its `Button` action as usual.
  - `owner_rail_role: "row-text"` on a `Button`: drawn as a flexible row button clamped to at most two lines (`line_height("16px")`, `max_h(32)`); clicking sends its `Button` action as usual.
  - `owner_rail_focused: true` on a `Row`: highlighted as the row in focus. Caption `Text` children with non-empty text in a task row render as a shrinking answer chip.
- **Sizing, low rail, and narrow width**:
  - Single-surface scope: the `30%` height rule and two independent scroll panels hold only when a single two-column surface shows.
  - Height: `30%` of the terminal column height at the current `zoom`, keeping at least `200 px` (designed px) for the terminal whenever the column is taller than `200 px`, and `0 px` when no surface shows or when the column is `200 px` or less (at `0 px` nothing shows in the rail; make the window taller to restore access).
  - Low rail: when the available body height after outer chrome (`17 px`) and the measured top height (`measured / zoom`) is below `120 px` (wide) or `150 px` (narrow), the whole surface (top and both panels) draws in one scroll area so `Close` and every control stay reachable. Header rows wrap so `Close` is not pushed out of a narrow rail.
  - Narrow width: below `760 px` (designed px, measured rail width divided by `settings().zoom`), `left` stacks above `right`, with `left` taking its content height up to `60%` of the available body height and `right` taking the rest (when the low-rail rule selects one scroll area, that rule wins); at `760 px` and above, `left` and `right` split 50/50.
  - No `+N more` overflow counter is drawn because `gpui-kit` exposes no scroll-offset getter on `ScrollHandle` or `on_size_change` to track how many rows remain below the visible scroll window; both panes paint a vertical scrollbar when content overflows.

## Producer contract (`tenant-pi`)

**Single-user machine only.** The producer port on the loopback address has no authentication. Another local process that takes the port first can show a false card and read the typed answer.

- One A2UI v1.0 WebSocket server listening on loopback port `18766` (default URL `ws://127.0.0.1:18766/a2ui`). With `props.sources`, each producer listens on its own port.
- Sends one surface per coordinator terminal with surface ID `owner-tasks:<terminal>` (bare terminal ID on the producer's machine; legacy `owner-tasks` with no colon still works and shows in every space). Each surface has its own `createSurface`, updates, and `deleteSurface`.
- Card widths come from `weight`, and the producer owns focus by redrawing that surface with updated weights when a focus `Button` action arrives.
- Receives `Button` actions (`{ version: "1.0", action: { name, surfaceId, sourceComponentId, timestamp, context } }`) with the bound values of the pressed surface unchanged; deletes only that surface (`deleteSurface`) on send, close, or drop.

## Reaching a producer on another computer

Keep the producer bound to loopback on the remote machine, forward port `18766` over SSH from this machine, and set `machine` in the layout block's `props` to that machine's name in Herdr:

```sh
ssh -N -L 18766:127.0.0.1:18766 server-1
```

Example two-slot right-rail setup (keep `owner-rail` in `work-main` under `main` with `address`, `place: "right"`, and optional `machine`, and add the connection-free `owner-rail-right` display block at the end of `right-panels`; to keep the bottom strip under the terminal, omit `"place"` and the right-rail display block):

```json
{
  "id": "owner-rail",
  "type": "block",
  "size": { "px": 0 },
  "content": {
    "mod": "owner-rail",
    "props": {
      "address": "ws://127.0.0.1:18766/a2ui",
      "block": "owner-rail",
      "place": "right",
      "machine": "server-1"
    }
  }
}
```

And at the end of `right-panels.children` inside `right`:

```json
{
  "id": "owner-rail-right",
  "type": "block",
  "size": { "px": 0 },
  "content": {
    "mod": "owner-rail",
    "props": {
      "role": "display",
      "block": "owner-rail-right",
      "host": "owner-rail"
    }
  }
}
```

Omit `"machine"` when the producer serves terminals on this computer.

## Two producers (`props.sources`)

One rail can show the cards of two to four producers, with one connection to each. Example: the producer of this computer and the producer of another machine behind an SSH forward.

```json
"props": {
  "block": "owner-rail",
  "place": "right",
  "sources": [
    { "address": "ws://127.0.0.1:18767/a2ui" },
    { "address": "ws://127.0.0.1:18766/a2ui", "machine": "server-1" }
  ]
}
```

- **Ports**: the SSH forward holds `18766`, the default port of the producer on the other machine. While it holds `18766`, the producer of this computer cannot bind that port, so it runs on `18767`: put `"port": 18767` in `~/.config/owner-popup/settings.json` of this computer (the Stop hook of `tenant-pi` passes it to the producer as `--port`).
- **The prop**: `sources` replaces `address` and `machine`. Each source has an `address` (the same loopback guard, with no default) and an optional `machine`: absent, `null` or `""` is this computer. Two sources never share an address or a machine, and at most one source is this computer. One source works as `address` and `machine` do.
- **A refused prop**: `address` or `machine` beside `sources`, an empty list, more than four sources, or a bad entry refuses the whole prop. Then the rail opens no socket and shows nothing, as with a refused `address`.
- **The terminal of a card**: a card `owner-tasks:<id>` of a source with no `machine` belongs to the local terminal `<id>`. A card of a source with `machine` belongs to `<machine>/<id>`. The space rule, the closed rule, **Dismiss** and the height from the screen read that address.
- **Cards with the same ID stay apart**: two producers can send the same surface ID. Inside the rail, the ID of each card names its source (`_:<surface ID>` for this computer, `<machine>:<surface ID>` for another machine). A delete or an update from one producer changes only its own card.
- **Which producer answers which card**: each `Button` action goes back only on the socket of the producer that sent the card, with the surface ID of that producer. It never goes to another producer. While the socket of that source is closed, the press sends nothing.
- **One socket closes**: when the socket of one source closes and another stays open, the rail drops only the cards of the closed source, with their picks, typed text and pending sends. The producer sends them again when its socket opens again. Dismissals stay, as they stay across a reconnect. When no socket is open, the rail collapses as with one producer.
- **Reconnect and Connect anyway** act on all sources: they close each socket and open each again. When the close of one socket cannot be confirmed, that source opens no new socket and the other sources close too. When no socket is open, the rail shows the line with **Connect anyway**.
- **Limits**: the rail holds at most 8 surfaces times the number of sources, in one pool for all sources: 16 with two sources. One source can take more than 8 of them, and so leave fewer for the other sources. A new surface past the pool is refused with an error line. The ID inside the rail (`<machine>:<surface ID>`) must stay within the 64 characters of an A2UI ID; a longer one is refused with an error line.

## Shared files

`a2ui-core.js`, `paths.js`, `tree.js`, `draw.js`, `surfaces.js`, `controls.js` and `transport.js` are the shared A2UI library files that `owner-rail` imports from `mods-local/_lib/a2ui/` (`../_lib/a2ui/<file>.js`).

## Install

Linux and macOS are supported. Windows is not supported.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/`, the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`.
The two right-rail panels `todo-panel` and `timeline-panel` come without a flag when a
layout template needs them and their folder is missing. Otherwise, and for each later
update, they need `--with-todo-panel` or `--with-timeline-panel`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.

1. Check the installed mod with an isolated app home:
   ```sh
   HERDR_APP_HOME=$(mktemp -d) herdr-app check ~/.config/herdr-app/mods/owner-rail
   ```
2. Compare your live layout file under `~/.config/herdr-app/layouts/` with its snapshot before replacing it, so no personal edits are lost.
3. For a personal layout that already has `owner-rail` in `work-main.children` with `"place": "right"`, keep that block untouched (including its `"machine"` and `"address"` props, or its `"sources"`) and append the `owner-rail-right` display block above to the end of `right-panels.children` (after any opt-in panels). Without `owner-rail-right`, the host falls back to drawing under the terminal.

## Tests

```sh
node --test mods-local/owner-rail/test/*.test.js
```
