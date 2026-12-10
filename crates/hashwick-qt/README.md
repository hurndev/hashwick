# Hashwick Qt client

Qt6/CXX-Qt port of the `hashwick-desktop` (GTK4) buyer client. All domain logic
lives in Rust (`hashwick-client` and below); `src/qt/` is a hand-written Qt
Widgets shell talking to the Rust `Backend` QObject.

This is a standalone crate (its own `[workspace]`), deliberately **not** a
member of the root workspace. Build it by manifest path:

```bash
cargo build --manifest-path crates/hashwick-qt/Cargo.toml
cargo run   --manifest-path crates/hashwick-qt/Cargo.toml -- --storefront https://hashwick.org
```

## Prerequisites

- Rust toolchain (rustup or distro `rust`)
- CMake and a C++ compiler (`base-devel` on Void, `build-essential` on Debian)
- Qt 6 development files: Widgets **and** Svg modules
  (`cxx-qt-lib` has no Widgets bindings, so the shell is C++ built via
  `cxx-qt-build`/CMake; a missing Qt shows up as a CMake
  "Could not find Qt installation" / *Qt6Config.cmake not found* error)

### Void Linux

```bash
sudo xbps-install -S base-devel qt6-base-devel qt6-svg-devel cmake pkgconf ninja
```

(If a package name has moved, `xbps-query -Rs qt6-svg` lists what exists.)

### Arch Linux

```bash
sudo pacman -S base-devel qt6-base qt6-svg cmake ninja pkgconf
```

### Debian/Ubuntu

```bash
sudo apt install build-essential cmake ninja-build pkg-config qt6-base-dev libqt6svg6-dev
```

## Faster builds

First builds compile the whole Rust dependency tree plus CXX-Qt's generated
C++ glue, which is slow on small machines. Things that help, roughly in order:

- **Skip debuginfo for dependencies** (already set in `Cargo.toml`:
  `[profile.dev] debug = 0`, re-enabled only for this crate).
- **Use a faster linker** — install `mold` (Void: `xbps-install mold`) and set
  `RUSTFLAGS="-C link-arg=-fuse-ld=mold"`. Debug binaries are huge; linking is
  a major share of wall time with GNU ld.
- **Cache compilations with sccache** (`xbps-install sccache`,
  `RUSTC_WRAPPER=sccache`) so clean rebuilds and profile switches reuse
  dependency artifacts.
- **Parallelize CMake** (the CXX-Qt C++ side) with
  `CMAKE_BUILD_PARALLEL_LEVEL=$(nproc)`.
- Use `cargo check` while iterating on Rust-only changes — it skips codegen
  and linking entirely.
- The dev profile keeps `debug = 2` for this crate only; if backtraces don't
  matter during iteration, drop that override too.

## Troubleshooting

- **"Could not find Qt installation"** — the Qt6 CMake config files are not
  installed (dev packages above), or CMake cached the failed search: install
  the dev packages, then delete `crates/hashwick-qt/target/` and rebuild.
  On Void, `qmake6` lives in `/usr/lib/qt6/bin` (not on `PATH`), and
  `cxx-qt-build` locates Qt via `qmake6` — add that dir to `PATH` first:
  `export PATH=/usr/lib/qt6/bin:$PATH`. If CMake still cannot find the
  config, locate it with `find /usr -name Qt6Config.cmake 2>/dev/null` and
  set `CMAKE_PREFIX_PATH` to the prefix above the `lib/cmake` directory
  (e.g. `/usr/lib/qt6` when the config is under `/usr/lib/qt6/lib/cmake`).
- Verify detection with `ls /usr/lib/cmake/Qt6Widgets` (Void/Arch) or
  `qmake6 -query QT_INSTALL_PREFIX`.
- Headless smoke test (no window shown):
  `QT_QPA_PLATFORM=offscreen timeout 10 crates/hashwick-qt/target/debug/hashwick-qt`

## Reverting

The crate is self-contained: `rm -rf crates/hashwick-qt` removes the port
completely; nothing else in the repo references it.
