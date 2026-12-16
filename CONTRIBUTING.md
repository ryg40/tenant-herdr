# Contributing

> **Fork notice.** This repository is a fork. Bugs of the fork and of its local mods (`mods-local`, `layouts-local`, `scripts` of the fork) go to the [issues of the fork](https://github.com/ryg40/tenant-herdr/issues). Report a security flaw of the fork through its [private vulnerability reporting](https://github.com/ryg40/tenant-herdr/security/advisories/new). A flaw in upstream code goes to upstream, as [SECURITY.md](SECURITY.md) says.

Herdr is built to be changed by your agent. If what you want can be done with a mod or a layout, build it, there is no need to wait for us.

Issues that ask for a custom mod, or for a feature a mod can already do, get closed.

The same goes for pull requests: the layouts and mods Herdr ships take fixes only. Build the features you want as your own mod.

Please open an issue for:
- bugs in Herdr itself or in the layouts and mods it ships with;
- things a mod cannot do yet (a missing API, an event, a setting).

Show what you built in [Discord](https://discord.gg/PsgRfzmUDg) or share it as a layout ([GitHub topic `herdr-layout`](https://github.com/topics/herdr-layout), see [herdr.dev/layouts](https://herdr.dev/layouts)).

## Code contributions

Discuss bigger changes in an issue first. Keep PRs small and focused.

See [build from source](README.md#build-from-source) for setup. Run `just build` and `just check` (or `cargo test --locked`). On Linux, test UI changes with `scripts/sandbox up`, `scripts/sandbox shot` and `scripts/sandbox down`; it uses its own app home, core and display. Don't test against someone else's running app or core.

Keep OS-specific code only where the OS really differs. Keep small quirks near their use; put larger differences behind one small module per concern. Test Windows and macOS changes on those systems.

The mod API (`gpui-kit.d.ts` and `defaults/herdr.d.ts`) is locked in `api/` and `api/released/`. After adding to it, run `just api-update` so the additions appear in your PR diff; breaking changes fail CI and need Can's OK (`just api-bless`).

When dependencies or bundled assets change, update their licenses and run `just notices`. See [licenses](licenses/README.md).
