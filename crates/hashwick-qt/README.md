# Hashwick Desktop Client (Qt6)

Official native desktop client for Hashwick, built with Qt 6 Widgets and CXX-Qt.
All cryptography, ZK verification, protocol logic, and vault storage live in Rust
(`hashwick-client` and below); `src/qt/` is a native Qt Widgets UI talking to the
Rust `Backend` QObject.

`hashwick-qt` is a member of the root Cargo workspace (excluded from `default-members`
so headless CI and server builds do not require Qt 6). Build and run it from the
repository root:

```bash
cargo build -p hashwick-qt
cargo run -p hashwick-qt -- --storefront https://hashwick.org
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

- **Skip debuginfo for dependencies:** add `[profile.dev] debug = 0` (or
  `CARGO_PROFILE_DEV_DEBUG=0`) during local iteration to cut link time.
- **Use a faster linker:** install `mold` (Void: `xbps-install mold`) and set
  `RUSTFLAGS="-C link-arg=-fuse-ld=mold"`. Debug binaries are huge; linking is
  a major share of wall time with GNU ld.
- **Cache compilations with sccache** (`xbps-install sccache`,
  `RUSTC_WRAPPER=sccache`) so clean rebuilds and profile switches reuse
  dependency artifacts.
- **Parallelize CMake** (the CXX-Qt C++ side) with
  `CMAKE_BUILD_PARALLEL_LEVEL=$(nproc)`.
- Use `cargo check` while iterating on Rust-only changes, since it skips codegen
  and linking entirely.
- The dev profile keeps `debug = 2` for this crate only; if backtraces don't
  matter during iteration, drop that override too.

## Troubleshooting

- **"Could not find Qt installation":** the Qt6 CMake config files are not
  installed (dev packages above), or CMake cached the failed search. Install
  the dev packages, then run `cargo clean -p hashwick-qt` and rebuild.
  On Void, `qmake6` lives in `/usr/lib/qt6/bin` (not on `PATH`), and
  `cxx-qt-build` locates Qt via `qmake6`, so add that dir to `PATH` first:
  `export PATH=/usr/lib/qt6/bin:$PATH`. If CMake still cannot find the
  config, locate it with `find /usr -name Qt6Config.cmake 2>/dev/null` and
  set `CMAKE_PREFIX_PATH` to the prefix above the `lib/cmake` directory
  (e.g. `/usr/lib/qt6` when the config is under `/usr/lib/qt6/lib/cmake`).
- Verify detection with `ls /usr/lib/cmake/Qt6Widgets` (Void/Arch) or
  `qmake6 -query QT_INSTALL_PREFIX`.
- Headless smoke test (no window shown):
  `QT_QPA_PLATFORM=offscreen timeout 10 target/debug/hashwick-qt`
