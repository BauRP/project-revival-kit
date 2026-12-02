# AGENTS2.md — постоянные инструкции разработки Trivo Chat Elite

> Область действия: весь репозиторий BauRP/project-revival-kit, рабочая ветка chatgpt/trivo-security-compat-20261031. Этот документ дополняет существующий корневой AGENTS.md, созданный/управляемый Lovable. **AGENTS.md не изменять и не заменять**. По состоянию на 2026-11-06 вложенных AGENTS.md в репозитории нет; при каждой новой работе проверять появившиеся инструкции в конкретном каталоге. Этот документ не хранит изменяющиеся проценты, текущую историю коммитов или персональные данные.

## 0. ОБЯЗАТЕЛЬНО ПЕРЕД ЛЮБОЙ РАБОТОЙ (быстрый маршрут)

1. Открой актуальный корневой PROGRESS.md: там реальная рабочая ветка, последний проверенный кодовый коммит, текущие 20 направлений, инциденты, успешные CI и раздел «С чего продолжить в следующем чате». Затем прочитай корневой AGENTS.md, этот AGENTS2.md и применимые вложенные AGENTS.md (если появились). Даже если ИИ-платформа не читает AGENTS2.md автоматически, открой его самостоятельно.
2. Сверь HEAD ветки chatgpt/trivo-security-compat-20261031 с последним кодовым SHA в PROGRESS.md; запрашивай diff только новых коммитов. Если коммит только документационный, не делай повторный аудит исходников. Прежде чем менять код, убедись, что исходное состояние не опередило твой HEAD.
3. Сверь требования пользователя, PROGRESS.md и код. При конфликте: безопасность и утверждённые требования пользователя обязательны; фактическую реализацию определяет актуальный код. Устаревший roadmap/README не является доказательством работоспособности.
4. Самостоятельно собери крупный, но связный набор задач. Приоритет: уязвимости, потеря данных, зависания, блокирующие ошибки → отсутствие обязательных функций → прочие дефекты/производительность. Выполняй максимум достижимого, не распыляясь на несвязанные изменения.
5. Делай быстрые адресные проверки при редактировании, затем полный существующий CI/Android APK для законченного кодового пакета. Ошибки исправляй до завершения; не оставляй заведомо сломанную рабочую ветку.
6. При КАЖДОМ запросе, касающемся Trivo Chat Elite, даже если пользователь забыл напомнить, обнови один и тот же PROGRESS.md прямо в GitHub: выполненное, проверенное/непроверенное, ошибка, следующий шаг, проценты только если заслужены. Если изменена лишь документация или проведён аудит — зафиксируй факт, прирост готовности 0.
7. Все изменения записывай только в согласованную ветку; не трогай main, не force-push, не делай rebase/squash/amend уже опубликованной истории. Проверяй GitHub после записи.

## 1. Проект, реальные технологии и инфраструктура

- Приложение: Trivo Chat Elite, приватный Tor-v3 .onion P2P мессенджер; package ID com.baurp.trivochat. Нет обязательного сервера для хранения сообщений; режим офлайн для локальных функций. Никаких Firebase/Supabase/платных облачных AI API или обязательной регистрации.
- Web/UI: React 19, TypeScript, Vite 7, TanStack Router/Start, Tailwind CSS 4, Radix/shadcn, Lucide. Исходники в src/components, src/lib, src/hooks, src/contexts, src/routes и src/pages.
- Android: Capacitor 8.5.0, нативная Java-часть и Gradle/Java 21, Tor 0.4.5.7 от Guardian Project. Android minSdk 24 (Android 7), targetSdk 36 (Android 16). Целевой диапазон требований — Android 7–17, но APK-аудит НЕ подтверждает тестирование Android 17.
- Хранилище и защита: Dexie 4/IndexedDB, Web Crypto, tweetnacl/@noble; Android Keystore через SecureVaultPlugin; экспорт V2 AES-GCM + PBKDF2-SHA256 600000 итераций. **История в Dexie не полностью зашифрована**, настоящего ML-KEM/PQXDH нет; не говорить, что эти функции уже готовы.
- Tor: собственный Capacitor bridge TorTransport и Android FGS TorOnionService; native sealed-frame очередь существует в tor/NativeInboundQueue.java, хотя старый корневой AGENTS.md утверждает обратное. Сохранить AGENTS.md неизменным, но при разработке следовать текущему коду и проверке ACK/queue.
- Источники правды: актуальные package.json, bun.lock, tsconfig.json, eslint.config.js, .prettierrc, capacitor.config.ts, android/app/build.gradle, .github/workflows/android_build.yml и PROGRESS.md. Исторические README.md, ARCHITECTURE.md и roadmap.md читать при необходимости; их старые заявления проверять по коду.
- GitHub CI уже работает и кеширует Bun/Gradle. Не дублировать setup без потребности; нельзя заявлять green, пока в Actions статус не completed/success.

## 2. Карта кода: минимальные стартовые файлы по задачам

