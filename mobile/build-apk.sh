#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -z "${JAVA_HOME:-}" ] && [ -d "$HOME/.local/jdks/temurin-21/Contents/Home" ]; then
  export JAVA_HOME="$HOME/.local/jdks/temurin-21/Contents/Home"
fi

if [ -z "${ANDROID_HOME:-}" ]; then
  if [ -d "$HOME/Library/Android/sdk" ]; then
    export ANDROID_HOME="$HOME/Library/Android/sdk"
  elif [ -d "$HOME/Android/Sdk" ]; then
    export ANDROID_HOME="$HOME/Android/Sdk"
  fi
fi

export ANDROID_SDK_ROOT="${ANDROID_HOME:-}"
export PATH="${JAVA_HOME:+$JAVA_HOME/bin:}${ANDROID_HOME:+$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:}$PATH"

echo "Using JAVA_HOME=${JAVA_HOME:-system}"
echo "Using ANDROID_HOME=${ANDROID_HOME:-unset}"

cd "$ROOT_DIR"
npm run build --workspace=shared
npm run build --workspace=web

cd "$SCRIPT_DIR"
if [ ! -d "$SCRIPT_DIR/android" ]; then
  npx cap add android
fi
npx cap sync android

# Apply tracked native Android OTA plugin, Watchdog MainActivity, install permission & version sync
NATIVE_SRC_DIR="$SCRIPT_DIR/native-android"
ANDROID_JAVA_DIR="$SCRIPT_DIR/android/app/src/main/java/dev/taildeck/mobile"
if [ -d "$NATIVE_SRC_DIR" ]; then
  mkdir -p "$ANDROID_JAVA_DIR"
  cp "$NATIVE_SRC_DIR/TailDeckOtaPlugin.java" "$ANDROID_JAVA_DIR/TailDeckOtaPlugin.java"
  cp "$NATIVE_SRC_DIR/MainActivity.java" "$ANDROID_JAVA_DIR/MainActivity.java"
fi

node -e '
  const fs = require("node:fs");
  const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const manifestPath = process.argv[2];
  let manifest = fs.readFileSync(manifestPath, "utf8");
  const perm = "android.permission.REQUEST_INSTALL_PACKAGES";
  if (!manifest.includes(perm)) {
    manifest = manifest.replace(
      /<uses-permission android:name="android\.permission\.INTERNET"\s*\/>/,
      `$&
    <uses-permission android:name="${perm}" />`
    );
    fs.writeFileSync(manifestPath, manifest);
  }
  const gradlePath = process.argv[3];
  let gradle = fs.readFileSync(gradlePath, "utf8");
  if (pkg.androidVersionCode) {
    gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${pkg.androidVersionCode}`);
  }
  if (pkg.version) {
    gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${pkg.version}"`);
  }
  fs.writeFileSync(gradlePath, gradle);
' "$SCRIPT_DIR/package.json" "$SCRIPT_DIR/android/app/src/main/AndroidManifest.xml" "$SCRIPT_DIR/android/app/build.gradle"

printf 'sdk.dir=%s\n' "$ANDROID_HOME" > "$SCRIPT_DIR/android/local.properties"

KEYSTORE="${TAILDECK_APK_KEYSTORE:-$SCRIPT_DIR/keystore.jks}"
KEY_ALIAS="${TAILDECK_APK_KEY_ALIAS:-taildeck}"
KEY_PASS="${TAILDECK_APK_KEY_PASS:-taildeck-local-sign}"

if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -alias "$KEY_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KEY_PASS" -keypass "$KEY_PASS" \
    -dname "CN=TailDeck Mobile, OU=OpenSource, O=TailDeck, C=US" >/dev/null 2>&1
fi

cd "$SCRIPT_DIR/android"
chmod +x ./gradlew
./gradlew assembleDebug assembleRelease

APP_VERSION="$(node -p "require('$SCRIPT_DIR/package.json').version")"
mkdir -p "$SCRIPT_DIR/dist"
cp app/build/outputs/apk/debug/app-debug.apk "$SCRIPT_DIR/dist/TailDeck-v${APP_VERSION}-debug.apk"

APKSIGNER="$ANDROID_HOME/build-tools/35.0.0/apksigner"
ZIPALIGN="$ANDROID_HOME/build-tools/35.0.0/zipalign"
"$ZIPALIGN" -f -p 4 app/build/outputs/apk/release/app-release-unsigned.apk /tmp/taildeck-aligned.apk
"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "pass:$KEY_PASS" \
  --key-pass "pass:$KEY_PASS" \
  --out "$SCRIPT_DIR/dist/TailDeck-v${APP_VERSION}-release.apk" \
  /tmp/taildeck-aligned.apk
"$APKSIGNER" verify "$SCRIPT_DIR/dist/TailDeck-v${APP_VERSION}-release.apk"
rm -f /tmp/taildeck-aligned.apk

echo ""
echo "Universal APKs built successfully:"
ls -lh "$SCRIPT_DIR/dist/"
