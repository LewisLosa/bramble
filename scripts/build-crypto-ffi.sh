#!/usr/bin/env bash
# Build the native FFI artifacts for the shared Rust crypto core (uniffi).
#
# The same `vault-crypto` crate that wasm-pack builds for the webview also builds,
# under `--no-default-features --features ffi`, a native lib that uniffi turns into
# Swift + Kotlin. The autofill credential provider links this (it can't run Argon2id
# in its ~120 MB cap, so it AES-unwraps the biometric-cached VEK natively), and the
# main app uses it under Lockdown Mode (native crypto needs no JIT; WASM does).
#
# Subcommands:
#   bindings   Generate Swift + Kotlin sources only (host build; no device toolchain).
#   ios        + cross-compile the iOS XCFramework (needs Xcode + rustup iOS targets).
#   android    + cross-compile the Android jniLibs (needs the NDK + cargo-ndk).
#   macos      slim Swift glue + a universal staticlib for the macOS AutoFill extension.
#   all        bindings + ios + android + macos.
#
# Outputs go to clients/mobile/native-build/ (gitignored, regenerable).
# Wiring these into the Xcode/Gradle projects is the next step (not done here).
set -euo pipefail

cmd="${1:-bindings}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Keep the compiled artifacts byte-identical regardless of checkout location, so a
# rebuild of a tag matches the published binary. See rustflags-reproducible.sh.
export RUSTFLAGS="$(bash "$here/scripts/rustflags-reproducible.sh")${RUSTFLAGS:+ $RUSTFLAGS}"
crate="$here/packages/core-rust"
mobile="$here/clients/mobile"
out="$mobile/native-build"
lib_name="vault_crypto"            # cdylib/staticlib stem (libvault_crypto.*)
ffi="--no-default-features --features ffi"
# The apps that attach files also scrub their metadata (docs/attachment-metadata-scrubbing.md). The
# AutoFill extensions' slim glue stays on plain `ffi`, so their binaries leave the scrubber out.
ffi_android="--no-default-features --features ffi,scrub"
# iOS additionally builds the native WebRTC data channel (its WKWebView on capacitor://
# has no RTCPeerConnection). Android's WebView has WebRTC, so its build stays lean and
# pays no webrtc-rs size. So: Swift bindings + the iOS staticlib carry `webrtc`; Kotlin
# bindings + the Android .so do not. See docs/p2p-sync.md.
ffi_ios="--no-default-features --features ffi,webrtc,scrub"
# The oldest OS each app supports. Without these, the C and assembly that crates build with cc
# target the installed SDK's version, which the apps don't require. Keep them equal to
# IPHONEOS_DEPLOYMENT_TARGET in App.xcodeproj and DEPLOYMENT in build-appex.mjs
# (deployment-targets.test.ts checks).
ios_min="15.0"
macos_min="13.0"
# Where the built artifacts are installed into the committed native projects
# (gitignored generated paths the Xcode/Gradle projects reference directly).
ios_ffi="$mobile/ios/App/VaultCryptoFFI"
and_jni="$mobile/android/app/src/main/jniLibs"
and_kt="$mobile/android/app/src/main/java/uniffi/vault_crypto"
mac_ffi="$here/clients/desktop/macos/ffi"

mkdir -p "$out/swift" "$out/swift-autofill" "$out/kotlin" "$out/ios" "$out/android"

# --- bindings: host build + library-mode bindgen (one feature set per language) ---
# Swift carries webrtc (iOS), Kotlin doesn't (Android). Each language regenerates from a
# host dylib built with its own feature set; the shared target/debug dylib is rebuilt in
# between, so generate each right after its build.
gen_lang() {
  # Separate `local` statements on purpose: the macOS system bash (3.2, what pnpm invokes)
  # expands a `local` line's args before assigning them, so `outdir`'s default can't see `lang`
  # if they share a line (-> "lang: unbound variable" under `set -u`).
  local lang="$1"
  local feats="$2"
  local outdir="${3:-$out/$lang}"
  echo "==> building host cdylib ($feats) for $lang bindgen -> $outdir"
  ( cd "$crate" && cargo build --locked $feats --lib )
  local dylib="$crate/target/debug/lib${lib_name}.dylib"
  [ -f "$dylib" ] || dylib="$crate/target/debug/lib${lib_name}.so"
  ( cd "$crate" && cargo run -q --locked $feats --features uniffi/cli --bin uniffi-bindgen -- \
      generate --library "$dylib" --language "$lang" --no-format --out-dir "$outdir" )
}

gen_bindings() {
  # Full Swift glue (App target): carries the iOS-only webrtc exports.
  gen_lang swift "$ffi_ios"
  # Slim Swift glue (autofill extension): no webrtc. The extension never does sync, so
  # omitting the exports from its glue lets the linker dead-strip the whole
  # webrtc/ICE/DTLS/SCTP/rustls stack from the appex binary, even though it links the same
  # fat xcframework. Halves webrtc's footprint in the ipa. See docs/p2p-sync.md.
  gen_lang swift "$ffi" "$out/swift-autofill"
  gen_lang kotlin "$ffi_android"
  echo "==> bindings written to $out/{swift,swift-autofill,kotlin}"
}

