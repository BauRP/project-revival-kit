#!/usr/bin/env bash
set -euo pipefail
mapfile -t APKS < <(find android/app/build/outputs/apk/androidTest -type f -name '*.apk')
[[ "${#APKS[@]}" -eq 1 ]] || { echo "Expected one Android instrumentation APK"; exit 1; }
adb install -r "${APKS[0]}"
REPORT="$(mktemp)"
trap 'rm -f "$REPORT"' EXIT
adb shell am instrument -w -r -e class com.baurp.trivochat.OfflineSpeechIntegrationTest com.baurp.trivochat.test/androidx.test.runner.AndroidJUnitRunner | tee "$REPORT"
grep -F 'OK (1 test)' "$REPORT"
if grep -Eq 'FAILURES!!!|INSTRUMENTATION_FAILED|INSTRUMENTATION_ABORTED' "$REPORT"; then exit 1; fi

# Reuse the same installed instrumentation APK and Android 15 instance.
adb shell am instrument -w -r -e class com.baurp.trivochat.SecureVaultIntegrationTest com.baurp.trivochat.test/androidx.test.runner.AndroidJUnitRunner | tee "$REPORT"
grep -F 'OK (1 test)' "$REPORT"
if grep -Eq 'FAILURES!!!|INSTRUMENTATION_FAILED|INSTRUMENTATION_ABORTED' "$REPORT"; then exit 1; fi

# Exercise actual registered plugins through the installed WebView, not just
# direct Java calls. Reuse the same API35 instance and instrumentation APK.
adb shell am instrument -w -r -e class com.baurp.trivochat.NativeBridgeIntegrationTest com.baurp.trivochat.test/androidx.test.runner.AndroidJUnitRunner | tee "$REPORT"
grep -F 'OK (1 test)' "$REPORT"
if grep -Eq 'FAILURES!!!|INSTRUMENTATION_FAILED|INSTRUMENTATION_ABORTED' "$REPORT"; then exit 1; fi
