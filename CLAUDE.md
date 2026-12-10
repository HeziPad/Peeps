# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Peeps (formerly HeziPeep, before that HeziBoop) is a 100% offline LAN messenger (Tauri 2 + Rust backend, SvelteKit/Svelte 5 UI): peer
discovery across routed subnets, chat, file transfer, voice calls and screen sharing. All
networking and media live in Rust; the web view only draws the UI.

## Commands

Toolchains on the dev machine are in the home dir and not on PATH in non-interactive shells:
`export PATH="$HOME/.local/node/bin:$HOME/.cargo/bin:$PATH"`. The network is slow; for cargo
downloads use `CARGO_NET_RETRY=10 CARGO_HTTP_TIMEOUT=120`.

```sh
npm run check                                   # svelte-check / TypeScript (no linter configured; no clippy installed)
npm run build                                   # UI into build/ — required before `cargo test` (generate_context! embeds it)
npm run tauri build -- --debug --no-bundle      # debug app -> src-tauri/target/debug/peeps
npm run tauri build -- --bundles deb            # release .deb (built here; CI builds only the Windows nsis installers)
cd src-tauri && cargo test                      # all Rust tests (~6 s)
cd src-tauri && cargo test node::tests::voice   # single test or module by name filter
cargo test real_devices -- --ignored --nocapture         # real mic/speakers
cargo test real_screen_capture -- --ignored --nocapture  # real portal capture; user must pick in GNOME dialog
cargo test bench_1080p -- --ignored --nocapture          # H.264 encode speed
PEEPS_SOAK_SECS=300 cargo test soak -- --ignored --nocapture  # memory soak (call+share+chat)
PEEPS_KBPS=0 PEEPS_TEST_LINK_MBPS=25 cargo test scene_cut_share -- --ignored --nocapture  # 1080p scene cuts: longest viewer freeze (link limit optional)
```

Two independent copies on one machine: `PEEPS_PROFILE=a …/peeps & PEEPS_PROFILE=b …/peeps &`
(separate identity/db/settings under `profiles/<name>`, downloads to `Downloads/Peeps (<name>)`).
Calling between two local copies causes speaker→mic feedback; use headphones.

Windows can't be built here (no MSVC/lld). Windows compile + tests run only in GitHub Actions
(`.github/workflows/build.yml`, **Windows only**: Linux .deb is built here, macOS never unless the
user asks explicitly). CI runs **only** for pushed `v*` tags (and
manual runs), and every such run publishes a release; pushes to master don't build (free plan,
saving CI minutes). Never push a tag or start a run unless the user asks for a new release. Keep
only the last 3 releases (`gh release delete <tag> -y`; never delete tags — they mark release commits):
`gh run list`, `gh run watch <id> --exit-status`, `gh run view <id> --log-failed`.

`nasm` must be installed or openh264 silently builds without SIMD (much slower encoding).

## Verifying the running app

Tests and logs are not enough: two bugs shipped that only showed in the real window. After
building, launch under gdb (ptrace_scope=1, so gdb must start the process) and confirm the UI
thread is idle in GTK's loop:

```sh
PEEPS_PROFILE=b timeout -s INT 15 gdb -q -batch -ex run -ex "thread 1" -ex "bt 6" --args src-tauri/target/debug/peeps
# thread 1 should be in poll / g_main_context_iteration, not in peeps_lib code
```

## Rules learned the hard way

- **Every `#[tauri::command]` must be `async`.** Sync commands run on the GTK/UI thread, which has
  no tokio runtime: `tokio::spawn` there panics and aborts the whole app, and any blocking freezes
  the window. Backend code calls `tokio::spawn` freely and assumes it's on the runtime.
- **Never lock the same `Mutex` twice in one statement** (e.g. two `x.lock().unwrap()` in one struct
  literal) — temporaries live to the end of the statement, so it deadlocks. Copy out first.