| Область | Начать с этих файлов | Проверить связанные зависимости |
|---|---|---|
| Tor identity/handshake | src/lib/crypto.ts; src/lib/onion-id.ts; src/lib/envelope.ts | src/lib/crypto-async.ts; src/lib/workers/crypto.worker.ts; src/lib/identity-transfer.ts |
| Tor отправка, ACK, входящая очередь, reconnect | src/lib/onion-engine.ts; src/lib/tor-native.ts; src/lib/inbound-durability.ts | src/lib/dispatch-commit.ts; src/lib/delivery-status-policy.ts; src/lib/inbound-frame-policy.ts; src/lib/inbound-message.ts; src/lib/dexie-db.ts |
| Android Tor и Native очередь | android/app/src/main/java/com/baurp/trivochat/tor/TorOnionService.java; android/app/src/main/java/com/baurp/trivochat/tor/NativeInboundQueue.java | android/app/src/main/java/com/baurp/trivochat/TorTransportPlugin.java; tor/Socks5Client.java (рядом); android/app/src/main/AndroidManifest.xml |
| Локальная история и её защита | src/lib/dexie-db.ts; src/lib/p2p.ts; src/lib/storage.ts; src/lib/safe-storage.ts; src/lib/local-record-crypto.ts; src/lib/local-record-key.ts; src/lib/protected-record-inventory.ts; src/lib/protected-local-profile.ts | src/lib/crypto.ts; android/app/src/main/java/com/baurp/trivochat/SecureVaultPlugin.java; android/app/src/main/java/com/baurp/trivochat/VaultBackupFiles.java; src/lib/hidden-message-migration.ts; src/lib/conversation-index-policy.ts. **Keystore/crypto защищают собственный профиль и временные части полученных Tor файлов; messages, lifecycle, contacts, готовые blobs пока plaintext.** Учитывать ВСЕ защищённые хранилища перед созданием нового master key |
| Резервные копии и миграция identity | src/lib/backup.ts; src/lib/backup-crypto.ts; src/lib/backup-validation.ts; src/lib/identity-transfer.ts; src/lib/backup-snapshot-policy.ts; src/lib/backup-media-codec.ts; src/lib/backup-export-privacy.ts | src/lib/backup-merge-policy.ts; src/lib/backup-package.ts; src/lib/auto-backup.ts; src/lib/one-time-policy.ts; src/lib/dexie-db.ts. V3 export: единый Dexie snapshot, real media size budget, bounded Base64 chunks, consumed one-time media исключается. Не объявлять encrypt-at-rest для messages |
| Медиа, большие файлы, одноразовые вложения | src/lib/media-store.ts; src/lib/media-chunks.ts; src/lib/media-retry-policy.ts; src/lib/security-scan.ts; src/lib/partial-chunk-vault.ts; src/lib/legacy-chunk-migration.ts | src/lib/blob-request-policy.ts; src/lib/message-deletion-policy.ts; src/lib/onion-engine.ts; src/lib/dexie-db.ts; local-record-crypto.ts + local-record-key-store.ts. Android new partial_chunks encrypted (build-322), verified legacy upgrade on resume (build-323); Web preview remains legacy |
| Удаление/редактирование, защита истории | src/lib/sync/message-lifecycle.ts; src/lib/history-protection.ts; src/lib/history-protection-policy.ts | src/lib/lifecycle-auth.ts; src/lib/message-deletion-policy.ts; src/components/ChatRoom.tsx |
| Отложенные сообщения | src/lib/outbox.ts; src/lib/scheduled-policy.ts; src/lib/scheduled-encryption.ts | src/components/ScheduleSheet.tsx; src/lib/onion-engine.ts; SecureVaultPlugin.java |
| Профили и реакции | src/lib/profile.ts; src/lib/profile-wire.ts; src/lib/reactions.ts; src/lib/protected-local-profile.ts | src/lib/profile-policy.ts; src/lib/reaction-policy.ts; src/lib/onion-engine.ts; src/lib/protected-record-inventory.ts. Android own profile AES-GCM/Keystore and crash-safe legacy migration; web preview stays unencrypted |
| Уведомления и настройки | src/lib/notifications.ts; src/lib/notification-policy.ts; src/components/SettingsPage.tsx | src/lib/chat-preferences.ts; src/components/SecurityDashboard.tsx |
| Запись голосовых и круглых видео | src/hooks/useVoiceRecorder.ts; src/components/RoundVideoRecorder.tsx; src/lib/local-capture-session.ts | src/components/MessageInput.tsx; src/components/ChatRoom.tsx. Единая отменяемая локальная MediaRecorder-сессия; позднее разрешение освобождает tracks, stop timeout, размер вложения и отмена при скрытии/смене чата; не является native CameraX или offline STT |
| Offline speech / translation | src/components/TranscriptionPlate.tsx; src/lib/stt-cache.ts; src/lib/transcribe.functions.ts | src/lib/server/transcribe.server.ts; src/lib/translation-config.ts; настоящая встроенная STT-модель пока отсутствует |
| Основные UI-переходы | src/components/ChatRoom.tsx; src/components/TabbedWorkspace.tsx; src/routes/index.tsx | src/routes/__root.tsx; src/pages/Index.tsx; src/hooks; src/contexts |
| Android безопасность/экраны | android/app/src/main/java/com/baurp/trivochat/MainActivity.java; android/app/src/main/AndroidManifest.xml | android/app/src/main/java/com/baurp/trivochat/SecureViewPlugin.java; SecureVaultPlugin.java; android/app/build.gradle |
| Тесты и сборка | src/lib/__tests__/*.test.ts; .github/workflows/android_build.yml; package.json | tsconfig.json; vite.config.ts; capacitor.config.ts; scripts/stage-web.mjs, fix-relative-assets.mjs, verify-web-dir.mjs |

Файлы, которые требуют особенно узкого чтения: src/lib/onion-engine.ts (~1300 строк) и src/components/ChatRoom.tsx (очень большой компонент). Ищи функции/диапазоны; не читай их целиком по каждому запросу.

## 3. Неизменяемые инварианты безопасности и пользовательских данных

1. Источник личности — канонический Tor v3 onion адрес, выведенный из Ed25519 signing key. Сетевые кадры обязательно шифровать и подписывать до TorTransport.send. Не добавлять серверный идентификатор пользователя и не изобретать альтернативный peer ID.
2. Успешная отправка сокета означает sent, не delivered. Delivered подтверждать только аутентифицированным ACK после долговременной записи на стороне получателя. Статусы pending → sent → delivered → read только монотонно; события UI тоже не должны откатываться.
3. NativeInboundQueue сохраняет только sealed frames атомарно до транспортного ACK; native запись удаляется только после безопасной записи/обработки в JS Dexie. Для восстановления после перезапуска сохранять повторяемость без двойного уведомления и без исчезнувших сообщений.
4. Нельзя оживлять удалённое сообщение или одноразовое вложение через старую резервную копию, повторный подписанный кадр, запоздалый чанк или параллельную миграцию. Tombstones долговечны; запреты проверяются вместе с записью в одну Dexie transaction.
5. Android Keystore failure не равен отсутствию identity. Запрещена молчаливая генерация новой личности или перенос чужого identity на непустое устройство. Миграция без потери данных: сначала durable запись и проверка, затем удаление старого plaintext; поддерживать retry after crash.
6. Backup V2 шифрован и валидируется перед импортом. Повреждённый архив не должен заменить исправный. Не стирать ручные архивы вместе с ротацией автоматических; не активировать старые outgoing frames при restore.
7. Реальный PQXDH/ML-KEM НЕ реализован, нельзя включать ложный green badge. MIME/signature проверки вложений не заменяют антивирус. Offline STT НЕ реализован; не маскировать отсутствие облачным сервисом.
8. Опция «Защита истории переписки» отдельна для каждого чата. Оба выбора «Удалить у себя» и «Удалить у всех» остаются активными; чужие «Удалить у всех»/«Редактировать» запрещаются на стороне получателя с сообщением «У пользователя включена защита истории переписки.», локальное удаление разрешено.
9. Направления №1 (постквантовое шифрование) и №13 (жалобы/репорты, включая AI-модерацию) поставлены пользователем на паузу. Не разрабатывать до отдельного разрешения. Не передавать куда-либо контент чатов без явного разрешения. Продолжать остальные 18 направлений; не включать паузы в критерий завершения этапа 1. До публикации отдельно учитывать обязательные требования площадки к безопасности и модерации, не считать паузу разрешением их обходить.
10. Android 7–17, жесты/3-кнопочная навигация, клавиатура, поворот, системные insets; не отключать функции или безопасность ради устранения зависаний. Проверять таймаут, отмену, single-flight, память, освобождение media resources, WebView/FGS lifecycle.

## 4. Стандарты кода и жизненный цикл ошибок

- Сохраняй существующий TypeScript/React функциональный стиль (ESM import/export, async/await, React hooks), Java-классы в соответствующих пакетах Android. Именование: файлы src/lib в kebab-case, React компоненты в PascalCase, функции в camelCase, types/interfaces в PascalCase. Применяй текущие правила Prettier: двойные кавычки, точки с запятой, хвостовые запятые, ширина 100.
- Изменяй точечно и сохраняй совместимость экспортов, wire-framing, IndexedDB schema и прошлых резервных копий; новые wire версии требуют negotiation и тестов для двух несовпадающих версий APK.
- Входящие подписанные Tor payload всё ещё недоверенные данные. Проверяй типы, длины, sender/recipient, timestamps, id, media metadata и ограничения размера ДО записи, ACK, disk access и UI. Не делай String(object) вместо валидации.
- Транзакции Dexie: операции read/modify/write с общими инвариантами проводить атомарно. Не ждать сетевые вызовы внутри IndexedDB transaction. Избегать синхронного чтения больших Blob и toArray всей истории/очереди, когда доступны индексы, первичные ключи и курсоры.
- При асинхронной работе ограничивать параллелизм, повторные попытки, очередь памяти и таймауты. При stop/unmount отменять/очищать работы так, чтобы поздний результат не восстанавливал удалённые файлы или ранее прекращённую камеру/запись.
- Ошибки разграничивай: подтверждённая кодом причина, гипотеза, CI-результат и runtime-свидетельство — разные уровни достоверности. Не скрывай ошибки записи важных данных (identity, истории, backup) через пустой catch или «успех» после failure.
- Новые важные алгоритмы выноси в небольшие тестируемые функции и дополняй Vitest: граничные значения, нарушение формата, повторы, гонки, падение/рестарт, backward compatibility. Не добавляй пустые тесты, фальшивые метрики или заглушки вместо функции.
- Изменяя общий интерфейс, проверь всех вызывающих и тесты. Новые библиотеки допускаются только при обосновании: совместимость Android 7–17/Capacitor, офлайн, лицензия, размер APK, производительность, угрозы цепочки поставки.
- Не сохраняй приватные ключи, восстановительные фразы, токены, реальные onion адреса пользователей, содержимое сообщений или персональные данные в журнале, коммитах, тестовых фикстурах и логах.

## 5. Быстрые проверки и полный Android CI — только реальные команды

**Во время написания кода (не вся APK после каждой строки):**
- bunx vitest run — модульные тесты; при необходимости Vitest можно направить на конкретный существующий файл теста.
- bunx tsc --noEmit --pretty false — TypeScript.
- bun run lint — ESLint согласно package.json; базовая CI не гарантирует отдельный lint шаг, отмечай когда фактически запускал.
- bun install --frozen-lockfile — восстановить зависимости один раз, если рабочая копия новая. package manager Bun 1.3.3; не менять bun.lock без изменения зависимостей.

**После крупного пакета: полный существующий .github/workflows/android_build.yml, либо локально по фактической последовательности:**
1. CAP_BUILD=1 bun run build
2. node scripts/stage-web.mjs
3. node scripts/fix-relative-assets.mjs
4. node scripts/verify-web-dir.mjs
5. npx cap sync android
6. cd android
7. ./gradlew clean assembleDebug --no-daemon --stacktrace

GitHub Actions выполняет Bun install, Vitest, tsc, web build/staging, Capacitor sync, Gradle debug APK, аудит aapt (minSdk 24/targetSdk 36), четыре ABI libtor.so (arm64-v8a, armeabi-v7a, x86_64, x86) и загрузку универсальной APK в GitHub Release с тегом build-N. Нужны GitHub Actions status **completed/success** и точный SHA; запущенная, остановленная или неисполненная проверка не равна успешной. Release APK не считается автоматически проверенной по debug CI.

Кэширование Bun downloads через actions/cache@v4 и Gradle через setup-java уже присутствует. Не плодить вторую инфраструктуру. Каталоги node_modules, dist, .output, .vinxi, www и стандартные build outputs генерируются: не коммитить/не править результат сборки вручную. WebView webDir=www, строится строго из настоящего build через scripts/stage-web.mjs. Файл bun.lock является входным lock-файлом, а не кешем.

Для чисто документационных изменений не выдавай прежнюю APK за новую и не делай лишнюю Gradle сборку, если код/конфиг не менялись; достаточно проверить файлы, ссылку и diff. Результаты и ограничения обязательно фиксировать в PROGRESS.md.

## 6. Быстрый цикл GitHub, диагностика и безопасность ветки

1. Перед редактированием получить актуальный branch ref/HEAD и соответствующий tree. Проверить diff от последней кодовой базы в PROGRESS.md; читать лишь нужные изменённые пути.
2. При наличии GitHub API/connector: собрать связанные изменения нескольких файлов в одном tree на основе текущего base tree, затем create_commit(parent=head) и безопасный update_ref с expected_sha=head; проверить результат чтением новых файлов и ref. При изменившемся HEAD заново прочитать diff и согласовать, не переписывать чужие правки.
3. Если GitHub требует разрешения, ждать обычное подтверждение «Разрешить один раз» от пользователя. Не запрашивать «Всегда разрешать», не обходить контроль доступа. Ни main, ни Lovable-managed AGENTS.md не трогать.
4. Большой пакет кода завершён, когда тесты + web + Android APK реально прошли и сохранены. Если CI красная — найти конкретный failed step/лог, исправить первопричину и повторить; не называть пакет проверенным до зелёного результата.
5. После проверки записать фактическую работу в PROGRESS.md, сохранить его в той же ветке. При обычном запросе о проекте журнал обновляется **даже без изменения кода**. Для документационного изменения прогресс функций остаётся прежним.
6. Если основная задача заблокирована, записать конкретный блокер и перейти к независимому P0/P1 из PROGRESS.md; не тратить запуск на повторные бесплодные попытки.

**Только для пользовательских проверок:** установка APK на личный телефон, сценарии на двух физически отдельных устройствах и специфические OEM-прошивки отделяются от программного списка незавершённых задач. Не понижать процент уже проверенной программной работы из-за отсутствия доступа к устройству пользователя.

## 7. Разделение ролей документов

- **AGENTS.md:** существующие инструкции Lovable и проекта; сохранять без изменений.
- **AGENTS2.md (этот файл):** долгосрочные правила разработки и ключевая карта файлов; обновлять только при изменениях архитектуры, инструментов, постоянных требований и ограничений.
- **PROGRESS.md:** единый постоянно обновляемый журнал с текущим HEAD, багами, тестами, сборками, процентами по всем 20 направлениям, приоритетами и точкой продолжения. **Обновлять при КАЖДОМ запросе по Trivo Chat Elite**, даже без напоминания и при нулевых изменениях кода. Не создавать альтернативный журнал.

---

## 8. Как мы работаем по всем направлениям

**Обязательный текст пользователя, сохранённый дословно, без правок:**

Возьми максимум работы по всем направлениям проекта и делай по этому правилу:

1. Не перечитывай весь проект, если нужный контекст уже известен. Изучай только необходимые файлы и связанные участки кода.
2. Не запускай отдельную APK-сборку после каждого мелкого изменения. Объединяй изменения в крупные логические пакеты.
3. Самостоятельно объединяй взаимосвязанные задачи в крупные блоки. Выполняй максимально большой объём реальной разработки за один запуск.
4. Сначала занимайся наиболее незавершёнными направлениями и отсутствующими функциями. Критические ошибки, зависания, безопасность и риск потери данных имеют наивысший приоритет.
5. Не трать время на длинные промежуточные отчёты. Кратко сообщай о существенном прогрессе, но основное время уделяй коду.
6. После каждого крупного пакета обязательно проводи автоматические тесты и полноценную сборку приложения. Если проверки выявили ошибки, исправляй их и повторяй.
7. Показывай готовность каждого направления, прирост в процентах или долях процента и общую готовность. Повышай показатели только за реально выполненную и проверенную работу.
8. Если одна задача заблокирована, не зацикливайся. Переходи к другим доступным направлениям.
9. Не останавливайся после первого успешно выполненного блока. Последовательно переходи к следующему, пока позволяют инструменты и ограничения текущего запуска.
10. Сохраняй изменения только в согласованной рабочей ветке GitHub. Не трогай main без моего разрешения.
11. Не включай в незавершённую программную работу действия, которые технически не можешь выполнить, например установку APK на мой телефон. Завершай доступную работу в коде, проводи автоматические проверки и сборку. Проверки, которые должен сделать я, указывай отдельно, не снижая из-за них процент готовности программной части.

Главная цель: максимальное количество полностью реализованных и автоматически проверенных функций за один запуск, а не максимальное количество коммитов, отчётов или мелких исправлений.


## 9. Обязательные правила планирования ресурсов и завершения разработки

Утверждено пользователем 2026-11-30. Применять при каждом цикле разработки совместно со всеми действующими правилами разделов 0–8. Эти требования дополняют, а не отменяют прежние инструкции.

1. Использовать сохранённую точку остановки в PROGRESS.md вместо повторного изучения всего проекта.
2. Заранее распределять доступные ресурсы по действующему двухэтапному режиму раздела 10: на этапе 1 ориентировочно 80% на реальную разработку по всем разрешённым незавершённым направлениям и 20% на исправление ошибок; если ошибок нет, 100% на разработку. На этапе 2 приоритет — комплексная стабилизация и подготовка к выпуску. Критические уязвимости шифрования, конфиденциальности, хранения ключей и сохранности переписки имеют приоритет на обоих этапах. Прежняя пропорция 50/50 заменена по согласованию с пользователем 2026-11-30; она больше не действует.
3. Объединять взаимосвязанные изменения в крупные законченные пакеты.
4. Проверять изменённый код перед отправкой в GitHub, если это технически доступно. Особое внимание уделять шифрованию, Tor, передаче сообщений, хранению данных и нативной части Android.
5. Оставлять достаточно ресурсов для сохранения кода, обновления PROGRESS.md и, при изменении архитектуры, ARCHITECTURE.md.
6. Проводить одну полноценную итоговую Android-сборку на законченный пакет вместо множества промежуточных. Не сокращать обязательные проверки криптографии, сетевого взаимодействия, доставки сообщений и сохранности данных. При ошибке исправлять её и повторять необходимые проверки.
7. Заранее учитывать технические лимиты обращений к GitHub и сохранять резерв для завершения работы, коммита и обновления документации.
8. Сначала доводить начатую функцию до рабочего состояния, затем переходить к следующей. При техническом блокере сохранять выполненную работу, записывать причину остановки и переходить к другой доступной задаче.
9. Перед изменением кода изучать только непосредственно связанные функции и их зависимости. При изменениях безопасности обязательно учитывать связанные компоненты шифрования, Tor, сетевых протоколов, хранения ключей, сообщений и передачи файлов.
10. Отдавать приоритет задачам, которые одновременно продвигают несколько незавершённых направлений, не снижая уровень безопасности и надёжности приложения.
11. Исправлять первопричину ошибки, а не её последствия. Не отключать функции, не ослаблять тесты, шифрование, защиту личности пользователя и конфиденциальность переписки ради успешной сборки.
12. Не начинать новые задачи, если оставшихся ресурсов недостаточно для сохранения текущего кода и обязательного обновления журнала PROGRESS.md.

### Согласованное применение действующих правил

- Распределение ресурсов по разделу 10 — план программной работы, а не требование искусственно создавать ошибки или повышать проценты. Критические уязвимости и риски потери данных устраняются в первую очередь; безопасность важнее пропорции. На этапе 1 при отсутствии ошибок после необходимых проверок весь бюджет программной работы направлять на развитие. Резерв на проверки, сохранение и документацию обязателен на обоих этапах.
- Все незавершённые направления означают все разрешённые к разработке направления: №1 и №13 остаются на паузе по разделу 3. Не изменять их без отдельного разрешения пользователя. Сохранять все 20 направлений в отчётности, не начислять неподтверждённый прогресс.
- Точечное чтение не отменяет обязательного чтения инструкций, сверки HEAD, проверки зависимостей и инвариантов безопасности. Если изменение затрагивает общий интерфейс, проверять всех вызывающих, совместимость и связанные тесты по разделу 4.
- Одна полноценная итоговая сборка относится к завершённому кодовому пакету; адресные проверки до отправки и повторные проверки после исправления ошибок обязательны при технической доступности. Для чисто документационных изменений действует исключение раздела 5: не запускать лишнюю APK-сборку. Недоступные проверки отмечать честно; не считать пакет проверенным до обязательного успешного CI. Проверки на личном телефоне пользователя отделять от программной работы.
- При блокере сохранять только безопасный завершённый объём работы в согласованной ветке; не публиковать заведомо сломанный код или несовместимую незавершённую функцию. Фиксировать точную причину, сохранённый объём и следующую доступную задачу в PROGRESS.md. Продолжать лишь при наличии резерва для завершения и сохранения.
- Не менять main, AGENTS.md, опубликованную историю, доступы и другие проекты. Соблюдать все прежние ограничения приватности, защиты ключей, onion identity, ACK, tombstones, резервных копий и офлайн-функций. PROGRESS.md обновлять при каждом запросе по проекту, ARCHITECTURE.md — при архитектурных изменениях. Ограничения инструментов не оправдывают обход контроля доступа или выдуманные результаты.


## 10. Обязательный двухэтапный режим разработки и выпуска

Утверждён пользователем 2026-11-30. Текущий режим: этап 1. Этот раздел заменяет только прежнюю пропорцию 50/50 и уточняет сроки углублённой стабилизации; все остальные требования разделов 0–9, архитектуры, приватности и безопасности остаются обязательными. При конфликте безопасность, целостность данных и обязательные проверки важнее темпа и распределения ресурсов.

### Этап 1. Завершение функциональности

- Основная цель — полностью реализовать согласованные функции всех незавершённых направлений, а не бесконечно повторять аудит уже работающего кода. Ориентир программного бюджета: 80% развитие и 20% исправление обнаруженных ошибок; если ошибок нет, 100% развитие. Это не жёсткий лимит: критический или блокирующий дефект может потребовать больше времени, вплоть до всего цикла. Резерв на проверки, сохранение, PROGRESS.md и при изменении архитектуры ARCHITECTURE.md выделять заранее.
- Начинать с точки остановки PROGRESS.md, выбирать крупные связанные пакеты, доводить функции до рабочего состояния с реальными читателями/писателями, обработкой ошибок и нужными тестами. Не засчитывать заглушки, изолированные прототипы или неподключённые модули как готовую пользовательскую функцию. Приоритет задачам, продвигающим несколько направлений. №1 и №13 остаются на паузе; все 20 направлений остаются в отчётности.
- Не откладывать до этапа 2 критические уязвимости, утечки, ослабление шифрования, нарушения Tor/подлинности личности, повреждение или потерю ключей, переписки, резервных копий и вложений, ошибочные ACK, нарушение запретов удаления/потребления, блокирующие падения/зависания, неработоспособность изменённой функции, регрессии обязательных проверок и ошибки сборки. Исправлять первопричину немедленно, не ослабляя тесты, шифрование или конфиденциальность. При техническом блокере сохранять только безопасную завершённую часть, фиксировать блокер и продолжать независимую задачу при наличии резерва. Не публиковать заведомо сломанный код.
- Сохранять необходимые адресные проверки до отправки при технической доступности, автоматические регрессионные тесты для каждого нового или изменённого поведения и одну полноценную итоговую Android CI/сборку на законченный кодовый пакет по разделам 4–6. При ошибке исправлять и повторять необходимые проверки. Не сокращать обязательные проверки криптографии, Tor, сетевых протоколов, передачи и подтверждения сообщений, хранения ключей и данных, миграции, backup/restore и нативного Android. Не отключать или обходить проверки для ускорения. Если проверка недоступна, честно отмечать ограничение; не считать пакет полностью проверенным без успешного CI на соответствующем SHA. Для документационных правок сохраняется исключение раздела 5.
- На этап 2 допустимо переносить только неблокирующие дефекты, косметические недочёты, дополнительные оптимизации и расширенную комплексную проверку, не необходимые для безопасной работы текущего пакета. Каждый перенесённый пункт фиксировать в PROGRESS.md с описанием, затронутым направлением, приоритетом/риском и критерием исправления; не скрывать дефекты и не переносить неизвестные риски безопасности автоматически. Если неблокирующая ошибка мешает завершению функции или обязательной проверке, она подлежит исправлению на этапе 1.
- Отдельно фиксировать функциональную готовность и остаток стабилизации; прежние 20 инженерных процентов не завышать и не пересчитывать произвольно. Успешная debug APK не означает готовность production release. Проверки на личных устройствах пользователя отделять от доступной программной работы.

### Переход к этапу 2

- Переходить после фактической реализации согласованных обязательных функций всех разрешённых направлений, их интеграции и прохождения необходимых автоматических проверок и итоговой Android-сборки на соответствующем кодовом SHA. Не требовать искусственных 100% чисел для перехода, не считать паузу №1 и №13 препятствием к завершению этапа 1 и не переносить недостающие обязательные функции в список косметической стабилизации.
- Записать в PROGRESS.md завершённые функциональные блоки, фактические доказательства, оставшиеся неблокирующие дефекты и план комплексной стабилизации. Не объявлять готовность к публикации на основании завершения этапа 1.

### Этап 2. Комплексная стабилизация и подготовка к выпуску

- Основной бюджет направлять на исправление накопленных дефектов и углублённые комплексные проверки всех разрешённых направлений: безопасность/приватность, криптография, Tor, доставка, ключи, история, одноразовые вложения, резервные копии/восстановление, устойчивость к сбоям и перезапускам, производительность, память, энергопотребление, совместимость Android 7–17 и интерфейс. Не добавлять несогласованные функции; если обнаружена незавершённая обязательная функция, довести её до рабочего состояния и повторить затронутые проверки.
- Использовать реальные автоматические и интеграционные проверки, сохранять обязательные проверки и итоговую сборку. Отдельно проверить доступные условия production/release, не выдавать debug CI за проверку production APK. Не заявлять проверку версии Android или реального устройства, которой не было; пользовательские проверки указывать отдельно.
- Готовность к выпуску объявлять только по фактическим результатам: обязательные функции завершены, критические и блокирующие дефекты устранены, согласованный backlog исправлен, обязательные проверки и соответствующая итоговая сборка успешны, ограничения и остаточные риски прозрачно зафиксированы. Не обходить приватность или безопасность ради срока выпуска.

На обоих этапах сохранять согласованную рабочую ветку, не менять main и AGENTS.md, не переписывать историю. PROGRESS.md обновлять при каждом запросе, ARCHITECTURE.md при изменении архитектуры. Не расходовать резерв на лишние проверки или новые задачи, которые невозможно безопасно завершить и сохранить.


## 11. Постоянный компактный формат отчёта

- Порядок: подтверждённая общая готовность, выполненная работа, сборка и документация, все 20 направлений, в самом конце название Trivo Chat Elite и кликабельная ссылка GitHub.
- Обязательный вид графика по образцу пользователя от 2026-12-02: единый вертикальный список всех 20 направлений именно Trivo Chat Elite. Каждая строка: исходный номер и название слева, непосредственно под названием тонкая горизонтальная полоса на единой шкале 0–100%, справа текущий подтверждённый процент и отдельный прирост за текущий цикл. Подтверждённые 100% остаются в списке навсегда и всегда стоят первыми; их название, полоса и процент зелёные. Далее активные незавершённые строго по убыванию процентов, при равенстве по исходному номеру. Незавершённые полосы нейтральные серо-синие; положительный подтверждённый прирост зелёный (+N%), без изменений ровно 0. №1 и №13 на паузе внизу с исходными номерами и процентами. Не перенумеровывать, не удалять, не группировать в отдельные списки, не подменять направления примерами из скриншота. Под графиком счётчики завершённых/активных/пауз и общая подтверждённая готовность. В чате использовать реальные горизонтальные полосы, не таблицу вместо графика; в GitHub Markdown — переносимый текстовый эквивалент полос (▰/▱), поскольку GitHub не гарантирует поддержку произвольных цветов HTML. Актуальный набор данных хранить в PROGRESS.md, раздел «Актуальный график направлений», обновлять при каждом цикле вместе с приростами и подтверждённой базой. AGENTS2.md и ARCHITECTURE.md содержат постоянный контракт оформления и ссылку на единственный источник данных; не дублировать изменчивые проценты. Изменение оформления само по себе не является разработкой и не повышает проценты.

- Управление отложенной отправкой: ScheduleSheet + ChatRoom + MessageInput используют metadata-only страницы listChatSchedules/cancelChatSchedule в outbox.ts и scheduled-policy.ts. Не выводить ciphertext/текст в списке, не считать отменой уже начатую передачу. Проверка архивных форматов остаётся ограниченной проверкой заголовка, не антивирусом.

- Восстановление: SettingsPage использует listAvailableBackups и явный filename либо source picker в backup.ts; не подменять выбранный файл последней копией, не отключать проверку размера/пароля/identity. При чтении истории учитывать tombstone/retention также для legacy и media-only записей.

- Повтор профиля Tor: перед отправкой profile_update проверять актуальный durable local profile/owner, старый revision переупаковывать только через queue-only compaction, неизвестное/повреждённое состояние удерживать. Повторные notification callbacks ограничены in-memory dedup на время workspace; не считать это нативной гарантией после process death.

- Отложенные исчезающие сообщения: immutable deleteAt вычисляется от scheduledAt по сохранённым настройкам чата при создании, входит в AAD при наличии, не продлевается retry и одинаков для mounted/headless. Удалять истёкшую native запись только после аутентификации и CAS. Старые schedules без deleteAt сохраняют прежнюю семантику.

- Одноразовые вложения не должны создавать обычный preview URL при отправке, автоматически скачиваться для UI, появляться в Media Hub или передаваться наружу/пересылаться через обычные действия. Проверять durable message/tombstone перед share/forward. Голосовые применяют тот же oneTime/silent режим, неподдерживаемый документ не отправлять как одноразовый.

- Маскировочный трафик: выбирать ограниченное число уже reachable canonical peers (без расшифровки всей книги контактов), проверять активное членство/блок/opt-in/owner до отправки; один cover frame за вызов, без новых probe. Автозагрузка медиа учитывает системный saveData и fail-closed при недоступных настройках. Не считать cover гарантией анонимности.

- Native inbound replay: NativeInboundReplay owns one generation/single-flight, stops late page/ACK callbacks, and account wipe must wait for the active replay before DB deletion (timeout aborts wipe). Keep real integration tests for commit-before-ACK, paging past failures and stop/wipe; no claim of full native user outbox.

- TransportStartup + stopTransport serialize native startup/stop, cancel late startup and wait for tracked maintenance/dispatch before account wipe. No restart in the same WebView after destructive wipe begins; restart required after failed wipe. This does not replace full independent app-task shutdown or native autonomous user dispatch.

- Chat summaries are a cache: getChatMeta/getAllChatMetas and new summary writers validate source row, route, tombstone, retention and consumed/one-time state. Clear stale cached text by exact snapshot CAS; missing source ID may not disclose legacy preview. Never remove message history as a side effect of preview cleanup.

- Reaction handoff: canonical current local intent and sealed outbox frame transfer ownership in one Dexie transaction; mark outboundPending=false before socket/ACK. Do not re-enqueue completed intent when frame is absent. Chat UI uses scoped subscriptions and disables concurrent local picks; no remote protocol change.

- Media preview lifecycle: sender and receiver ordinary object URLs must be registered/revocable via media-store; revoke also invalidates unresolved ordinary preview flight. Single-use viewer loads validated bytes without ordinary URL, verifies parent before fetch, consumes durably before creating isolated URL. Known formats checked by bounded headers, never claim malware-free.

- Optional Tor dummy frames share a process-local socket attempt budget (60s minimum interval, 30 per rolling hour, includes failures) at onionSendCoverFrame admission. Yield to due durable outbox and tracked dispatch/downloads; storage errors deny cover only. System saveData disables optional padding/cover. No limit applied to real messages; no anonymity guarantee.

- BackupOperationGate: serialize manual/automatic export, restore and rotation by rejecting competing operations in the same WebView. Close admission and wait for active operations before account wipe; timeout aborts deletion. Never publish V2 ciphertext larger than importer limit. Rotation counts valid complete automatic files only and always preserves just-written archive, even after clock correction.

- Profile photo selection uses bounded local raster decode/re-encode, never shares original photo bytes/EXIF, and must fit existing 65536-character wire limit. Profile UI reflects committed local state, one edit at a time, scoped to the mounted identity. All profile publication paths share the per-peer revision cooldown.

- Before database/Keystore wipe, close LocalMaintenanceGate admission and drain tracked history/media migrations and periodic cache eviction; timeout aborts destruction, ordinary monitor stop remains restartable. Notification settings reflect durable writes; restrictive global changes invalidate late alerts, wait submitted native schedules and clear pending/delivered notifications. Report failed cleanup; do not claim OS notification history was erased.

- Scheduled management displays metadata-only queue state (future/due/wait/retry/expired/recovery) and committed local invalidations, not a delivery guarantee. Only explicit cancellation can delete a selected pending row; expired rows retire after authentication. IdentityProvider owns the sole expiry watchdog; stop/drain its tracked purge before account deletion. Do not restore duplicate workspace expiry timers.

- Tor queued recovery shares a bounded three-peer drain coordinator between reconnect and polling; cap each peer pass at 16 attempts, preserve per-peer creation order, recheck due time in polling and stop before new attempts on shutdown. Fresh direct dispatch still uses per-frame single-flight; do not claim a global cap on all socket traffic or an autonomous native user queue. Native queued send/probe captures the current service before executor admission and rejects a replacement service.

- Organization records (folder assignments, favorites) now migrate in-place to authenticated Android local records; key inventory must detect their envelopes even if damaged. All current consumers use committed CAS updates. Explicit favorite choices override legacy per-chat favorite fallback; do not restore dual writers. Group names remain legacy localStorage; no full DB encryption claim. Account wipe closes/drains organization storage operations.

- Folder catalog joins the protected organization inventory; legacy localStorage is removed only after committed matching catalog readback and no observed conflicting source. Folder screens subscribe to one committed catalog, with stable IDs, system folder protected and failure visible. Emergency panic uses the same expiry/preference-migration shutdown barriers as normal wipe. Keep organization key acquisition on the statically imported shared key path (build-474 concurrent mock failure); do not bypass the failing test.

- Portable encrypted backups may carry validated folder catalog, memberships and favorite choices as an optional organization extension. Do not export device-bound envelopes or deleted-folder membership rows. Restore keeps existing folder names/order, local membership decisions and explicit favorites, adds missing groups, rejects foreign identity without authorized transfer. A nonempty organization blocks fresh-device identity replacement. Restore spans independent committed stores; do not claim global atomicity.

- Legacy reactions migrate in bounded batches into canonical lifecycle rows, existing canonical states (including null removal) always win, use inert revision 1 and never create outbound events. Preserve unresolved parents and malformed original snapshots; compare-and-swap the legacy key only after Dexie commits. Archive migration runs before the Dexie snapshot; unresolved parents remain local and are not portable. Account wipe closes and drains this migration; do not claim reaction metadata is encrypted at rest.

- Legacy unresolved reaction snapshots are authenticated under the existing Android local key and original settings key; detect damaged envelopes during key inventory, never treat failed decrypt as empty. Portable reaction history is inert: strip old outboundEventId and outboundPending on archive/export and restore, validate canonical row identity and live parent in merged Dexie before importing. Existing canonical current rows win. No claim of encrypted canonical reaction metadata.

- Portable lifecycle authority must be validated by reserved primary key as well as chatKey index, on import and export. A damaged reserved row must not be reclassified as ordinary history. Restore checks canonical deletion keys for reaction-only parent IDs too. CI adds one bounded real Chromium IndexedDB scenario using fresh synthetic data and existing Bun/runner Chrome, no new package; do not claim Android Keystore/native bridge coverage from desktop browser integration.

- Canonical Android reactions protect emoji/null using AES-GCM bound to canonical key and revision. Route, revision, actor and dispatch metadata remain readable. Prepare/decrypt outside transactions; recheck exact current snapshot before toggle/handoff/retry commit. Remote inbound and portable restore prepare ciphertext before transactions; legacy migration and bounded monitor respect parent/deletion authority. Key inventory and portable export must detect even damaged envelopes. No claim of full DB encryption.

- Offline speech uses Vosk 0.3.75 native CPU inference, pinned official EN/RU model archives verified at build time, bundled model assets, local same-origin blob only, explicit language choice, bounded 120s/16MiB input and chunked PCM, one cancellable job, no network fallback or audio file writes. Kazakh model remains unbundled until verified. Never claim runtime success solely from APK packaging; model and actual recognition must be verified. Account wipe cancels and closes admission.

- Build-481 failure: small models do not require graph/words.txt; validate acoustic/configuration files and HCLG or HCLr+Gr graph, preserve pinned SHA256. Kazakh 0.15 pinned to independently corroborated digest, Apache 2.0, not 0.42. Model cache compares bundled version, Vosk AAR explicitly selected. Speech cancellation aborts stalled bridge awaits; late audio buffers are wiped and pending decodes block overlapping decodes. Media URL revocation and account wipe invalidate transcript cache and visible panels. CI reuses existing API35 runner for one actual model/inference scenario, generated synthetic English speech and RU/KK silence; no manual phone/emulator task, no claim of RU/KK accuracy from silence.

- Build-482: all three pinned offline models prepared; Kotlin stdlib duplicate classes in generated Cordova AndroidTest module. Kotlin runtime alignment is root-wide (all modules, including generated ones), using existing kotlin_version; retain existing tests. Speech cap is now 300s and 16MiB compressed, existing decoded sample and native PCM limits remain bounded; reuse mono 16kHz decoded buffer, avoid duplicate full recording. Timeout 10min; all three UI languages use the common duration. No cloud fallback, no manual device task. Exact CI/runtime evidence still required.

- Completed attachment readers are single-flight per reader; closing invalidates in-flight reads including legacy and post-Dexie authorization awaits. Zero temporary crypto plaintext/key-copy buffers and rejected output where possible; Blob/string/internal platform copies are not guaranteed erased. Preserve existing AES-GCM format and portable backup compatibility.

- Notification recheck includes durable removed-contact and consumed-media primary keys and exact attachment ID, including after permission awaits; malformed one-time flags deny preview. Audio stream read accepts optional AbortSignal, cancels without awaiting a stalled producer; speech fetch/read are abort-raced and late owned buffers discarded. No new native queue, no cloud fallback. Build-483 proves English synthetic speech inference and RU/KK model load only, not accuracy or five-minute runtime.

- Scheduled expiry maintenance wakes independently of delivery backoff. Authenticate before CAS deletion; failed expiry cleanup uses separate optional 60-second retry metadata, preserving attempts and deadline. A backwards clock correction cannot reauthorize delivery after a failed expiry cleanup. One wake planner per dispatch cycle; UI save admission synchronous and scoped to chat. No native autonomous sender or queue introduced.
