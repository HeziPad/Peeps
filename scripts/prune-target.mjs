// Prunes stale Rust build output in src-tauri/target. Runs after every `npm run build`
// (so before every `tauri build`, and before `cargo test` per CLAUDE.md).
//
// Cargo never deletes old outputs: each version bump, feature set or profile change gets a new
// hash directory (target/<profile>/build/<pkg>/<hash>, target/<profile>/incremental/<crate>-<hash>)
// and the old ones stay forever. That grew target/ to 236 GB by 2026-12-10.
//
// Rules (everything removed is rebuilt by cargo if it's ever needed again):
// - a build hash dir whose fingerprint wasn't read for KEEP_DAYS (atime; `/` is relatime, so
//   cargo's reads update it at most daily) is deleted;
// - an incremental dir not written for KEEP_DAYS is deleted;
// - if target/ is still over MAX_GB, the least recently used dirs go first until it fits
//   (anything used in the last hour is kept: that's the build in progress).
// Override with PEEPS_TARGET_KEEP_DAYS / PEEPS_TARGET_MAX_GB; PEEPS_TARGET_PRUNE=0 turns it off.
import { readdirSync, statSync, lstatSync, rmSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.PEEPS_TARGET_PRUNE === "0") process.exit(0);

const target = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "target");
if (!existsSync(target)) process.exit(0);

const DAY = 86_400_000;
const keepMs = Number(process.env.PEEPS_TARGET_KEEP_DAYS ?? 7) * DAY;
const maxBytes = Number(process.env.PEEPS_TARGET_MAX_GB ?? 40) * 2 ** 30;
const now = Date.now();

const ls = (d) => {
  try {
    return readdirSync(d, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Bytes under `p` and its newest atime/mtime. */
function scan(p) {
  let bytes = 0;
  let used = 0;
  const walk = (q) => {
    let st;
    try {
      st = lstatSync(q);
    } catch {
      return;
    }
    used = Math.max(used, st.mtimeMs, st.atimeMs);
    if (st.isDirectory()) for (const e of ls(q)) walk(join(q, e.name));
    else bytes += st.size;
  };
  walk(p);
  return { bytes, used };
}

/** Newest atime/mtime of the files directly in `d`. */
function lastUse(d) {
  let used = 0;
  for (const e of ls(d)) {
    try {
      const st = statSync(join(d, e.name));
      used = Math.max(used, st.mtimeMs, st.atimeMs);
    } catch {}
  }
  return used || statSync(d).mtimeMs;
}

// Profile dirs: target/<profile> and target/<triple>/<profile>.
const profiles = [];
for (const a of ls(target).filter((e) => e.isDirectory())) {
  const p = join(target, a.name);
  if (existsSync(join(p, "build")) || existsSync(join(p, "incremental"))) profiles.push(p);
  for (const b of ls(p).filter((e) => e.isDirectory())) {
    const q = join(p, b.name);
    if (existsSync(join(q, "build")) || existsSync(join(q, "incremental"))) profiles.push(q);
  }
}

const items = []; // { path, used }
for (const prof of profiles) {
  for (const pkg of ls(join(prof, "build")).filter((e) => e.isDirectory())) {
    const pkgDir = join(prof, "build", pkg.name);
    for (const h of ls(pkgDir).filter((e) => e.isDirectory())) {
      const dir = join(pkgDir, h.name);
      const fp = join(dir, "fingerprint");
      items.push({ path: dir, used: existsSync(fp) ? lastUse(fp) : lastUse(dir) });
    }
  }
  for (const inc of ls(join(prof, "incremental")).filter((e) => e.isDirectory())) {
    const dir = join(prof, "incremental", inc.name);
    items.push({ path: dir, used: lastUse(dir) });
  }
}

let freed = 0;
let removed = 0;
const remove = (it, bytes) => {
  rmSync(it.path, { recursive: true, force: true });
  const parent = dirname(it.path); // build/<pkg> left empty
  if (basename(dirname(parent)) === "build" && ls(parent).length === 0) rmSync(parent, { recursive: true, force: true });
  freed += bytes;
  removed++;
};

const kept = [];
for (const it of items) {
  if (now - it.used > keepMs) remove(it, scan(it.path).bytes);
  else kept.push(it);
}

let total = scan(target).bytes;
if (total > maxBytes) {
  kept.sort((a, b) => a.used - b.used);
  for (const it of kept) {
    if (total <= maxBytes || now - it.used < 3_600_000) break;
    const { bytes } = scan(it.path);
    remove(it, bytes);
    total -= bytes;
  }
}

if (removed) {
  const gb = (freed / 2 ** 30).toFixed(1);
  console.log(`prune-target: removed ${removed} stale build dirs (${gb} GB); target is ${(total / 2 ** 30).toFixed(1)} GB`);
}