- **UI state merges must not move items backwards.** Events from Rust can arrive before the reply
  to the command that created the item; use `mergeMessage` / `mergeTransfer` in `src/lib/api.ts`.
- **Never `select!` over a quinn `read_exact`/`read_head` together with other work** — those reads
  aren't cancel-safe and the stream loses sync. Put writers in their own task (see `screen.rs`).
- Every network wait needs a bound (dial/RPC/open-stream/header/idle timeouts exist); queues between
  network and CPU work must be bounded (`screen.rs` decode queue skips to the next keyframe).
- `node.rs` tests use fake media (`FakeAudio`, `capture::FakeSource`) and run inside tokio, so they
  cannot catch UI-thread or real-device problems.

## Architecture

`src-tauri/src/node.rs` wires everything: `Node::start(Config, Identity, Store, Settings,
download_dir, Media { audio, screen }, Events)`. `Media` injects platform backends (real:
`devices::CpalBackend`, `capture::SystemSource`); `Events` are callbacks that `lib.rs` turns into
Tauri events (`peers-changed`, `chat-message`, `transfer`, `call`, `screen`). `lib.rs` holds
`AppState`, all commands and window creation (windows are created in code,
not `tauri.conf.json`, and only after `AppState` is managed, because the page calls commands on load).

**Layers**
- `discovery.rs` (UDP, plain JSON with `PPS1` magic, `protocol.rs`): each copy binds the first free
  port in 45454–45457 and beacons to all of them via multicast 239.255.42.99, subnet broadcast and
  127.0.0.1. Also IP-range probes (`ranges.rs`), gossip (`PeersReq`/`Peers`), manual peers.
  Discovery data is unauthenticated; identity is enforced later by TLS.
  NAT/hotspot clients are not supported (decided 2026-11-27: no hotspots in real use): a Hello
  through NAT is recorded at the NAT host's address, so peers on both sides see each other offline.
- `relay.rs` (decided 2026-12-02, for isolated VLANs that all reach one Windows PC): setting `relay`
  on that PC gives each computer X that Hellos it directly two ports from UDP 45500–45999, `D_X`
  (discovery) and `Q_X` (QUIC). A packet on `Q_B` from A's real QUIC address goes to B **from
  `Q_A`** (TURN-like, no wrapping: QUIC/TLS end to end, nothing else changes); on `D_X` only Hellos
  pass, with ports rewritten to the sender's relay ports. The relay answers `PeersReq` with
  `<its IP toward the asker>:D_B` for peers not on one of its subnets together with the asker
  (`relay_all` in tests). Beacons carry `PeerInfo.relay`; a peer at a relay's IP on another port is
  `Via::Relay`, and a relayed address never replaces a direct one heard in the last 15 s. Old clients
  work through a new relay. Gossip about a known-but-offline peer is now followed up.