# --- ios: per-arch staticlib -> XCFramework ---
build_ios() {
  command -v xcodebuild >/dev/null || { echo "error: xcodebuild not found (install Xcode)"; exit 1; }
  local device="aarch64-apple-ios"
  local sim_arm="aarch64-apple-ios-sim"
  local sim_x86="x86_64-apple-ios"
  rustup target add "$device" "$sim_arm" "$sim_x86"
  for t in "$device" "$sim_arm" "$sim_x86"; do
    echo "==> cargo build --release ($t)"
    # iOS carries webrtc (its WebView lacks RTCPeerConnection); the swift glue is
    # generated from the same feature set in gen_bindings, so the symbols line up.
    ( cd "$crate" && IPHONEOS_DEPLOYMENT_TARGET="$ios_min" \
      cargo build --locked --release $ffi_ios --lib --target "$t" )
  done
  local rel="$crate/target"
  # Fat simulator staticlib (arm64 + x86_64).
  mkdir -p "$out/ios/sim"
  lipo -create \
    "$rel/$sim_arm/release/lib${lib_name}.a" \
    "$rel/$sim_x86/release/lib${lib_name}.a" \
    -output "$out/ios/sim/lib${lib_name}.a"
  # Headers dir: uniffi's C header + a module.modulemap the framework can import.
  local hdr="$out/ios/headers"
  mkdir -p "$hdr"
  cp "$out/swift/${lib_name}FFI.h" "$hdr/"
  cp "$out/swift/${lib_name}FFI.modulemap" "$hdr/module.modulemap"
  rm -rf "$out/ios/VaultCrypto.xcframework"
  xcodebuild -create-xcframework \
    -library "$rel/$device/release/lib${lib_name}.a" -headers "$hdr" \
    -library "$out/ios/sim/lib${lib_name}.a" -headers "$hdr" \
    -output "$out/ios/VaultCrypto.xcframework"
  # Install into the committed iOS project (the App + extension targets link these).
  mkdir -p "$ios_ffi"
  rm -rf "$ios_ffi/VaultCrypto.xcframework"
  cp -R "$out/ios/VaultCrypto.xcframework" "$ios_ffi/VaultCrypto.xcframework"
  cp "$out/swift/${lib_name}.swift" "$ios_ffi/vault_crypto.swift"
  # Slim glue for the autofill extension target (no webrtc -> dead-stripped from its binary).
  cp "$out/swift-autofill/${lib_name}.swift" "$ios_ffi/vault_crypto.autofill.swift"
  echo "==> installed XCFramework + Swift glue (full + autofill-slim) to $ios_ffi"
}

# --- macos: universal staticlib + the slim (no webrtc) Swift glue, for the AutoFill appex ---
build_macos() {
  local arm="aarch64-apple-darwin"
  local x86="x86_64-apple-darwin"
  rustup target add "$arm" "$x86"
  for t in "$arm" "$x86"; do
    echo "==> cargo build --release ($t)"
    ( cd "$crate" && MACOSX_DEPLOYMENT_TARGET="$macos_min" \
      cargo build --locked --release $ffi --lib --target "$t" )
  done
  mkdir -p "$mac_ffi/headers"
  lipo -create \
    "$crate/target/$arm/release/lib${lib_name}.a" \
    "$crate/target/$x86/release/lib${lib_name}.a" \
    -output "$mac_ffi/lib${lib_name}.a"
  cp "$out/swift-autofill/${lib_name}FFI.h" "$mac_ffi/headers/"
  cp "$out/swift-autofill/${lib_name}FFI.modulemap" "$mac_ffi/headers/module.modulemap"
  cp "$out/swift-autofill/${lib_name}.swift" "$mac_ffi/${lib_name}.swift"
  echo "==> installed universal staticlib + Swift glue to $mac_ffi"
}

# --- android: jniLibs per ABI via cargo-ndk ---
build_android() {
  command -v cargo-ndk >/dev/null || { echo "error: cargo-ndk not found (cargo install cargo-ndk)"; exit 1; }
  # Auto-resolve the NDK (latest installed) if the env var isn't already set.
  if [ -z "${ANDROID_NDK_HOME:-}" ]; then
    local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
    ANDROID_NDK_HOME="$(ls -d "$sdk"/ndk/* 2>/dev/null | sort -V | tail -1 || true)"
    [ -n "$ANDROID_NDK_HOME" ] || { echo "error: no NDK found under $sdk/ndk (set ANDROID_NDK_HOME)"; exit 1; }
    export ANDROID_NDK_HOME
    echo "==> using ANDROID_NDK_HOME=$ANDROID_NDK_HOME"
  fi
  rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android
  echo "==> cargo ndk build --release (arm64-v8a, armeabi-v7a, x86_64, x86)"
  # Phones with 16 KB pages also need RELRO to end on 16 KB, and lld ends it on the common page
  # size. cargo-ndk sets only max-page-size, so without this the .so loaded there by luck.
  # With --target, cargo keeps RUSTFLAGS off the host build scripts.
  ( cd "$crate" && RUSTFLAGS="$RUSTFLAGS -C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,-z,common-page-size=16384" cargo ndk \
      -t arm64-v8a -t armeabi-v7a -t x86_64 -t x86 \
      -o "$out/android/jniLibs" \
      build --locked --release $ffi_android --lib )
  # Install into the committed Android project: jniLibs (AGP auto-bundles) + the
  # uniffi Kotlin glue into its package source dir.
  mkdir -p "$and_jni" "$and_kt"
  rm -rf "$and_jni"; cp -R "$out/android/jniLibs" "$and_jni"
  cp "$out/kotlin/uniffi/vault_crypto/vault_crypto.kt" "$and_kt/vault_crypto.kt"
  echo "==> installed jniLibs to $and_jni + Kotlin glue to $and_kt"
}

case "$cmd" in
  bindings) gen_bindings ;;
  ios)      gen_bindings; build_ios ;;
  android)  gen_bindings; build_android ;;
  macos)    gen_lang swift "$ffi" "$out/swift-autofill"; build_macos ;;
  all)      gen_bindings; build_ios; build_android; build_macos ;;
  *) echo "usage: $0 {bindings|ios|android|macos|all}"; exit 1 ;;
esac
