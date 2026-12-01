# Offline speech model and runtime notices

- Vosk Android 0.3.75, Alpha Cephei Inc, Apache License 2.0: https://central.sonatype.com/artifact/com.alphacephei/vosk-android/0.3.75
- Java Native Access 5.18.1, dual Apache-2.0/LGPL-2.1, used under Apache 2.0: https://github.com/java-native-access/jna
- vosk-model-small-en-us-0.15 and vosk-model-small-ru-0.22, Apache License 2.0, source: https://alphacephei.com/vosk/models
- License: https://www.apache.org/licenses/LICENSE-2.0
- The upstream model files, README and notices are copied unmodified. The code only integrates the runtime and verifies model archive digests. Model archive digest cross-check: https://huggingface.co/localstack/vosk-models/tree/134b459c770227b318e258e933bca437c107b198

The Android package gains approximately 85 MiB of compressed model data plus native runtime binaries; actual APK size must be measured from CI. Russian and English use separate explicit language choices; Kazakh requires a verified model. No audio or transcript leaves the device. No cloud fallback.