- `transport.rs` + `tls.rs`: QUIC (quinn) on first free port 45460–45463 (socket bound via socket2
  with 8 MB buffers: Windows' ~64 KB default overflowed on video bursts), one connection per peer
  (duplicate dials resolved: the connection dialed by the smaller device id wins). Mutual TLS with
  self-signed Ed25519 certs; device id = first 8 bytes of SHA-256 of the public key; the full key is
  pinned in SQLite on first contact (TOFU). Three channels on a connection:
  - RPC: bi-stream, kind byte `1`, JSON `Request`/`Response` enums, dispatched synchronously in
    `node.rs` (handlers must not block).
  - Raw streams: kind byte then a custom protocol — `KIND_FILE = 2` (`files.rs`), `KIND_SCREEN = 3`
    (`screen.rs`), registered as `StreamHandler`s in `node.rs`.
  - Datagrams: voice `[1][call tag u32][seq u32][opus]` (+ keepalive `[2][tag]`), and a screen
    share's sound `[3][share tag u32][seq u32][stereo opus]` (routed in `node.rs`; old versions drop 3).
  Adding a feature = new `Request` variants and/or a new stream kind + handler registration in `node.rs`.
- `store.rs`: SQLite (`known_peers`, `messages`, `transfers`); state changes go through
  conditional `transition(from → to)` so concurrent tasks can't overwrite final states.

**Features**
- `chat.rs`: store first, deliver over RPC, outbox retry loop; receiver dedupes by `(peer_id, id)`.
- `group.rs`: member lists merge entry by entry (newest `ts` wins); any member adds or removes
  people; someone out can't re-add themselves (`member_per_us`). Messages are Ed25519-signed by the
  author (device id = hash of the key, so self-certifying) and relayed: per shared group, peers
  compare a digest of signed ids in the window `max(now−30 d, member.history_from)` (`GroupHave` →
  `Ok`/`Have{ids}`) and push what's missing (`GroupMessages`); relayed delivery clears the sender's
  outbox. A peer answering "unknown group" gets the group resent (`reset_sent_rev`). Old peers get
  plain `GroupChat`.
- `identity.rs`: backup/restore of the identity (plain JSON, no password — user's choice). The
  uninstaller asks before "Delete the application data" (it changes the identity).
- `update.rs`: LAN updates. Only installers signed with the release key (`src-tauri/update.pub`;
  private key in the GitHub secret `TAURI_SIGNING_PRIVATE_KEY`, signed in CI with
  `tauri signer sign`) are kept/shared/installed; the version comes from the signed file name.
  Beacons carry `update`; peers fetch newer ones over `KIND_UPDATE = 4`. Windows installs with
  `setup.exe /P /R` (passive + restart) via `cmd /C start` so UAC appears. Test fixtures in
  `src/update_fixtures/` are signed with a throwaway test key.
- `files.rs`: sender offers via RPC; **receiver pulls** a `KIND_FILE` stream with `{id, offset}` from
  its `.part` file size (that is how resume works); 1-byte ack after rename; cancel via RPC plus
  QUIC stop/reset codes (1 canceled, 2 unavailable, 3 unknown).
- Voice: `audio.rs` is a device-independent `Engine` (mono 48 kHz; sonora AEC/NS/AGC on 10 ms
  frames → Opus 20 ms; adaptive jitter buffer with FEC/PLC). `devices.rs` adapts cpal devices on a
  dedicated thread (cpal streams aren't `Send` everywhere). `voice.rs` is the call state machine
  (CallInvite/Answer/End RPCs, 30 s ring timeout). Up to three calls at once: `active` (owns the
  sound devices), `held` and `waiting` (ringing); `CallHold` tells the others to stop sending audio,
  and the held call resumes when the active one ends. Liveness is a 1 s keepalive datagram
  (`[2][tag]`), not audio, so a PC without a microphone can listen; 10 s without anything = gone.
  Group calls ring each member once (`dismissed`); `CallRing` re-rings on purpose. Every ended call
  goes into `call_log` (shown in chats; missed = unread). Settings `invisible` (beacons carry
  `hidden`, peer stays reachable but shows offline) and `do_not_disturb` (UI-only: no ring/flash).
- Screen: `capture.rs` → latest frame in a `tokio::sync::watch` (old frames dropped); frames wider
  than `video::MAX_WIDTH` are halved while copying out of the capture buffer (`RawFrame::from_mapped`;
  copying 4K and halving later capped capture at ~35 fps). Linux = own
  xdg-desktop-portal (ashpd) + PipeWire implementation (`scap` was rejected: panics on cancel and
  its pipewire version conflicts); Windows = `windows-capture` with the system picker, stopped by
  posting `WM_QUIT` to the capture thread; macOS unsupported. `video.rs` does BGRx→I420 (BT.601
  limited, row bands on a small rayon pool of ≤4 threads) + openh264 in **camera** usage mode with
  one slice per thread (≤4). The crate forces a single slice, so `VideoEncoder::new` encodes one dummy
  frame and then switches to `SM_FIXEDSLCNUM_SLICE` via `raw_api().set_option`. Screen-content mode
  was rejected: single-threaded, ~2× slower, and blurrier text (PSNR ~38 vs ~52 dB); on an i5-4690
  it capped shares at ~20 fps. No GPU encoders (the user's work PCs have none).
  `ShareMode` sharp (30 fps) / smooth (60 fps) and the bitrate limit (setting `screen_bitrate_kbps`:
  0 = auto ≈5 Mbit/s at 1080p, `u32::MAX` = no limit, which is really a 100 Mbit/s target) can both
  change mid-share from the sharing bar (a new encoder, so a keyframe). Real timestamps + frame
  skipping keep motion within the limit. Stats lines: sharing bar (`share_stats`) and viewer
  (`watch_stats` + its own fetch time). `bench_1080p` prints ms, fps, Mbit/s and PSNR per mode and
  bitrate; run it under `taskset -c 0-3` to mimic a 4-core office PC. `screen.rs`: viewer opens `KIND_SCREEN`; sharer encodes a frame only after
  the previous write finished (backpressure lowers fps instead of adding latency) and, for viewers
  whose header says `acks` (0.3.4+), until they have at most `MAX_UNDECODED` frames not yet decoded:
  viewers send `FRAME_DONE` (byte 2) per finished frame (old sharers ignore it). A window that decodes
  itself reports its backlog with each `screen_packets` poll, and acks are derived from it (backlog, not
  counts, so they can't drift). In a group, a viewer behind for `SLOW_VIEWER` (2 s) stops pacing until
  it keeps up for 2 s, so one weak PC can't slow everyone. Before this, a slow decoder fell behind,
  skipped to a keyframe and froze ~1 s every ~2 s. Viewers ping
  every 4 s to drop shares whose sharer vanished. Pacing keeps a fixed grid of frame times (a frame up to ¼ period
  early goes at once). Waiting 1/fps from the previous encode let timer overshoot pile up: one
  skipped capture ~every second at 60 Hz (a hiccup), ~56 fps from 75/144 Hz screens. On Windows the encoder
  holds `timeBeginPeriod(1)` while sharing, because 15.6 ms timer ticks wreck 60 fps sleeps.
  The viewer window (`src/routes/viewer`) prefers decoding itself with WebCodecs
  (`set_watch_packets` + polling `screen_packets`: `[seq u32][flags u8][len u32][H.264]` each, bounded
  queue that restarts at a keyframe) and draws on a 2D canvas (4 ms without a GPU; a WebGL upload of
  a VideoFrame took 29 ms), one decoded picture per `requestAnimationFrame` from a queue of ≤2
  (drawing on decoder output lost frames that arrived close together: stutter). Fallback, also after 3 decoder errors or 3 s of no output: polling
  `screen_frame` (decoded in Rust, raw `[seq,w,h u32 LE][Y][U][V]`, WebGL2). That raw path costs ~50 ms
  per 1920×1200 frame through WebView2's IPC, which capped viewers at ~18 fps. Headless Chrome
  (`--disable-gpu`) decodes our stream: `dump_packets` test writes one.

- Share sound (`sound.rs`, optional, off by default, toggled on the sharing bar): everything the
  sharer's PC plays (the user chose that over excluding Peeps's own sounds, so a call's voices
  are included). Windows = cpal opening the default output device as an input stream (WASAPI
  loopback); Linux = PipeWire stream with `stream.capture.sink=true`. Stereo Opus 128 kbit/s, 20 ms,
  sent to each watcher (`Shared.watchers`) only while on and watched. Viewer: `Player` (reuses
  `audio::JitterBuffer`) on a cpal output stream for the Settings speaker, opened on the first
  packet and closed after 3 s without packets. Volume/mute in the viewer window. `SoundBackend` is
  injected via `Media.sound` (`FakeSound` in tests). Calls: you can mute a person for yourself
  (`Engine::set_silenced`; they are still decoded so they stay in step).
- Recording (`record.rs`, decided 2026-12-02): only the **sharer** records their own share (Record
  button on the sharing bar) into the `recordings_dir` setting (empty = Videos/Peeps). No second
  encode: `encode_loop` hands each H.264 frame to the recorder (and keeps encoding with no viewers
  while recording); a full recorder queue skips to the next keyframe. Sound = PC sound (captured
  while recording even if the share's sound switch is off; the switch only decides what viewers hear)
  + the active call's processed mic (`audio::MicTap`, owned by `Voice`, given to every `Engine`),
  mixed on a fixed 20 ms clock 60 ms late (WASAPI loopback is silent when nothing plays) → stereo Opus.
  Own fragmented-MP4 muxer (avc1 + Opus/dOps, ~1 s `moof`s so a crash keeps what was written; a
  clean stop adds `mfra` and patches the `mvhd`/`mehd` duration). A new picture size → `… (part 2).mp4`.
  Viewers see a badge: `ScreenRecording {id,on}` RPC + `ScreenOffer.recording` (old versions ignore).
  A finished file is the `recording` event; the UI's bar offers Play / Show in folder / Send (normal
  file transfer). The file name (local time) comes from the page. Checked playable in GStreamer and
  Chrome (`recording_sample` test writes one).
- Remote control (`control.rs` + `screen/remote.rs`, Windows sharers only; decided 2026-11-30): a
  viewer asks (`ControlRequest` → sharer's Allow/Deny → `ControlAnswer`) or the sharer offers
  (`ControlOffer` → viewer's `ControlAnswer`); one controller per share; `ControlEnd` from either
  side, the controller's last watcher stream closing, or the share ending stops it. Shares
  advertise it with `ScreenOffer.control` (only when the capture `Target` is known). Input goes on
  `KIND_CONTROL = 5` (`[len u16][json InputEvent]`, accepted only from the current controller;
  sharer replies byte 1/0 = paused/going). Positions are fractions of the picture; keys are
  `KeyboardEvent.code` → scan codes, so the sharer's layout applies. Windows: `SendInput` on its own
  thread (Per-Monitor-V2 DPI), held keys/buttons released when the session drops; low-level hooks
  pause remote input for 1 s after the sharer's own (non-injected) input ("local wins"). The
  picker gives no HWND/HMONITOR, so `capture::find_target` matches its item against an item made
  per monitor/window (name + size); ambiguous = no control. Can't reach elevated windows (UIPI).
  `PEEPS_FAKE_CONTROL=1` on Linux logs input instead (`LogInput`) to try the flow locally;
  `FakeInput` in tests. Windows-only code can be type-checked here with a scratch crate that
  `#[path]`-includes `control.rs`/`capture.rs` and `cargo check --target x86_64-pc-windows-gnu`
  (target installed 2026-11-30).
- Versions: the window title has ours; beacons carry `PeerInfo.version`, shown in chat headers and
  group member lists (highlighted when older; hidden for invisible peers).
- Profile (`profile.rs`, 2026-12-03; part 1 of a 4-phase UX plan: profile → notifications/tray/
  presence → richer chat → sounds/Peep/group pictures; **every new behaviour gets its own on/off
  switch in Settings**, the user's request). Settings `color` (`""` = picked from the id by
  `colorOf` in `api.ts`), `avatar` (`""` initials, `b:<id>` one of the 90 chick pictures listed in `src/lib/avatars.ts`
  (`static/avatars/<id>.webp`, 128 px, ≤4 KB, cut from one sheet on 2026-12-04 with the area outside
  each circle filled with its own background, so they also fill a group's rounded square; an unknown
  `b:` key, e.g. the old drawn `b:cat`, shows initials),
  `c:<first 16 bytes of SHA-256, hex>` a photo), `onboarded`, `theme`, `accent_from_color`,
  `show_pictures`. Beacons carry only `color`/`avatar` keys; photos (≤128 KB, cropped to a 256 px
  JPEG in the page) are fetched once with `GetAvatar` → `Response::Avatar`, hash-checked and cached
  in `<data>/avatars/` (old peers answer "unknown request" → initials). `known_peers` keeps name and
  looks for offline peers (`update_looks` on every discovery change). The welcome window
  (`Welcome.svelte`) shows while `!onboarded` (existing users see it once too). Every picture is
  `Avatar.svelte`, given only an id: looks come from `looks.svelte.ts`, filled by `+page.svelte`.
  Theme = `data-theme`/`data-scheme` (resolved light/dark: CSS keys only on scheme)/`data-accent`/
  `data-pattern` on `<html>`. Look (2026-12-03, "Peep"): warm layered surfaces `--side` (sidebar) /
  `--bg` (chat, card inset) / `--panel` (header, composer, incoming bubbles), amber default accent;
  text on an accent fill is `--on-accent`, accent as text is `--accent-strong` (never `#fff` on
  accent: the user's color can be light; `accentFrom` in `api.ts` computes all three). Fonts bundled
  via fontsource in `+layout.ts` (Nunito + Varela Round for Hebrew). `chat_pattern` = SVG tile in
  `--pattern`. Groups are rounded squares, people round: keep that distinction. The Settings form spreads `getSettings()` when
  saving, so fields it doesn't show survive: keep it that way. Settings (2026-12-04) is a game-style
  options screen: section tiles (each lists its form keys → a dot when changed), a fixed bar with
  Revert/**Apply** (Ctrl+S), and `confirmLeave()` (Apply/Discard/Keep editing) that `+page.svelte`'s
  `leaveSettings` awaits before any chat opens or the gear closes Settings.
- Default name (2026-12-04): `Settings::fresh()` (first start only, not `Default`, which runs on every
  load) = the account's full name, else login name (`whoami`; no admin rights), with a 2 s bound, else
  the hostname.
- Sidebar: People / Groups tabs (remembered), each with the number of chats that have unread items;
  both sorted by `last_in` (newest message/file/call *received*; my own messages don't move a chat),
  then online, then name. `last_in` comes from `store.last_incoming()` / `group_activity()`.
- Presence, notifications, tray (phase 2, 2026-12-03). Settings `presence` (`available`/`busy`/
  `away`; old `do_not_disturb` turns into `busy` in `normalized()`; Busy = no ringing, no pop-ups),
  `status_text`, `auto_away` + `away_minutes`, `auto_activity`, `notifications` + `notify_*`,
  `flash_taskbar`, `tray`, `close_to_tray` (default on only on Windows: GNOME without the
  AppIndicator extension has no tray, so closing must quit), `muted_chats`. `presence_loop` in
  `lib.rs` (every 5 s and on `presence_poke`) works out what others see (away after idle, `call`/
  `share` activity) → `disc.set_presence` → beacon `presence`/`status`/`activity`, and the
  `presence` event. `desktop.rs`: Linux = D-Bus directly with zbus 6 (notifications with a
  default action → `open-chat` event; idle time from `org.gnome.Mutter.IdleMonitor`, none
  elsewhere = no auto-away); Windows = `tauri-winrt-notification` toasts under the installer's
  AUMID `com.peeps.app` + `GetLastInputInfo` (type-check it with the scratch-crate trick).
  The **page decides** when to notify (`popUp` in `+page.svelte`: not for the chat on screen,
  muted chats, or Busy) and calls `notify`. `tray.rs`: menu (Open, presence, Invisible, Quit),
  unread badge drawn into the icon (`set_unread`); `apply_settings` keeps tray and page in step
  (`settings-changed` event). `cargo test real_desktop -- --ignored` shows a real notification.
- Richer chat (phase 3, 2026-12-03). Replies (`reply_to`), edits, deletes ("deleted for everyone"),
  emoji reactions, read receipts and typing. `Request::Chat.reply_to`; everything else is
  `Request::ChatEvent{group_id, ev: ChatEv}` (`Edit`/`Delete`/`React`/`Read{ts}`), queued in the
  `events_out` table and sent by the chat outbox loop **after** that peer's pending messages (for a
  group: after that group's outbox to them), so an edit never overtakes its message; an old peer's
  "unknown request" drops the event. Only the author edits/deletes. Group messages stay signed:
  an edit goes to `edit_text` and a delete keeps the signed text hidden, so relaying still verifies;
  group `reply_to`/`mentions` are unsigned extras on `SignedMsg`. `Typing` is fire-and-forget (UI
  shows it 5 s). Receipts off (`send_receipts`) = I don't send them and don't get them either. Pictures
  up to `auto_images_mb` are accepted without asking (`files::is_picture`) and shown in the chat
  (`picture` command → `FileCard`); pasting a picture saves it under `<data>/pasted` and sends it.
  UI: `MessageBubble` (hover actions, links via opener, big emoji, @mention highlight),
  `Composer` (reply/edit bars, ↑ edits my last, @ autocomplete in groups), `EmojiPicker`
  (`emoji.ts`, recent in localStorage), `ChatSearch` (Ctrl+F, SQL LIKE), `QuickSwitcher` (Ctrl+K).
  A mention notifies even in a muted group; the page dedupes notifications per message, because
  edits and reactions re-send the message event.
- Sounds, Peep!, group pictures (phase 4, 2026-12-03). `src/lib/sounds.ts` synthesizes every sound
  with Web Audio (no files): message, sent, call join/leave, Peep, ringtones `chirp`/`classic`/
  `marimba`/`none`; `soundPrefs` mirrors the settings (`sounds`, `sound_volume`, `sound_*`,
  `ringtone`), silent while Busy. Peep = `Request::Peep` (`chat.rs`): one per 10 s per person each
  way, refused with "peeps off" when `accept_peeps` is off (a refusal frees the sender's turn),
  logged in `call_log` with outcome `peep` (a line in the chat); `on_peep` → `peep` event, page
  plays the sound + CSS shake, Rust shakes the window (`shake`, skipped when maximized; GNOME
  Wayland ignores window moves). Group looks: `GroupInfo.color/avatar/looks_ts` (serde-default,
  newest `looks_ts` wins, included in `rev`; old versions drop them, which can't erase them);
  `set_group_looks`; a group photo is fetched from any online member (`avatar_image` with a
  group id), since `Profiles::serve` answers for every cached picture.

- Languages (2026-12-05): English and Hebrew; setting `language` (`system` = the PC's, resolved
  in Rust with `sys-locale` → `system_language` command, so tray and page agree). Page:
  `src/lib/i18n/` — `en.ts` is the source dictionary, `he.ts` is `Record<Key,string>` (a missing
  key fails `npm run check`, which also runs `scripts/check-i18n.mjs`: same `{placeholders}` in
  every language). **No literal UI text**: `t("area.key", {x})`, counts with `tn(base, n)`
  (`_one`/`_two`/`_other` keys), dates/times via `fmtTime`/`fmtDate`/`fmtAgo`; lists with labels
  use getters or `$derived` so they follow a live switch. A sentence with bold values = `Rich`.
  Hebrew is gender-neutral (infinitive/noun buttons, no slash forms) with a maqaf before Latin
  names (`ל־{name}`). Hebrew = `<html dir="rtl">`: **logical CSS only** (`inset-inline-*`,
  `margin-inline-*`, `text-align: start`, `border-end-start-radius`…; a `:global([dir="rtl"])`
  variant for `translateX`/inset shadows, `.flip-rtl` for arrows); user text gets `dir="auto"` or
  `<bdi>`; `size()` wraps in LTR isolates. Rust errors stay **English** (logged, compared, stored,
  sent between peers): show them with `errorText(e)`, and add new user-visible ones to
  `src/lib/i18n/errors.ts` (`{x}` = any value; ending ":" = a detail that is itself translated).
  Rust's own texts (tray, viewer titles, notification, startup error) are in `i18n.rs` (`tr`).
  A new language = a dictionary, entries in `LANGUAGES`/`DICTS`, an arm in `i18n.rs`, and the
  installer's `nsis.languages`. Installer: English + Hebrew with a language selector; the
  delete-data warning in `hooks.nsh` picks its text by `$LANGUAGE` (1037 = Hebrew; file is UTF-8
  with BOM).

**UI** (`src/`): one SvelteKit SPA (adapter-static, `ssr = false`). `src/routes/+page.svelte` is the
main window; `src/lib/api.ts` wraps every command/event and holds shared types and helpers.
Bars never squeeze or wrap (the user's rule, 2026-12-04): a bar is `.fixbar`, and only its `.grow`
part (name/text, cut with "…") may shrink; `fitWindow` in `+page.svelte` measures every `.fixbar` in
`<main>` and sets the window's minimum width to fit the widest. New bars get these classes.
`vite.config.js` has a dev-only middleware that compiles a `.svelte` file before serving its CSS
(WebKitGTK can ask for the CSS first, which left components unstyled in `tauri dev`).

## Data and packaging

- Data dir: `~/.config/com.peeps.app` (Linux) / `%APPDATA%\com.peeps.app`. Renamed HeziPeep → Peeps
  on 2026-12-03 (the user didn't want their own name in it): a **fresh start and a clean break** by
  choice: new identifier, no data migration, and new wire names (discovery magic `PPS1`, ALPN
  `peeps/1`, group-signature tag `PPS-GM1`), so Peeps and HeziPeep don't see each other. Ports are
  unchanged. The installer doesn't uninstall HeziPeep, it only deletes the old HeziPeep/HeziBoop firewall
  rules; old copies can't update to Peeps over the LAN (installer name prefix `Peeps_`). Earlier,
  HeziBoop (`com.heziboop.app`) → HeziPeep on 2026-11-27, also without migration. (A portable mode
  existed briefly and was removed at the user's request — don't reintroduce it.)
- Cargo profiles: dev builds use `opt-level = 1` for this crate and 3 for dependencies so media
  runs in real time in debug; `panic = "abort"` was removed on purpose. Dev debug info is
  `line-tables-only` (deps none) and the lib is `rlib` only (staticlib/cdylib are for mobile):
  `target/` had grown to 236 GB (2026-12-10). Cargo never deletes old hash dirs, so
  `scripts/prune-target.mjs` runs as npm `postbuild` and deletes build/incremental dirs unused for
  7 days, then least recently used ones while `target/` is over 40 GB.
- Windows: static CRT via `src-tauri/.cargo/config.toml`; the NSIS installer is **per-machine**
  (admin) and adds firewall rules in `src-tauri/windows/hooks.nsh`, modelled on BeeBEEP's Inno Setup
  script at the user's request: delete all rules for the exe first (netsh adds duplicates), then
  UDP-in for discovery and connection ports plus an outbound allow, all with `profile=any` —
  Windows labels offline networks and its Mobile Hotspot as Public. v0.2.2 alone was
  current-user without rules; the user rejected that. CI makes two installers: the small default (WebView2
  `downloadBootstrapper`) and, only for `v*` tags and manual runs, `-setup-offline-full.exe` (embeds
  the ~280 MB WebView2 offline installer) via `tauri bundle --config src-tauri/tauri.offline.conf.json`,
  which repackages the already-built exe instead of recompiling. Release (tag) builds run
  `cargo test` first; master pushes don't build at all.
- Firewall ports: UDP 45454–45457 and 45460–45463, plus 45500–45999 for the relay.
