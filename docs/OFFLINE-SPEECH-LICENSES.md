# Offline speech model and runtime notices

- Vosk Android 0.3.75, Alpha Cephei Inc, Apache License 2.0: https://central.sonatype.com/artifact/com.alphacephei/vosk-android/0.3.75
- Java Native Access 5.18.1, dual Apache-2.0/LGPL-2.1, used under Apache 2.0: https://github.com/java-native-access/jna
- vosk-model-small-en-us-0.15, vosk-model-small-ru-0.22 and vosk-model-small-kz-0.15 (SAIDA_Kazakh), Apache License 2.0. Source: https://alphacephei.com/vosk/models . Historical Kazakh license: https://github.com/alphacep/vosk-space/blob/257d0dcf3385ec32c7f70dd850af7f673dd9b6ad/models.md . Independent Kazakh digest: https://huggingface.co/rhasspy/vosk-models/commit/e7ac2109d134b5f2404ba95389b2fb51916d4cab
- License: https://www.apache.org/licenses/LICENSE-2.0
- The upstream model files, README and notices are copied unmodified. The code only integrates the runtime and verifies model archive digests. Model archive digest cross-check: https://huggingface.co/localstack/vosk-models/tree/134b459c770227b318e258e933bca437c107b198

The three pinned ZIPs total approximately 125 MiB of source archives; packaged size and native runtime overhead are measured separately. Russian, Kazakh and English use separate explicit language choices. Kazakh 0.15 is the older compact model with corroborated digest, not the newer 0.42 model. No audio or transcript leaves the device. No cloud fallback.
