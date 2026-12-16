# ARCHITECTURE.md — Trivo Sync Elite (Trivo Chat)

## Актуальная архитектура и маршрут разработки (2026-12-03)

> **Правило чтения №6 (уточнение пользователя):** читать только описание той части приложения, над которой предстоит работать, и непосредственно необходимые зависимости, интерфейсы и инварианты. Не перечитывать всю архитектуру. **№3:** неизменившийся AGENTS2.md использовать по известным инструкциям при подтверждённой неизменности файла. **№5:** PROGRESS.md читать только актуальную сводку, оставшиеся задачи и точку остановки, без повторного чтения истории. Полный контракт в AGENTS2.md; технические инварианты и архив сохраняются.

- Действующий рабочий контракт: начало AGENTS2.md; текущее состояние, проценты и следующий пакет: верх PROGRESS.md. Старые разделы ниже сохраняются как история; не использовать старую оценку plaintext/офлайн речи вместо фактических новых адаптеров и кода. Android Keystore AES-GCM защищает тело/редактирование/часть метаданных истории, профили, реакции, медиа и ряд настроек; полного сокрытия query-required метаданных нет. NativeInboundQueue и native ACK существуют; автономный outbound при закрытом WebView остаётся незавершённой задачей.
- CI: независимая job audit (тот же inventory + полный ESLint report) и build (unit, TypeScript, real IndexedDB, Web, Android JVM, APK и instrumentation, SDK, signature, Tor ABI). Build создаёт один набор APK и SHA256SUMS с исходным SHA; три matrix jobs API 29/33/35 скачивают тот же immutable artifact и проверяют хеш манифеста/файлов и source SHA. На API35 остаются offline speech, SecureVault и NativeBridge instrumentation. Publish зависит от всех job, повторно проверяет тот же артефакт и target_commitish exact source SHA; prerelease APK как раньше. Signing key остаётся только в build; глобальная сериализация workflow для стабильного signer не снимается. Artifact retention 1 день, compression 0; при истечении повторить полный workflow. Audit-only ручной режим не выпускает APK, документационные изменения только трёх рабочих документов не запускают APK.
- Параллельность CI не означает параллельную несовместимую запись кода/БД. Все границы безопасности, форматы, миграции, разрешения, протокол и функции сохраняются. Изменения в этом пакете относятся к разработке/CI, не к производительности приложения на телефоне. Измерить фактическое время нового CI; исходный Build-518 ~9:34, матрица потенциально сокращает wall time, но добавляет передачу ~214 МБ APK и runner quota cost.

### Исправление restart и перенос исходного срока уведомления (2026-12-16)

- Native replay start is passive, ordinary poll in a superseding generation and explicit arrival wake request fresh work behind the existing flight; revoked pages never commit. Existing regression retained.
- Notification retention passes the original in-process monotonic expiry from authenticated incoming event to native/browser admission, final privacy read and posted expiry timer. The wall deadline still applies. Native expiry tracking does not require a separate recheck callback.
- Peer retry fairness cursor generation is revoked on reset; late old attempt cannot recreate a cleared cursor. Existing sealed queue and ACK ownership remain unchanged.

### Неизменяемый срок уведомления и восстановление native inbox (2026-12-16)

- Incoming notification preparation and OS posting retain their original elapsed retention limits. The original incoming recheck remains authoritative across metadata reads; browser and native posted expiry use the admission deadline rather than extending it after delayed preparation. No new notification store.
- Native inbox restart records a fresh generation wake while the old commit settles, even without an explicit arrival event. Existing commit/ACK fence and single flight remain.
- History queue compaction and legacy reaction repair check current admission at the durable mutation boundary, with existing transaction rollback on revoked compaction.

### Ограничение допуска cover и отложенного ответа (2026-12-16)

- Optional cover peer permission reads now have an independent single-flight five-second budget, and both idle and peer readers enforce monotonic elapsed deadlines even if timeout callbacks are delayed. Stalled reads cannot accumulate or grant late permission. Existing budget, real traffic priority, session and reachability checks unchanged.
- Scheduled local support rejects elapsed-late responses and checks the cancellation signal with the existing runtime guard before history admission. Committed durable effects remain authoritative; no additional sender or storage change.

### Восстановление сборки и прямой PCM 22,05/24 кГц (2026-12-16)

- CI speech fixture generation installs espeak-ng only from the runner's official Ubuntu sources when absent; authenticated repository verification and failure gates remain enabled. No system source mutation, no skipped fixture.
- Direct offline PCM16 WAV accepts 22.05 and 24 kHz mono/stereo, using exact 441:320 and 3:2 sample-time units with bounded phase-aligned one-second chunks. Existing 44.1 kHz helper, other direct rates, buffer wiping and fallback stay unchanged. This does not establish real Kazakh recognition accuracy.

### Восстановление входящих, одноразовый просмотр и реакции (2026-12-16)

- Raw encrypted inbox recovery reset revokes the generation and cursor before asynchronous reads complete. Old work cannot admit later rows or advance the new cursor; valid ordered bounded pages continue existing recovery. No change to durable frame ownership, commit or ACK.
- One-time viewer rejects native protection success beyond its elapsed admission deadline, cancels the preparation lease on failure, and checks cancellation before native enable. The original native owner remains fenced until actual flag cleanup, not merely the UI timeout.
- Reaction page recovery captures selected canonical peer leases before concurrent workers, checks the same lease across row read and existing outbox handoff, and direct broadcast captures before identity lookup. Durable revision, parent, actor and membership checks remain authoritative. No additional dispatcher.

### Восстановление публикации после разрешения и проверка EBML (2026-12-16)

- History protection reconnect/recovery claims are acquired in the existing per-peer serial publication after exact choice, membership and repeated permission reads; skipped work cannot consume the cooldown and rejected queue admission releases its own token. Explicit outbound permission wake clears both history/profile advisory cooldowns before existing readiness recovery. Durable permissions, sealed outbox, revision and membership guards remain authoritative.
- Actual-size WebM/Matroska inspection validates the known EBML header extent and visible child sizes, rejecting invalid or duplicate visible DocType; complete visible header requires WebM/Matroska DocType. Unseen bytes and segment contents remain unverified; no decode or antivirus claim.

### Независимое управление расписанием и проверка ISO BMFF (2026-12-15)

- ScheduleSheet starts the metadata-only list and advisory recipient permission hint separately. A five-second elapsed deadline yields unknown permission, never authorization; cancellation is independent and the existing durable retry/send guards remain authoritative. Individual action completions are fenced by panel epoch, without cancelling committed writes.
- Actual-size ISO BMFF validation walks complete top-level headers within the existing 2048-byte prefix, checks 32/64-bit and zero-size extents and UUID/ftyp minimum headers against actual file length. Payload and out-of-prefix boxes are not parsed or claimed verified. Existing preliminary header-only checks remain; no decoding, extraction or antivirus guarantee.

### Своевременные уведомления и прямой WAV 44,1 кГц (2026-12-12)

- Initial incoming-notification policy and optional contact metadata reads use the existing monotonic five-second snapshot budget. Failed initial privacy read suppresses posting; failed optional metadata uses generic app name. Expiry/teardown are checked before handoff, existing final native/browser privacy check remains authoritative. No OS write timeout or durable owner change.
- Offline speech accepts direct PCM16 RIFF/WAVE mono/stereo at 44.1 kHz. Full 16000-output-sample chunks align to 44100 input frames; exact 441:160 weighted averaging produces 16 kHz including final partial sample. Existing direct rates, Web Audio fallback, buffer wiping and native cancellation remain. No new model or cloud recognition; real KK recording fixture remains open.

### Границы отложенной отправки, восстановление защиты и очистка аудио (2026-12-12)

- Scheduled runtime revocation is checked after database open and at compare-and-mutate read callback; expiry cancellation and support/preview reconciliation receive current runtime or attempt guard. Batch operations stop admission on transfer. In-flight committed effects are not rolled back; transfer still awaits the serialized mutation tail.
- Backup merge emits a metadata-free local history-protection restore wake only after a new local authority row commits. Existing readiness recovery re-reads durable choice and permissions; no additional sender or authority.
- Offline speech opts into wiping exclusively consumed fetch chunks after assembling independent compressed bytes, overflow, cancellation or failure. Early rejected response bodies are cancelled without awaiting a stalled producer. Default shared waveform response buffers are not mutated.

### Исправления уведомления о членстве и восстановления защиты/очереди (2026-12-12)

- History restore emits membership addition for newly committed non-revoked contacts only after the Dexie transaction, in addition to existing revocation and privacy events. These events invalidate/recover existing subscribers; no direct permission grant or new dispatch owner.
- History-protection recovery captures selected page peer membership before concurrent workers start; a removed/re-added peer cannot gain a new lease inside an old waiting job. Existing per-peer queue/permission/revision gates remain.
- Native inbox read deadline starts before the bridge call; elapsed expiry at actual settlement retains a fresh wake even if the timer callback was delayed. No late payload commit, no overlapping reads, no change to commit-before-ACK.

### Ускорение живой очереди входящих и структурная проверка ZIP (2026-12-11)

- Raw encrypted Dexie inbox live maintenance continues only productive full 16-row pages, up to eight per tracked recovery lane with 50ms yields; productive budget exhaustion admits next poll immediately, all-failed page retains periodic backoff. Existing stop/identity fences, cursor, per-frame ownership and commit-before-ACK unchanged.
- Tor status and diagnostic count read budgets use monotonic elapsed deadlines at actual resolution in addition to timeout callbacks; late positive evidence cannot certify readiness or queue counts.
- Standard single-disk ZIP central directory fully contained in bounded tail is walked entry by entry. Record length/count, local header pointer and visible local/central name, compression method and compressed extent checked; optional directory signature supported. Large directories/ZIP64 remain partial checks, no extraction/inflation or antivirus guarantee.

### Допуск подготовки архива и принадлежность массовой рассылки профиля (2026-12-11)

- Import pipeline accepts the exact restore-authority verifier, called before media preparation, per selected file and bounded record groups, and immediately before the atomic Dexie merge. Ordinary import requires absence of checkpoint; transfer uses its exact prepared checkpoint. Fresh install revalidates after checkpoint persistence. No cross-database atomic transaction or claim of eliminating the remaining race between independent stores.
- Full profile publication captures membership of all selected peers before bounded workers wait. Remove/re-add invalidates old waiting work; existing current-profile read, durable per-peer permission, sealed queue and independent recovery wake remain authoritative.

### Восстановление чтения и точный переключатель истории (2026-12-11)

- Visible history protection retries failed reads with bounded 1–30 second backoff only for live subscriptions. ChatRoom binds local and remote status to peer, does not toggle unknown local state, and passes the displayed revision to the existing lifecycle transaction for exact comparison. Failed/stale toggle refreshes without modifying authority.
- Native inbox replay bounds only read-only page waits to five seconds. One actual bridge read remains fenced until settlement; late page is discarded and a fresh wake follows. No timeout or abandonment of native removal or database commit.
- Explicit permission sweep schedules its immediate wake without waiting for an outdated read-only timer planner. The generation fence and fireDue single owner still govern dispatch; latest read request is retained after an earlier planner failure. No native sender or second queue.

### Актуальность открытого чата и ограничение чтения Android-уведомлений (2026-12-11)

- Visible history protection uses separate local/remote per-peer subscription lanes. Each owns initial hydration, coalesces subsequent committed invalidations, rejects stale reads and revokes detached lanes. No observer reads for closed chats; ChatRoom relies on these subscriptions. Existing durable enforcement and dispatch authority unchanged.
- Native notification sweep and cleanup use a read-only five-second monotonic snapshot budget. Timeout does not count as successful cleanup; pending snapshot failure still permits the independent delivered cleanup attempt, with the existing durable tray barrier retained. Late snapshots are discarded; no cancellation of already submitted native writes and no new notification storage.

### Допуск восстановления профиля/папок и отмена офлайн-речи (2026-12-11)

- Existing conditional settings put/delete and atomic group CAS accept the same optional read-only authority guard, checked within the write transaction before mutation. Backup profile replacement and verified legacy cleanup, and organization group restore use exact stage checkpoint or required absence. Existing profile committed ciphertext readback before deletion is preserved; unrelated legacy organization migrations retain their original semantics. Not a cross-store transaction or exclusive lock.
- Offline speech checks current cancellation immediately after stage/progress/preview callbacks, before admission to native recognition/finishing and final transcript return. Existing native cancel and sensitive buffer cleanup remain; no cloud or model-format changes.

### Атомарный допуск восстановления и срок приватного просмотра (2026-12-11)

- The existing settings readwrite update and protected-pair CAS accept a read-only synchronous authority guard for a distinct settings key. All required reads complete before any mutation, and a rejected guard aborts the transaction; it is not a retryable pair conflict. Backup preference groups supply the exact transfer checkpoint or required absence, preserving per-record atomic encrypted migration and group settlement. No distributed transaction, new storage, or cross-WebView exclusive lock.
- One-time viewing privacy checks validate the elapsed five-second deadline on successful read completion, rather than relying solely on callback ordering. Existing lease revocation, subscription cleanup and native screen protection ownership remain authoritative.

### Допуск групп восстановления и актуальность защиты истории (2026-12-11)

- Portable preferences check the exact expected checkpoint before admitting the first write and each subsequent four-row group; all admitted writes settle before next admission. Same-account import checks absence of pending transfer. The stage runner passes its exact snapshot to actions and final recovery uses the captured committed checkpoint, not mutable module state. This limits stale admission, not a cross-store transaction or cross-WebView lock.
- History readiness recovery captures a live membership flight before permission reads; combines it with readiness epoch through existing sealed publication, releases on completion, and suppresses errors from revoked work. Existing durable authority and re-add wake remain unchanged.

### Приватность восстановления и независимая обработка уведомлений (2026-12-11)

- New fresh-device recovery requires durable prepared checkpoint before key installation and restrictive privacy writes before Dexie history merge. A failed identity installation still attempts rollback; once target installation succeeds, privacy/history failure retains the prepared checkpoint and recovered identity for the exact authenticated archive retry. New committed checkpoint starts at expiry; legacy committed preferences stage remains readable. This is resumable cross-store sequencing, not a distributed atomic transaction.
- Final recovery release uses the exact completed checkpoint returned by staged recovery, verifies it both before and after fresh retention purge, and deletes only that expected snapshot with the existing CAS.
- Posted notification sweep keeps its four bounded workers; isolated visit failure does not discard remaining eligible rows, but active/cleanup authority can stop admission. All admitted operations settle before the incomplete-sweep error. No OS write timeout, new durable notification store or permission.

### Справедливая фоновая обработка и границы CFB (2026-12-11)

- Native inbox replay uses its existing single continuation for a productive flight that reaches the failed-page cap; entirely failed flights remain bounded and need another wake. Commit-before-ack and stop generation unchanged.
- Scheduled permission sweep alternates its existing primary-key pages with chronological due work, preserving its turn across new permission generations. No additional sender, timer, lease, or storage.
- CFB actual-size inspection requires FAT coverage, aggregate metadata allocation within available sectors, and distinct first directory/mini-FAT/DIFAT/header FAT sector references. No stream extraction or full compound file validation.

### Живые реакции и проверка старых Office-файлов (2026-12-11)

- Reaction display subscription owns initial and later per-chat single-flight hydration, latest request invalidates stale snapshots, independent chats remain independent. Only subscribed chats refresh on committed privacy/membership events or remote reaction updates; local toggles retain their durable handoff. Membership guard captured before handoff reads passes to sealed dispatch; re-add wakes existing recovery loop. Existing canonical parent/intent CAS remains authoritative.
- CFB legacy Office attachment actual-size verification checks version/sector geometry, mini-sector header, directory/FAT/DIFAT counts and in-header FAT sector references. Header-only classification remains preliminary; no extraction, macro or antivirus claim.

### Продолжение входящей очереди и постраничное возобновление расписания (2026-12-11)

- Native inbound replay retains one flight and existing commit-before-native-removal invariant. Productive exhausted budget or wake during second pass schedules a single 50ms continuation, cancelled by stop, no automatic continuation of an entirely failed page scan without an explicit wake.
- Scheduled permission recovery owns a transient primary-key cursor and generation. Early-paused rows are visited in bounded 64-row pages after explicit unblock or committed contact re-add. Existing authenticated per-row CAS, expiry, cancellation and sender remain authoritative; ordinary due rows retain chronological selection, no schema or new queue.

### Независимые счётчики Tor и граница переподключения (2026-12-11)

- Native inbound and committed-ACK diagnostics each own a single actual bridge read; four-second independent read-only timeout yields unknown for the affected journal, does not discard the other journal count, and does not start another call before settlement. Outer session guard unchanged.
- History/profile reconnect callbacks capture the readiness epoch and live membership before any asynchronous reads; the same guard reaches existing sealed queue admission. Old-session and removed/re-added contact callbacks cannot publish under new authority. History re-add wakes the existing recovery pass and discards pending advisory UI reads. No new durable queue or wire format.

### Первичная запись приватности и ограничение ожидания уведомлений (2026-12-11)

- Restore preference batching first completes a single existing authenticated CAS before admitting any other distinct ID; subsequent groups of four await all admitted writes and stop after failure. This corrects Build-612 first-write failure regression; no merge or format change.
- Browser initial privacy check and Android initial permission plus privacy read use the existing bounded read-only deadline before constructing any system notification. A late success cannot authorize posting; actual OS writes/withdrawals retain their existing ownership and are never timed out.

### Подтверждение этапов восстановления и параллельные настройки приватности (2026-12-11)

- Exact existing V1 transfer checkpoint is reread after authenticated archive parsing, before each committed recovery stage, final expiry cleanup, prepared history retry and ordinary history admission. CAS still advances after success; no exclusive cross-WebView lock or cross-store transaction claim.
- Recovery gate displays metadata-only six-stage labels from current checkpoint, updated after durable advancement; no key, archive hash or content passed to the UI.
- Portable chat preference restoration admits four independent distinct chat IDs per group using the existing per-key authenticated CAS; waits for all group writes to settle, stops further groups on failure, publishes privacy invalidation for committed rows. No change to merge precedence or storage format.

### Ограничение планирования отправки и проверка TAR (2026-12-11)

- Existing scheduled wake timer has one serial read-only planner, retaining only newest pending request; existing generation, runtime and batch gates remain authoritative. Transfer revokes pending planning; no second timer or durable queue.
- Tor outbound recovery excludes currently locally deferred peers before per-peer scans, refreshes wall time at lane acquisition; final exact durable retry and ACK authority remain unchanged.
- Explicit TAR Blob verification reads at most the last 1024 bytes, requires two zero records and 512-byte alignment; header-only preliminary check unchanged. No extraction or full archive validity claim.

### Согласованное восстановление ключей и адаптация экранных отступов (2026-12-11)

- One WebView-local serial identity access gate coalesces reads only before a pending exclusive install/erase; no old native-copy repair can cross a recovery write. Exact primary/native wrapper readback after install before history merge, browser keypair readback. Existing recovery checkpoint retained; no cross-store/cross-WebView atomicity claim.
- Native WebView applies union of system bars/cutout/IME on all edges and animation progress via AndroidX, unchanged padding skipped; CSS full viewport sizing falls back to vh when dvh unsupported. No SDK/permission changes.

### Локальный повтор Tor и восстановление зеркала профиля (2026-12-11)

- Native unobserved outbound attempt defers only current peer for 2s monotonic process-local cooldown; durable queue, retry deadline and ACK semantics unchanged. Network epoch replacement/stop clears hints.
- Remote profile hydration and derived summary writes serialize per peer; on failure bounded retry re-reads authenticated current row, retains no extra profile data. Same revision can repair mirror; publish only verified new revision; membership invalidates old work and cancels retries.

### Жизненный цикл одноразового просмотра и ограничение cover admission (2026-12-11)

- One-time viewing UI can cancel or time out awaiting native screenshot protection, but actual flag ownership is fenced until native enable and subsequent disable settle. Existing process-local privacy watch gains a bounded periodic durable recheck; media teardown explicitly pauses and detaches isolated decoder source. No claim of screenshot protection outside native flag.
- Optional cover idle verification uses one bounded in-flight read, denies timeout and late authority; existing native/Dexie queue priority and attempt budget unchanged.

### Финальная дата отправки и подлинность родителей реакций при восстановлении (2026-12-11)

- Scheduled new history/frame writes require due original timestamp at final synchronous commit admission after async authority/preparation. Existing committed history reconciliation unchanged; future clock rollback preserves attempts. No new queue or schedule field.
- Backup reaction merge authenticates existing parents in bounded batches outside Dexie. Exact bidirectional snapshot comparison against committed parent or freshly prepared inserted row; required changed/unverified parent aborts merge, canonical deletion markers still win. Archive reaction remains historical only.

### Локальная обработка WAV и независимые отзывы уведомлений (2026-12-11)

- Direct PCM16 WAV recognition admits 16/32/48 kHz mono/stereo. Integer 2x/3x downsample averages source sample groups including final partial group; bounded output, source/output buffers cleared by current owner; other rates retain Web Audio fallback. No change to recognizer rate or model/language inventory.
- Posted notification sweeps use four independent workers for privacy checks/withdrawals after existing tray snapshot, exact revision/closure gates and all-settled ownership. No abandoning OS writes or adding alert storage.

### Единая сессия записи и проверка завершения PDF (2026-12-10)

- Voice and round-video share process-local capture ownership from permission request through capture/finalization. Failed/cancelled request releases owner; late stream grants still stop without releasing a newer owner. Required track watchdog uses 1s interval plus existing mute grace during preview/recording, independent of chunk arrival; all timers and tracks released on finish.
- Explicit PDF blob check adds bounded 64 KiB final startxref/EOF structure with plausible in-file offset. Header-only policy unchanged for preliminary checks; no full PDF validation, script inspection or antivirus claim.

### Наблюдение Tor и согласованное сохранение профиля (2026-12-10)

- Native send/probe observed operations distinguish null local socket admission or revoked readiness from true/false socket observation; old boolean service callers preserved. Bridge optional reason and existing session guard preserve compatibility. JS durable sender retains retry state on unknown/bridge rejection and does not publish remote offline evidence; real socket failures keep existing backoff. No additional queue.
- Local profile operations serialize load (including legacy migration), edit and restore; edits read persisted current state before existing compare-and-swap. Backup export and network share continue to read authenticated durable profile, not UI cache. No new storage format.

### Защита срока просмотра и финальная очистка восстановления (2026-12-10)

- Recovery-only workspace releases complete checkpoint only after fresh retention purge, even after a long interruption. Protected expiry candidates are authenticated outside the deletion transaction, exact bidirectional snapshot comparison at commit; unverified rows preserved and incomplete sweep reported after healthy deletions. Legacy unbound body formats cannot prove old privacy metadata retrospectively; no new format.
- One-time viewing lease uses the earliest authenticated wall/monotonic deadline, bounded 30-second forward clock recheck and never extends on re-arm. Existing cancellation, privacy subscription and secure window ownership remain unchanged.

### Восстановление просроченных расписаний и приватность уведомлений (2026-12-10)

- Observed-expiry retry marker admits cleanup immediately after backwards wall clock adjustment, even when original scheduledAt becomes future; this is not delivery admission. Authenticated cleanup and tombstone arbitration unchanged. Failed rollback cleanup uses the existing monotonic cooldown, and cover idle cursor includes marked future-index rows. No new durable queue or record field.
- Initial posted-alert privacy verification now shares bounded read-only deadline with existing sweep (five seconds or shorter original remaining expiry). Late approval cannot retain preview; OS cancellation/write ownership is not abandoned.

### Прямая обработка стерео WAV и проверка ZIP (2026-12-09)

- Direct local RIFF/WAVE PCM16 at 16 kHz accepts mono/stereo, validates frame alignment and length, and mixes stereo in bounded integer chunks without decoded float allocation. Original PCM chunks and mixed output are cleared after native append, remaining input on exit. Nonmatching formats use prior decoder, no cloud calls.
- Explicit ZIP/Office Blob format inspection verifies a bounded EOCD tail including maximal comment and ZIP64 locator; validates disk/count/range and visible central header. No entry decompression or full archive safety claim. Other format limits unchanged.

### Восстановление реакций и обнаружение отключения устройств записи (2026-12-09)

- Reaction hydration uses indexed keys only to discover candidates, then direct canonical keys of the authenticated parent participants. Exact row snapshots and parent/deletion authority are rechecked in the final read transaction; canonical presence or change suppresses legacy fallback. A local handoff error emits an in-process wake to the existing readiness/backoff monitor, not a second durable sender.
- Capture data callbacks independently observe required track availability through the same grace timer and cancellation path; missed Android mute events cannot keep a disabled track recording indefinitely while chunks continue. No new permission or format.

### Этапы восстановления аккаунта и защита пустых приватных сообщений (2026-12-09)

- Existing V1 transfer checkpoint accepts optional nextStep only after committed history. CAS advances preferences → expiry → profile → organization → complete after each successful idempotent operation. Legacy checkpoint resumes at preferences, complete only removes checkpoint; crash before step CAS may replay that step. No new database or full multi-store atomicity claim. Existing recovery-only boot and exact archive/identity binding retained. Bootstrap checks retained checkpoint before generating any identity and again before persistence.
- Existing V3 message body binds empty rows with privacy-relevant flags/deadline or consumed state, and the same incremental migration predicate admits legacy rows. Ordinary empty rows and built-in fixture unchanged; same authenticated format and exact snapshot CAS retained.

### Согласованная сессия Tor и независимые проверки связи (2026-12-09)

- Optional networkSession is now carried by JS send/probe to the native bridge; the service builds the token from the exact captured socket generation and rejects mismatches before admission, then checks session/service after I/O. JS treats explicit stale/local-unavailable results and mismatched echoed tokens as unknown presence evidence. Legacy bridges without the optional token remain compatible. Single durable outbound stays in Dexie; no changes to ACK authority.
- Per-peer probe gate shares current flights, bounds concurrent requests at 16, rejects stale flights after epoch invalidation and frees slots on settlement. It does not persist or queue messages; native socket limit remains independent.

### Статус Tor, приоритет реальной доставки и объединение профилей (2026-12-08)

- Existing status lane uses BoundedTorStatusReader with a five-second deadline for read-only native status; no concurrent bridge reads accumulate, late result is not reused, next fresh read after settlement may restore readiness. Existing native status event revision and shutdown checks stay authoritative; timeout is not service absence.
- Cover admission additionally checks the anomalous future retry index range using the same eligibility predicate as real dispatch. Optional traffic remains subordinate to real queue work.
- ProfileBroadcastQueue shares the active result for equal/older revisions, retains only the latest newer pending revision, and propagates existing success/failure. No new durable queue, profile format, dependencies or protocol.

### Восстановление доставки Tor и проверка MPEG-вложений (2026-12-08)

- Existing nextAttemptAt index selects normal due rows plus anomalous future deadlines beyond the bounded five-minute retry maximum, validated against updatedAt. Per-peer selection and final retry admission use the same predicate; existing authenticated frame and result CAS, ACK authority and single Dexie outbox remain unchanged. Already running reconnect flights are joined separately so independent recovery workers do not wait twice for the same peer; bounded concurrency preserved.
- Explicit MPEG attachments with ID3 require a four-byte MPEG frame header at the declared end of the tag (including v2.4 footer). Read through the existing cancellable bounded attachment range, not decompression or full decoding. Truncation and nonaudio rejected; generic file behavior unchanged.

### Возобновление расписания после снятия ограничений и срок уведомлений (2026-12-08)

- Optional privacyPaused hint distinguishes observed privacy pause from ordinary backoff. Included in exact retry snapshot, excluded from unchanged V2 ciphertext context. Explicit unblock signals existing bounded selector; authenticated and currently permitted rows can shorten only their own due privacy pause, with CAS and independent final dispatch checks. Manual retry uses same sender. 64-row bound leaves excess to normal maintenance; no new database, queue, wire format or permissions.
- Active notification expiry checks original elapsed and current wall deadlines, with a maximum 30-second recheck for forward corrections. Backward corrections cannot extend initial elapsed window; OS suspension limits callbacks.

### Запуск расписания после идентификации и статус паузы отправки (2026-12-08)

- Scheduled outbox module imports are dormant. IdentityProvider explicitly starts the existing owner only after local identity and privacy migration; recovery-only boot cannot mount it. Transfer/wipe revoke current WebView runtime, abort active attempt, remove timers/listeners and await serialized mutations. Read-only occupancy remains available for pristine checks, no new durable queue, schema or replacement sender. Restart requires new WebView.
- Metadata-only schedule management reads current recipient restrictions and refreshes on committed privacy changes, distinguishes paused/unknown from available, and hides retry when not available. Actual dispatch continues to authenticate current rows and preferences independently; no early delivery or altered expiry.

### Сквозная приватность восстановления и чтения правок (2026-12-07)

- Live mutable lifecycle read authenticates the parent and validates its canonical chat, then reads exact current parent, lifecycle and deletion marker together after crypto. Lazy edit encryption uses the same compare-and-commit guard; no crypto inside transaction. No mutation of existing history on read failure.
- Restore publishes revocation/privacy signals after the atomic merge; existing view/notification/lifecycle readers recheck current authority, not implicit new sharing consent. Recovery-only import rejects absence of the durable checkpoint before decrypting or merging. Existing backup format and recovery phases unchanged.

### Возобновляемый перенос аккаунта после перезапуска (2026-12-07)

- Existing strict settings store holds CAS recovery checkpoint (encrypted archive fingerprint, original public-key-pair fingerprint, prepared/committed phase). Written before identity install after pristine/stopped gates, advanced after atomic Dexie import, deleted after ancillary merge. Prepared/original repeats pristine transfer; prepared/target replays monotonic merge; committed/target resumes ancillary stores. Third identity/corrupt checkpoint denied.
- Boot gate precedes IdentityProvider and stops transport/notifications, mounting only localized recovery form until successful completion/reload. No secret persisted, no new format, no second durable queue; cross-store operations remain sequential with retry, original archive/password and exact CI required.

### Отзыв доступа к открытому одноразовому вложению (2026-12-07)

- Single-use consume checks current block preference and contact revocation before load and transaction admission. Durable consumption remains terminal and is reported before any post-commit check. The viewing session subscribes to committed privacy invalidations before display, validates the original authenticated message snapshot with its monotonic consumed transition, marker presence, no deletion/revocation, and retention. Coalesced read-only checks fail closed after five seconds, closing the isolated URL via existing secure-view teardown; unsubscribe on cancellation. No second media store or reopening.

### Независимый отзыв уведомлений и FLAC STREAMINFO (2026-12-07)

- Existing authenticated expiry timer now revokes alert tracking directly, closes browser notification or initiates native per-ID withdrawal; stalled privacy reads cannot delay admission of expiry withdrawal. Read-only posted privacy checks have a five-second fail-closed deadline; native schedule/withdrawal ownership and durable cleanup marker remain unchanged. No OS timing guarantee while suspended.
- Bounded attachment inspection verifies the mandatory 42-byte native FLAC STREAMINFO block at the start or after the declared ID3v2 tag, without decoding samples or checking full audio integrity. Existing format checks and byte-range cleanup retained.

### Восстановление доступности камеры/микрофона и прямой WAV PCM (2026-12-07)

- Shared local capture owns required track mute/unmute listeners and a cancellable 3-second interruption timer; usable tracks are required at begin, stop and final callback. Transient recovery clears the timer; sustained mute stops tracks and discards recording. No new permission or background recording.
- Offline speech recognizes canonical local mono 16 kHz PCM16 RIFF/WAVE directly using bounded chunk views of the existing compressed input buffer; validates exact RIFF/data sizes, rate, alignment and duration, falls back to Web Audio for nonmatching formats. Direct PCM and owned audio buffers are cleared, unused decoded source freed after resampling. Existing native Vosk language/session and no-network contract unchanged.

### Ограниченная очередь Tor и публикация текущего состояния (2026-12-07)

- Global outbound recovery keeps one oldest due timestamp per peer, then existing bounded peer workers select at most 65 chronological metadata entries under the peer lane, with cursor wrap and one lookahead. Existing per-frame authentication, exact durable row, 64 examined/16 charged limits and ACK authority unchanged. Reconnect uses same selector; no schema or second queue. Result write checks original observation epoch before updating retry metadata. Still scans existing indexes.
- Native status read is checked at the final synchronous publication boundary against the original revision; foreground restart consumes verified status only.

### Защищённая миграция истории и запись резервных копий блоками (2026-12-07)

- Lazy/background legacy edit and reaction conversion authenticates the parent message before crypto, checks retention and canonical chat/actor scope, and compares the exact previously authenticated body inside the existing transaction. Source rows remain on failure; no crypto inside transactions, no change to delivery or consumed tombstones. Existing bounded maintenance owner wakes on foreground/pageshow and removes listeners at stop.
- Native backup export sends only bounded 4 MiB ASCII chunks of the existing encrypted V2 JSON to the pending file, sequential write/append, followed by existing size/exact content checks and rename. No new archive format or key, no promise of fully streaming JSON or cross-store crash atomicity.

### Восстановление профилей, реакции страницами и Tor cover epoch (2026-12-07)

- Profile recovery attaches existing online/foreground wake only for verified owner and re-reads on explicit re-add. Profile/history reconnect cooldown claims have unique process-local tokens; old failure cannot clear a newer same-revision claim. Existing signed queue compaction and membership checks retained.
- Reaction recovery iterates canonical primary-key pages of at most 128 pending keys and reuses four bounded workers, current-row/parent checks and existing retry. Insertions behind cursor remain durable for next wake. No schema/wire change.
- Optional Tor cover captures owner/observation epoch before first asynchronous queue-idle check and revalidates afterwards; no new traffic or changed budget.

### Массовые операции расписания и GZIP header (2026-12-07)

- The scheduled outbox's process-local reference-counted batch hold prevents new fire/maintenance admission while confirmed page cancellation or retry is active. It releases even on errors and wakes the same durable owner after the final action. Existing serialized transaction/CAS/cancellation authority unchanged; previously admitted handoffs are not recalled. The shared lifecycle watcher also wakes the live hidden WebView on network return. Cover traffic yields while batch work is active.
- The existing bounded attachment reader checks first-member GZIP optional fields, header CRC if declared, and minimum compressed payload/trailer space; at most 64 KiB prefix. Long legal headers retain partial verification, no decompression or full archive integrity/antivirus guarantee.

### Восстановление защиты истории и срок одноразового просмотра (2026-12-07)

- History protection recovery uses the existing readiness/backoff controller, now also triggered by transient publication failure, explicit outbound permission change and live network/foreground resume. Verified session replacement resets cooldown and invalidates old scan. Scoped membership tokens revoke stale per-peer publication; existing per-peer serial queue and canonical sealed outbox remain authoritative. Four independent workers per bounded page, invalid records isolated from transient publication retry.
- The one-time viewing lease receives the authenticated parent expiry before preparation, keeps the earliest deadline and cancels/revokes on expiry or exit. Durable consumption is still committed before URL creation, and expiry is checked again after commit. No consumed record resurrection or new storage. Timer precision depends on live WebView; background/page exit still cancels.

### Отзыв уведомлений по сроку и потоковая обработка стереоречи (2026-12-07)

- Notification policy carries the authenticated message deadline as optional expiresAt; both initial and late admission retain the original bound. Process-local deadline watches reuse the privacy change signal and existing native/browser sweeps; cleanup, eviction and dismissal remove watches. Deadline metadata does not grant display authority. OS suspension can delay withdrawal; existing startup/periodic recovery retained.
- For decoded stereo at 16kHz, OfflineSpeech converts each bounded pair of channel slices to mono PCM directly (equal-weight speaker mix), avoiding an extra full-size mono AudioBuffer. Other channel layouts/rates retain WebAudio rendering; sample validation, cancellation and buffer clearing unchanged. No wire/schema/model changes.

### Восстановление Tor без сети и чтение крупных резервных копий (2026-12-07)

- Explicit queue recovery requests local inbound replay/raw recovery even if Tor is offline, then requests a verified native status read in the same status lane used by polling and resume. A revision/active guard drops stale status results. A ready/replaced connection wakes the existing bounded media retry lane, with epoch and shutdown admission in addition to current per-file authorization. Schedule wake also captures the observation epoch. No additional queue or closed-WebView sender; existing cooldown, ACK, foreground restart guard and transport owners retained.
- Native Documents restore reads archives over 4 MiB as bounded binary ranges, checks decoded byte counts, and uses streaming strict UTF-8 decoding across chunk boundaries. Small archives use the existing UTF-8 read; browser picker unchanged. File selection/stat and password authentication remain mandatory. The final JSON/decrypted package still occupy memory; no unlimited streaming, no cross-store atomicity or durable crash checkpoint.

### Массовый повтор расписания и проверка XZ footer (2026-12-07)

- ScheduleSheet batch actions freeze metadata-only selections. Both actions share bounded validation (single chat, unique IDs, maximum 30), but use the existing authenticated cancel or accelerated retry operation, independently per row. UI eligibility is only a hint; retry rechecks current durable state, authority, expiry and cooldown. No additional sender or schedule store. Page exit stops new admissions.
- The existing attachment range reader also verifies the final XZ footer within a 64 KiB suffix: stream magic, reserved flag bits, CRC32, backward index length bound and stream padding. Concatenated streams are supported without comparing the first header's flags to the last footer. When long padding hides the footer, only available structural evidence is checked. No decompression or full archive verification.

### Повторное добавление контакта и возврат сети (2026-12-07)

- Newly committed explicit membership emits a scoped process-local contact invalidation (only local peer key and add/remove flag), followed by the existing content-free outbound permission wake. Revocation emits scoped invalidation and existing privacy wake after the durable contact/tombstone/outbox transaction. Chat summary and migration never create a membership wake.
- ProfileMembershipFlights revokes active and queued operations of one peer on membership change, without storing historical peer generations. Profile hydration and publication capture revocable tokens; cache and reconnect cooldown reset for that peer only. Re-add uses current authorized recovery and authenticated durable profile revision, not a second profile store. Durable remote revision retained for monotonicity; no claim of cross-store summary atomicity.
- Reaction recovery additionally subscribes to existing live-WebView resume hints (foreground and online) and removes listeners on stop. Readiness, bounded backoff, durable intent and sealed outbox remain authoritative. No second sender or new schema.

### Проверка содержимого контейнеров и отзыв уведомлений (2026-12-07)

- Attachment blob inspection retains the header-only classification API and adds bounded checksum range plans for full first Ogg page and 7z next header <=64 KiB. A shared range reader enforces exact byte count, abort, timeout and size bounds. No extraction/decompression; larger 7z next headers keep structural validation only. Header/owned temporary range buffers are cleared. This is bounded container integrity, not antivirus or complete decoding.
- Committed local message erase/expiry/tombstone/redaction and view-once consume emit existing process-local privacy invalidation before URL revocation. The existing notification observers and queued dispatch re-read durable policy; no message payload or new authority. OS tray withdrawal remains asynchronous and the existing recovery sweep is preserved.

### Возвращение сети и потоковая офлайн-расшифровка (2026-12-07)

- watchTransportResume subscribes to foreground/pageshow and browser online. A live hidden WebView can receive a network-return hint; it uses existing coalesced poll lanes, verified native status, existing replay/backoff and queue owners. No readiness inference, new queue or background service restart; foreground-only guard retained. Shutdown removes subscriptions.
- OfflineSpeech native append optionally returns a newly confirmed Vosk segment, without sending the complete accumulated transcript on each PCM chunk. JS validates/bounds preview, reports stages and confirmed accumulated preview only for the active job. TranscriptionPlate clears interim text on cancel/error/invalidation/page exit/completion; only final transcript enters existing ephemeral cache. No server/network or new audio format. Old bridge responses without segment remain valid. KK model real-speech recognition still needs an approved fixture.

### Массовая отмена расписания и диагностика маскировки Tor (2026-12-07)

- ScheduleSheet confirms a fixed metadata-only page of at most 30 schedules, then invokes the existing authenticated cancellation path sequentially. Mixed/duplicate selections fail before any cancellation; each result is independent. Page/chat exit prevents starting another cancellation, not reversal of an admitted transaction. No new durable queue, no plaintext in list, no recall after handoff.
- Cover preference status shares the exact opt-in/data-saver policy with actual padding. Read-only CoverAttemptBudget.snapshot reports rolling-hour usage and cooldown without mutating admission. SecurityDashboard combines this with current native readiness, noise timer and process-local accepted socket counter; manually refreshable and updated on visibility/Tor/data-saver events. No extra network traffic, no peer identifiers, no assertion of anonymity or peer delivery. Cover admission and real-traffic priority unchanged.

### Продолжение частично завершённого переноса аккаунта (2026-12-06)

- The backup operation gate distinguishes committed identity/history transfer from post-commit merge failure. A bounded chunked SHA-512 fingerprint of the encrypted archive is kept only in current process memory. Retry must authenticate the same archive again and match installed identity, then complete privacy/expiry/profile/organization merges without replacing keys or reimporting history. Return identityChanged=true after completion to reload cached state. Export is rejected while pending (including automatic backup). The checkpoint retains no password, decrypted archive or key. This is live retry, not durable crash recovery or cross-database atomicity; process death and native service boot during a partial transfer still require a separate safe recovery design.

### Проверка содержимого резервной копии (2026-12-06)

- Native archive publication reads the encrypted ASCII V2 pending file sequentially with Capacitor Filesystem 8.1.2 offset/length, comparing exact content with the expected encrypted envelope using at most 4 MiB per range. No second full archive allocation. Size checks before and after verification, pending mtime comparison when available, rename, and final size check are retained. Failure prevents rotation; external mutation after verification is not atomic with rename. No format change, plaintext or password in verification.
- Portable preference restore emits the existing process-local privacy wake once if any restrictive merge committed, even if a later row failed. Existing notification and transport policy rechecks remain authoritative; no explicit-unblock wake. Cross-database restoration is still not atomic.

### Отменяемое открытие одноразовых вложений (2026-12-06)

- OneTimeViewSession owns an AbortSignal and the existing serialized screenshot-protection lease. ChatRoom shows a pending dialog with explicit cancel; competing opens are disabled while the request is active. Cancellation races only pre-consumption preparation, never the durable transaction. The shared authenticated download can finish for other consumers; the cancelled session cannot pass its active guard to consume or reveal. The canonical tombstone and final message/blob transaction remain unchanged. An already committed consumption stays consumed; a late native protection request still retains ownership until cleanup. No new durable storage or native permissions.

### Повторный запрос камеры и микрофона (2026-12-06)

- LocalCaptureSession classifies capture failures without publishing raw system error messages, retains the required track kinds, and checks live tracks again at start and stop. RoundVideoRecorder releases the failed session and exposes an explicit retry; voice capture distinguishes requesting/finalizing and localized errors. Page exit cancels the active or failed video dialog, late permission grants are still stopped, and unsupported capture APIs fail without starting capture. No new Android permission or background recording, no SDK change.

### Восстановление профилей и реакций после снятия блокировки (2026-12-06)

- Explicit committed blocked=false emits a separate process-local outbound permission wake, containing no peer identifier or content. The wake does not authorize disclosure; profile recovery re-reads the current protected profile and membership and uses existing bounded publication/compaction. Reaction workspace recovers existing durable intents with current parent, revocation and preference checks. External peer/periodic/unblock wakes preserve scheduled recovery backoff; workspace cleanup unsubscribes reaction monitor. No new outbox, protocol, storage or native permissions.

### Диагностика и восстановление очередей Tor (2026-12-06)

- SecurityDashboard uses metadata-only native inbound/ACK counts, a single read transaction for Dexie outbox/inbox_raw counts, and the existing scheduled count. Five-second bounded diagnostics return unknown on failed groups and discard results if transport session/state is replaced. Separate stores are not a globally atomic snapshot; counts are neither individual delivered messages nor proof of delivery.
- Manual recovery calls existing poll lanes and scheduled wake through the transport engine. A committed privacy change invalidates/wakes existing due work; stop and account wipe remove subscriptions. No mutation of retry deadlines, no alternate outbox, no new native permissions, no closed-WebView sender. Canonical block/revocation, cancellation and authenticated ACK remain authoritative.

### Статус автокопирования и проверка 7z (2026-12-06)

- Automatic backup status exposes only committed enabled state and recorded last publication timestamp, not the sealed credential. Process-local observers reread authoritative settings after a successful preference commit, automatic publication/rotation or foreground; unknown is not disabled. Settings separates pending opt-in from committed state and reports a successful manual archive separately from a failed auto-backup setting. No new durable storage or closed-WebView scheduler. Final rotation admission repeats candidate stat after the saved-file and preference checks; external file mutation remains outside the transaction boundary.
- The common attachment header policy checks the 7z start-header CRC32 and bounded 64-bit next-header range against real file size where available. This is structural validation, not decompression, next-header content verification or antivirus.

### Восстановление retry и приватности уведомлений (2026-12-06)

- ScheduleSheet exposes an earlier retry only for a long, eligible retry; outbox authenticates selected row, respects existing block/revocation and reconciliation, CAS-updates retry metadata and wakes the single existing timer. Original ID/timestamp/expiry/attempt count, initial 30s cooldown, canonical tombstones and actual dispatch checks remain unchanged. No closed-WebView sender or new schema/queue.
- Privacy invalidation is a process-local signal after durable preference writes, without peer/content metadata. Android and browser workspace recovery re-read authoritative per-message eligibility; browser holds only bounded in-memory checks for live alerts and clears them on workspace exit. Existing Android tray ownership, periodic recovery and revision guards remain. No claim to recall content already seen or autonomous checks after WebView death.

### Согласованная карта функциональных пакетов и границ (2026-12-03)

Постоянный процесс в AGENTS2.md, актуальные критерии и состояние в PROGRESS.md. Ниже архитектурная карта для ускорения всех 16 активных направлений, не утверждение об уже реализованной новой архитектуре. Существующие API, формат базы, wire protocol, ключи и обязательные проверки не меняются этим документационным пакетом.

| Пакет | Направления и техническая граница | Критерий интеграции |
|---|---|---|
| A — фоновая доставка | Tor, расписание, уведомления, статус; onion-engine, tor-native, scheduled-policy, notification-policy, NativeInboundQueue, TorOnionService/bridge | Один durable владелец outbound, согласованный переход WebView/native, exact ACK после durable commit, retry/restart/отзыв без дублирования, правдивый статус и приватные уведомления в разрешённых Android режимах |
| B — защищённые данные | Защита сообщений/истории/БД и ключей, резервные копии, одноразовые вложения; protected-record-inventory, dexie-db, protected-message-body, backup paths | Общие authenticated snapshot/transaction guards, совместимая crash-safe migration и переносимый backup, запрет восстановления удалённого, без ротации identity при потере wrapper; явный перечень видимых query fields |
| C — профили/реакции | profile/reaction policy, подписанные версии, durable outbox | Согласованные monotonic revisions, проверка parent/membership/revocation, idempotent retry и конфликтное восстановление без конкурирующей очереди |
| D — Android | Manifest, Java bridge, FGS, разрешения, insets, клавиатура и адаптивность | Реальные API-ограничения и безопасное поведение при отказе/отзыве, проверки на доступных API; не утверждать проверку всех Android 7–17 по трём smoke |
| E — офлайн-речь | offline-speech, OfflineSpeechPlugin, локальные ru/en/kk модели и UI | Реальное локальное KK распознавание, отмена/ошибки и приватность, сохранение лицензий и проверок model digest, без облака |
| F — файлы и сеть | security-scan, attachment-format-policy, traffic-padding-policy | Согласованный scope проверки/открытия файлов и bounded opt-in traffic, приоритет реальных сообщений, data saver, без обещаний антивируса/абсолютной анонимности |

- A/B/C согласовывать по границам одной очереди, одной базы и текущих ключей; общий API менять только с обновлением всех потребителей, mocks, bridge и миграций в том же пакете. Криптография вне живых Dexie transactions, повторная проверка exact snapshots внутри, durable tombstones и ACK остаются авторитетными. Никакого второго независимого outbound, обхода ключей, ослабления защиты или незавершённой несовместимой миграции. D/E/F могут разрабатываться независимо, если не пересекают эти границы. Один главный функциональный результат + по возможности 1–2 независимые подзадачи; не полировать готовые 100% без критической причины. Паузы ID 1/13 не менять.
- CI: сохранить существующие audit/build, immutable APK + instrumentation, API 29/33/35, offline speech/Keystore/NativeBridge, SHA/hash/signature и обязательные release gates. При доступной среде быстрый TypeScript/targeted tests до push, один атомарный push и один полный CI на законченный пакет; идея TypeScript preflight раньше unit/дорогих Android stages требует проверки пользы при отдельной правке workflow. Фактическое среднее CI 623 → 384,7 с (−38,3%, 1,62× по группам успешных запусков из PROGRESS.md); не обещание скорости разработки. Каждые пять пакетов измерять завершённые функциональные критерии, first-pass success, duration и повторные ошибки. Не ослаблять проверки. Документационный пакет не требует APK.
- Исторические архитектурные записи не удалять, но читать только актуальное резюме и нужные разделы. Не дублировать изменяемый график/точку остановки в архитектуре; источник PROGRESS.md. Этап 2 после обязательных функций; личные устройства пользователя не блокируют доступную программную работу. Действующая политика 80/20 и критический приоритет безопасности остаются в AGENTS2.md.

### Сокращённый технический цикл (утверждено 2026-12-03)

- Исключены самостоятельные действия №16/21/22/29/32/37/54 обсуждённого рабочего списка: избыточный план, несвязанный аудит, повторное чтение достоверно известного неизменённого кода, некритическая необязательная полировка до этапа 2, отдельная оценка ресурсов, повторные ручные проверки незатронутых частей, пассивное ожидание GitHub Actions. №4–6, 41–43, 58–59 сокращены: актуальные разделы, один журнал, только обусловленные архитектурные/постоянные изменения, компактный отчёт. Это оптимизация разработки, не удаление компонентов или функций.
- При pending CI сохранять точный кодовый SHA, предварительный прирост и состояние; продолжать независимую работу в пределах текущего запуска, не конфликтуя с ещё непроверенными общими API/БД/ключами/протоколом. Не опрашивать CI циклически и не ждать завершения для отчёта. Следующий цикл сверяет предыдущий CI: success подтверждает результат один раз, failure требует адресного исправления, pending не препятствует независимой работе. Не обходить signer, SHA/hash, audit/build, storage, API29/33/35, offline speech, Keystore, NativeBridge, публикационные gates. Не выдавать pending APK за проверенную; не отменять или дублировать CI ради скорости. При известных критических дефектах/регрессиях исправлять до дальнейшей зависимой работы.
- Изучать изменённые функции и все затронутые зависимости/потребителей, совместимость форматов, миграции и test mocks; не повторять несвязанный аудит. Текущая архитектура, шесть функциональных пакетов, 80/20, инварианты шифрования, identity, ACK и атомарности данных не изменены. PROGRESS.md — единственный текущий график и точка остановки; AGENTS2.md — обязательный процесс. Историю сохранять. Проверки на личных устройствах отдельно.

### Последние уточнения технического цикла (2026-12-03)

- При подтверждённом неизменном blob SHA и известном применимом контексте AGENTS2.md повторно целиком не читать; PROGRESS.md — актуальная сводка и точка остановки; ARCHITECTURE.md — текущий компонент и затронутые интерфейсы/инварианты. Готовые приоритеты A–F и 80/20 сохраняются. Повторный анализ одной ошибки без новых данных исключён; фиксировать причину/блокер и брать безопасные независимые задачи.
- Добавлять необходимые регрессионные тесты, использовать существующие вместо дублирования; расширенные некритические проверки — этап 2. Повторять адресные проверки только после значимых изменений/исправлений и по затронутым зависимостям. Обязательные проверки безопасности, целостности файлов, ключей, шифрования, Tor/ACK, миграций, backup/restore, Android и публикации не сокращать.
- Один полный CI на законченный пакет, один набор APK/instrumentation, переиспользуемый всеми обязательными API29/33/35 jobs и publish с exact SHA/hash/signer; не дублировать компиляцию идентичного приложения без причины. Повтор при изменении кода, сбое, недоступном/истёкшем артефакте или требуемой другой конфигурации допустим. Одна проверка статуса нового CI перед отчётом; pending записать и проверить в следующем цикле, без пассивного ожидания, продолжая доступную независимую работу. Workflow этой записью не изменён.
- PROGRESS.md — короткий фактический журнал при изменении кода, правил, результатов CI/тестов, существенного состояния или прямой просьбе; обычные вопросы без изменений не требуют отдельного коммита. После этой согласованной синхронизации ARCHITECTURE.md изменять только при реальном изменении технического устройства, AGENTS2.md — при изменении постоянных правил. Отчёт компактный с прежним графиком 20 направлений; история, безопасность и функции сохраняются. Постоянный контракт — начало AGENTS2.md.

### Tor recovery и проверка архивов (2026-12-03, CI ожидается)

- NativeSocketPool — ограниченный реестр открытых outbound/probe сокетов, не хранилище сообщений. Bridge сохраняет generation при подаче запроса, Service допускает текущий generation и готовый локальный listener, canonical onion/8443. При закрытии/замене listener прерываются старые сокеты, включая отдельный ACK socket; ACK journal/Dexie остаются владельцами durable records. Старые сетевые результаты не подтверждают presence, при известной потере готовности user outbox сохраняет due retry без расхода попытки. Authenticated DELIVERED_ACK после commit остаётся доказательством доставки. Закрытый WebView outbound не завершён.
- При проверенной готовности Tor будится существующий scheduled-outbox без смены ID/срока/владельца. Cover traffic уступает due schedule и Dexie dispatch; недоступное хранилище не считается пустым. Проверка по индексу byScheduledAt, без вывода plaintext. UI статуса Tor ru/kk/en.
- Общая локальная header-проверка upload/download дополнена TAR checksum, XZ stream flags CRC32, BZIP2 signature. Это проверка формата, не распаковка, не антивирус. Generic binary остаётся доступен; заявленные форматы должны совпадать с заголовком. Действующие форматы БД, wire protocol и ключи не менялись.

### Атомарные защищённые настройки и порядок восстановления (2026-12-03, CI ожидается)

- settings: dbReadProtectedSettingsPair получает legacy + secure в одном readonly transaction; dbCommitProtectedSettingsPair сверяет обе записи в одном readwrite transaction и атомарно записывает проверенный AES-GCM envelope, удаляет legacy. Crypto вне транзакции, повторная проверка snapshots/CAS после crypto. При abort ни один write не становится durable; старые идентичные companion records восстанавливаются, конфликтующие сохраняются с ошибкой; bounded retry 5. Префикс sealed- зарезервирован, DB version и формат envelope неизменны.
- Обычный backup restore применяет более строгие portable preferences до Dexie history/contact merge, не начинает merge при отказе сохранения privacy. Cross-DB atomicity не заявляется: при более позднем сбое уже сохранённые stricter settings остаются. Fresh-device transfer по прежнему контракту останавливает Tor и проверяет pristine target до смены identity; preferences после успешной transfer, не внутри rollback. Отдельные irreversible markers и ACK прежние.
- Офлайн-речь сохраняет local-only модель/PCM, добавляет runtime admission ru/kk/en, typed failure reason и локализованные сообщения без raw plugin paths. Не заявляет доказанное реальное KK recognition. Android/CI обязательные проверки без изменений. Build-530 подтверждён; новый пакет ждёт exact CI.

### Синхронизация профиля, реакции и отзыв уведомлений (2026-12-03, CI ожидается)

- Profile recovery запускает один проход при каждом переходе в подтверждённую готовность Tor, читает защищённую актуальную версию из storage, bounded workers=4 и per-peer serial admission. Не создаёт новый durable outbox; existing signed dispatch/compaction, identity/membership/block проверяются. Отозванный readiness epoch прекращает дальнейший scan; already queued frames принадлежат Dexie.
- Reaction hydration: authenticate parent outside transaction в bounded batches, re-read exact snapshot and deletion marker inside transaction; damaged parent cannot authorize preview. Revoked contact pending reaction retained, not dispatched on recovery. No schema/wire changes.
- Native notifications recheck OS permission and current preview eligibility after scheduling; browser after construction. Only affected alert withdrawn, no changes to message commit/ACK. OS race cannot guarantee zero transient exposure; closed-WebView native notification delivery remains separate. Existing mandatory CI unchanged.

### Устойчивая отмена расписания и одноразовый просмотр (2026-12-03, CI ожидается)

- Для пользовательской отмены ready remote schedule: аутентификация schedule и exact-row reread, затем reserveScheduledCancellation в rw scope messages/outbox/lifecycle. Отсутствие history/frame допускает canonical local deleted-message marker, наличие любого history/frame без marker означает handoff/conflict и отказ отмены; уже существующий marker авторитетен. Marker записан до best-effort CAS cleanup отдельной schedule DB. Outgoing text commit читает тот же marker в том же scope: один победитель при гонке, без второго источника очереди. Старые/не-ready строки и local support сохраняют прежний exact-row CAS. Общая атомарность двух IndexedDB не заявляется, marker гарантирует отсутствие позднего enqueue при его успешной записи; cleanup может отложиться. Нет смены wire/DB version/keys.
- One-time viewer: pagehide закрывает текущую сессию и освобождает изолированный URL через существующего владельца; media error вызывает тот же dismiss для image/video/audio. Burn-before-display, irreversible consumed marker и native FLAG_SECURE остаются без изменений. Нативная автономная отправка при закрытом WebView по-прежнему не завершена. Обязательные CI прежние.

### Recovery защиты истории и финальный допуск cover (2026-12-03)

- При проверенной готовности собственного Tor восстанавливается последняя локальная версия per-chat history protection независимо от mounted ChatRoom. Indexed key-range pages 32 по history-protection::local::, canonical authority, изоляция повреждённых записей, block/revocation, per-peer serial queue и существующая durable compaction. Готовность другого epoch прекращает дальнейший scan; начатые/закоммиченные кадры остаются под existing final dispatch guards. В enqueue transaction отдельно проверяется revoked contact. Настройки не перезаписываются recovery, формат/wire/keys неизменны.
- Cover traffic захватывает исходный observation epoch и повторяет authority check после queue-idle read, затем последний synchronous permit/reachability до резерва бюджета. Не утверждать атомарность нескольких БД и сокета. Настоящий трафик не ограничивается optional budget. Закрытый WebView outbound не завершён. CI обязательный.

### Native inbox event recovery и диагностика (2026-12-03)

- NativeInboundReplay: arrival/foreground wake, полученный во время flight, запрашивает до одного дополнительного bounded scan внутри того же flight; stop отменяет новые passes, waitForIdle сохраняет barrier. Foreground не зависит от status-read для обработки уже durable frames. Native removal только после commit. Полностью автономный user outbound не реализован, владелец Dexie не меняется.
- NativeInboundQueueFiles проверяет точные raw bytes SHA-256 и strict UTF-8, чтение проверяет EOF после ожидаемой длины. Повреждённые записи не удаляются и не блокируют здоровые. UI диагностики вручную читает два существующих native count API; каждый failed/invalid count = unknown, snapshot не delivery ACK и не число сообщений. Без дополнительного периодического polling, schema/wire/key/permission изменений нет. CI обязательный.

### Atomic organization snapshot and restore (2026-12-06)

- Existing organization keys remain unchanged. Complete legacy migration/readback first, then read catalog/assignments/favorites together. Decode and AES-GCM seal outside the transaction using each existing key binding. A bounded three-record compare-and-commit transaction verifies every source row before issuing writes, so conflicting concurrent edits cannot leave a mixed organization. Restore, folder removal and membership updates publish only after successful commit; selection of a missing/system folder cannot recreate orphan memberships. Fresh-device transfer checks the same coherent snapshot. Legacy localStorage is checked separately; full backup history and settings still span separate stores.

### Live ACK evidence and portable file boundaries (2026-12-06)

- Native ACK outstanding count is synchronized with service-owned pending/in-flight reservations and the restart journal; final-attempt socket work remains nonempty even when no further retry is persisted. Dirty or unreadable journal, changed service incarnation and unresolved orphan AtomicFile .new fail closed for counts; an ordinary subsequent verified service offer can replace an unfinished write. No new user-message queue or ACK authority.
- All backup filename admission paths validate real UTC dates, and simple retention deduplicates file names. RF64/BW64 header checks validate ds64 declared container/data extents against actual bytes, without decompression or full format validation.

### Coordinated recovery and account shutdown (2026-12-06)

- Independently started raw inbox scans now participate in the same transport shutdown barrier via generation-scoped recovery tasks. Existing frame single-flight exposes its tracked promises; shutdown revokes admission and settles all tracked work before account deletion. Native sealed inbox and committed ACK ownership unchanged.
- Scheduled database connection refuses new and delayed opens after close; pageshow resumes existing timer. Account deletion and identity transfer close OS notification admission and clear native pending/delivered alerts before losing cleanup evidence. Transfer on native runtime refuses unavailable Tor bridge. Separate stores still lack a global transaction.

### Native tray crash ownership and identity bootstrap admission (2026-12-06)

- Active notification workspace commits a non-sensitive tray ownership marker before native scheduling. A new workspace must recover orphaned OS alerts before admitting fresh events, including process death during final asynchronous privacy check. Read-message state revokes the existing notification authorization. No private notification persistence, no autonomous destroyed-WebView delivery. Pre-upgrade unmarked alerts are not inferred.
- Identity bootstrap checks retained primary metadata, profile/privacy settings and independent native receive/ACK counts before generation. Key wrapping proves exact plaintext by reopen before publishing durable copies; generation rechecks primary record after worker completion. Native recovery and IndexedDB still have separate commit boundaries.
- Portable export excludes stale profile-update frames for canonically revoked contacts; unrelated deletion controls and current history stay intact. No archive or wire format changes.

### Foreground native-service recovery and backup credential proof (2026-12-06)

- ForegroundTorRestart is process-local admission for the existing single TransportStartup flight. Only confirmed missing service snapshots, visible WebView, requested transport and bounded monotonic backoff permit restart. Explicit stop/account wipe and mismatched identity disable it. Verified readiness resets cooldown; startup status preserves native session token. Native status explicitly encodes null for an unpublished onion (rather than omitting the field), covered by bridge integration. Foreground/pageshow recovery wakes existing lanes; no new queues and no claim of autonomous outbound without WebView.
- Automatic backup credential admission verifies the wrapped password by reopening it before publishing settings; readback verifies enable/disable. V2 decoder validates canonical Base64 padding bits and releases owned decoded buffers; canonical historical V2 and read-only V1 compatibility retained.

### Session-aware profile recovery and transfer admission (2026-12-05)

- Verified Tor readiness changes invalidate profile reconnect cooldowns, while the existing keyed peer queue and current authenticated local revision remain authoritative. Remote hydration checks exact durable row and membership around the independent summary mirror; an obsolete profile cannot be emitted after a detected revoke/change. Independent stores still lack a global transaction.
- Failed profile/reaction passes coalesce accumulated triggers into their retry timer; fresh readiness generations remain independent. Account transfer validates each native receive/ACK journal separately and verifies the incoming key before stopping transport.
- Last native notification workspace exit treats in-flight OS schedules as requiring tray cleanup, even if no posted callback is tracked yet; pending schedules settle before tray-wide cancellation.

### Legacy consumption recovery, capture permission lease and inbound priority (2026-12-05)

- Portable export and import normalize a consumed flag with a surviving valid file ID into the existing canonical consumed-file marker, before media encoding/preparation. Restore commits it using the current atomic privacy merge and releases matching cached URLs only after commit. No new format, no inferred file identity for a descriptorless row.
- LocalCaptureSession owns a bounded permission wait, releases a delayed grant after timeout/cancel and validates live required device tracks. Both recording UIs share pagehide/visibility cleanup. Circular preview scales within available screen, maximum size retained. Native OS dialog itself is not cancellable by JS; no new permissions.
- Cover traffic admission also requires both native pending inbound and raw sealed inbox to be empty. Fail closed on unavailable reads; existing budgets, peer checks and message ownership unchanged. No atomic cross-layer reservation.

### Identity derivation, portable boundaries and ongoing native notification privacy (2026-12-05)

- Identity validation recomputes Ed25519 from its secret seed, not the copied public suffix, and verifies both keypair components. Canonical bounded encodings and cleanup of owned secret buffers apply to bootstrap and recovery; no identity rotation. Attachment-parent proof cache takes independent copies of exact authenticated fields and rejects changed input after asynchronous verification.
- Portable package reader distinguishes explicit unknown version from legacy unversioned dump. Preflight rejects device-bound full-history envelopes even if a record also carries plausible plaintext fields; normal password-encrypted portable export remains unchanged.
- Native notification workspace owns bounded in-memory callbacks for posted alerts; the existing timer revalidates pending/delivered OS IDs against current durable message/peer/privacy authority. Revoked alerts withdrawn individually, removed OS entries forgotten, cleanup marker on failure. No checks while WebView is destroyed, no persistent preview database.
- Actual-size RIFF and ID3 validation shares existing upload/download/open header policy. Extended RF64/BW64 sizes still require separate parser; prefix checks are not full decoding or malware detection.

### Interruptible scheduled support admission (2026-12-05)

- The existing scheduled dispatcher owns one transient attempt lease. Exact UI selection can interrupt asynchronous local support reply waiting before acquiring the normal cancellation mutex; mounted and headless senders share the signal. No early durable cancellation claim: authentication, existing Dexie handoff arbitration and tombstone commit remain authoritative. Wipe closes admission and interrupts async waiting; late results are discarded, not committed. Underlying NLP may still finish computation; synchronous CPU/native work cannot be preempted by the signal. A declined headless admission retains its immutable schedule with bounded retry.

### Native socket session evidence and key bootstrap recheck (2026-12-05)

- TorOnionService exposes process-local service UUID and NativeSocketPool generation as one string in bridge status. Status snapshots spanning instance or generation replacement fail readiness; JS validates the optional token and compares it in the existing ready-to-ready change policy. Prior socket observations and dependent profile/reaction recovery become invalid even if onion/ports are unchanged. Token is local only, never stored or transmitted to peers; legacy missing-token status remains compatible. Observed status changes cannot prove detection of an entirely unreported native event.
- Local record key bootstrap rechecks the durable wrapper and live encrypted inventory after potentially slow Keystore creation, before add-only wrapper publication. If a winner exists it is opened; protected rows without a wrapper reject bootstrap. Existing independent storage transactions do not provide a global atomic snapshot; no key rotation or new format.

### Recovery subscriber epochs and durable one-time viewer state (2026-12-05)

- Verified Tor status feeds a shared readiness observer for profile and reaction recovery. An endpoint change invalidates the previous generation before a new pass; repeated status polls do not trigger new scans. Existing single-flight, current membership/revision and durable outbox checks remain. Does not implement native outbound or detect unreported same-endpoint restarts.
- One-time consumption reports the terminal UI state after the atomic tombstone/blob removal, before checking the viewing lease and creating an isolated URL. A cancelled lease never reveals media; callback failures cannot undo the durable consume.

### Selected archive authority and speech page exit (2026-12-05)

- Explicit native restore binds the selected UI listing snapshot to the requested filename and pre-read stat, then preserves existing post-read stat and password authentication. Failed restore refreshes listing without substituting a filename. Automatic rotation repeats preference authority after saved-file validation before deletion. No atomic filesystem snapshot or same-stat replacement guarantee. V1 decrypt clears owned mutable secret/plaintext buffers; immutable JS strings cannot be reliably erased.
- Offline speech and its UI use the same removable visibilitychange/pagehide listener contract to cancel recognition, ignore late results and clear displayed transcript on page exit. Existing local-only model, cache and retention invalidation remain; no claim of real KK recognition or new language/model.

### Monotonic Tor reachability and native ACK cover admission (2026-12-05)

- Process-local peer observations use performance.now() and bounded TTL; contact lastSeen remains epoch time. Expired/evicted peers notify connection observers. Ready-to-ready change of published endpoints invalidates old socket/probe observations and requests recovery through existing lanes. A same-endpoint native restart without a readiness event cannot be detected by this comparison alone.
- Native send/probe/ACK reservation accepts only explicit boolean flags. Unknown result is not proof of socket success, presence or durable ACK acceptance. Authenticated peer ACK after history commit remains delivery authority.
- Cover admission requires a known zero native ACK journal count before existing JS outbox/schedule/contact checks. Unknown counts suppress optional cover; no cross-store atomic idle guarantee. No queue, wire, schema, key or permission changes. Closed-WebView outbound remains unimplemented.

### Scheduled response deadline, tray barrier and file bounds (2026-12-05)

- Scheduled support wraps asynchronous response preparation in a 90s deadline. Existing localized unavailable response, stable reply ID, admission and authenticated history transaction are retained. Late NLP completion has no history write authority; synchronous main-thread stalls are not interruptible and closed-WebView scheduling is not implemented.
- Unknown native tray cleanup marker is treated as requiring cleanup; existing single owner and notification revision gates remain. Storage unavailability may suppress new notifications until recovery; no new native queue or guarantee of retracting already seen previews.
- Shared upload/download format inspection checks known actual file size against ZIP local filename/extra/compressed payload (except descriptor/ZIP64 placeholders), empty ZIP comment and Ogg lacing page length. Bounded prefix only, no decompression or malware guarantee. No schema, key, permission or wire change.

### Scheduled local support durable pair (2026-12-05)

- Scheduled local support does not use Tor. Deterministic reply ID derived from schedule ID, authenticated existing message and reply, exact snapshot and tombstone gate inside a single Dexie history transaction. User/reply commit together; mounted and headless WebView use same function. Recovery repairs summary separately and does not regenerate deleted or committed deterministic replies. Legacy random reply IDs cannot be uniquely matched. Worker timeout releases pending calls; existing inline fallback remains available. No closed-WebView execution or cross-database atomicity claim.

### Scheduled Tor preview recovery and native backup read guard (2026-12-04)

- Both mounted and headless Tor schedules reconcile the exact authenticated committed history/frame before deleting the schedule. Repair protected local preview using immutable schedule time; do not overwrite equal/newer or already represented events, do not modify membership. Preview failures retain schedule for retry without resending the committed frame. Local support bot side effects and cross-database atomicity remain outside this guarantee.
- Native backup read compares default listing with pre-read stat, then pre/post file type, size, available modification time and decoded length before parsing and applying encrypted data. Existing authenticated restore remains mandatory; no atomic file snapshot or same-stat substitution guarantee.

### Tor provisioning gate and backup timestamp guard (2026-12-04)

- Native provisioning requires both binder and bootstrap signal, single flight with generation-fenced coalesced wake, current service/control/socket snapshots and bounded pre-ADD retry 3/6/12s. An uncertain ADD command result is not automatically retried in the same generation. Off/disconnect/stop invalidate pending work; actual network availability still depends on Tor.
- Rotation listing preserves provider mtime when valid and checks it again along with size/type before deleting an old automatic archive. Contradictory observations exclude filename. No atomicity against external writes or content hash claimed.

### Durable tray cleanup intent and authenticated summary source (2026-12-04)

- Native notification cleanup persists only a non-sensitive pending flag in existing DOM preferences before global cleanup and after persistent per-alert withdrawal failure. Successful pending/delivered cleanup removes flag; existing visible monitor and admission read it after restart. Storage failure falls back to process-local guard; no guarantee if process dies before targeted failure is recorded or OS refuses cleanup.
- Chat summary source checks authenticate protected body outside Dexie then compare exact symmetric current snapshot and current lifecycle markers. Transient auth failure hides preview on read without destructive cache update. Legacy plaintext and separate cache DB remain compatible.

### Authenticated ACK history and reconnect profile recovery (2026-12-04)

- Bounded signed ACK processing captures exact durable frame/body pair, authenticates message outside transaction, then checks frame identity, symmetric body snapshot, deletion marker, participants and retention inside write transaction. Auth failures preserve raw encrypted ACK and corresponding frame; healthy siblings commit, duplicate replay skips already retired frames. No new status event for expired/deleted/absent/already acknowledged rows. Socket result uses the same pre-send body snapshot fence. Legacy plaintext and immutable ID contract unchanged.
- Reconnect profile recovery requests existing owner-scoped retry on pre-sealing storage or membership failure after identity resolution. No second outbound queue.

### Scheduled local text identity и actual attachment size (2026-12-04)

- Guarded scheduled local text save opens prior private body outside Dexie, compares both directions of exact snapshot and immutable message identity inside transaction. Exact duplicate preserves stored body and only advances status; conflicting or expired record rejects. Canonical tombstone reconciles local-support schedules, expired schedule reread precedes reservation. Cross-database atomicity and exactly-once bot reply not claimed.
- Blob attachment inspection supplies actual size to MP4/AAC header policy, including high/low comparison for extended size. Header-only callers remain compatible; full decode, archive inspection and antivirus not claimed.

### Published listener recovery и reaction retry (2026-12-04)

- ADD_ONION uses captured control and listener port; synchronized publication checks control/socket identity and current readiness before committing status. If accept failed during the control command, the original closed socket still owns the published port and enters same-port repair. Replaced sockets cannot install stale publication. Duplicate STATUS_ON uses existing publication; bounded repair covers runtime bind failures. This is local liveness, not remote reachability.
- Reaction recovery finishes independent rows before reporting partial failure; readiness-owned retry timer 5s exponential to 60s, invalidated with epoch/disconnect/stop, existing durable intent/outbox handoff unchanged.

### Native ACK pre-admission deferral и auto-backup retry wake (2026-12-03)

- Native committed ACK reservation can be durably deferred before socket admission without consuming retry budget; 2s pause, original TTL and journal format retained. A real/uncertain socket attempt or process crash remains conservatively charged. Existing three independent peer lanes, generation fencing and single durable user outbox unchanged.
- Visible Android auto-backup monitor schedules remaining failure cooldown (15min), including settings read failure; revision guard coalesces timer planning and visibility/wipe stop cancels timer. Existing single-flight export and privacy/rotation gates unchanged. Neither feature claims autonomous outbound or backups with destroyed WebView.

### Private notification tray recovery и ordinary media block guard (2026-12-03)

- Signed-in incoming-notification monitor owns cleanup recovery listener + 30s timer; visible-only and only after failed native cleanup. Teardown cancels timer/listener. A pending alert still owns targeted withdrawal when another alert fails, unless global cleanup superseded the revision. No durable native tray recovery after WebView destruction; OS refusal remains observable.
- Ordinary attachment access accepts only absent/false block flag; malformed values deny visibility. No schema/wire/permission change.

### Scheduled expiry arbitration и local support handoff (2026-12-03)

- Authenticated expiry reserves existing deletion tombstone in Dexie before CAS cleanup of the separate schedule store. Already committed history/outbox preserved; observed expiry survives clock rollback through retry metadata when cleanup fails. Declined local sender pauses unchanged row without charging network attempts.
- Local support uses the same post-encryption admission callback and transactional retention/deletion check; ready cancellation also reserves marker. No second durable owner or cross-store atomicity claim; normal local bot path unchanged.

### Profile edit recovery, late dispatch admission и BMFF (2026-12-03)

- Profile recovery receives an owner-scoped retry request after failed edit/republish/reconnect publication, coalesces with existing running scan and respects retry timer. Pass reopens current protected profile; epoch guard reaches queueDispatch and is checked after lookup/compaction before insertion. Profile replacement on retry captures network epoch. Final durable outbox read includes contacts and current membership, with a preceding late block preference check. No competing queue or atomic claim across protected preference storage/Dexie/network.
- ISO BMFF header verification checks 32-bit and extended-size first box minimums and explicit ftyp size; bounded prefix check only, no full decoding. Wire/schema/key/permissions unchanged.

### Native listener same-port recovery и конфликтные backup metadata (2026-12-03)

- Tor local listener uses loopback-only bind with SO_REUSEADDR before bind. On current accept failure invalidate outbound/ACK sockets, close failed listener and publish unavailable. Main-handler bounded 3/6/12s retry uses failed socket identity as guard, reopens published port without ADD_ONION; exhaustion escalates to existing original-key daemon recovery. Synchronized listener install/close/repair prevents stale workers changing replacement. No autonomous user outbound or proof of remote reachability.
- Backup directory snapshot rejects canonical filenames with conflicting invalid type/size metadata regardless of ordering. Existing authenticated restore and rotation stat checks remain; no external atomicity claim.

### Recovery native inbox при read failure и изоляция реакций (2026-12-03)

- NativeInboundReplay preserves queued wake after rejected pending page, including new generation; still one flight with at most two bounded passes; failure without queued wake propagates. ACK after durable commit unchanged.
- Reaction hydration reads bounded key batches, isolates authentication errors in bounded workers, rereads exact snapshots before applying. Canonical indexed key suppresses stale legacy actor on corrupt/missing/changed row, not other actors. Parent/tombstone checks still required. No new schema, wire, permissions or keys.

### Восстановление приватности уведомлений и system saver (2026-12-03)

- Native notification withdrawal retries exact pending/delivered removal once; persistent OS failure sets process-local cleanup requirement. New alerts require successful global tray cleanup, recovery event not posted; global cleanup still reports failure, no durable service worker or guarantee of removal when OS refuses. Existing revision checks preserved.
- Malformed or throwing WebView system saver hint denies optional padding/cover and auto-download; absent API keeps previous compatibility. No native system status proof, permissions/schema/wire unchanged.

### Повторный допуск scheduled handoff и profile recovery (2026-12-03)

- Mounted/headless scheduled sender uses same async stillAllowed passed through P2P into existing text commit after seal, outside Dexie transaction. Atomic cancellation/deletion marker remains final authority; no cross-database atomicity claim. Existing keyed text mutation tails exposed to shutdown barrier, no second queue or wire/schema change.
- Profile readiness recovery retries only failed passes with exponential 5s–5min delay; epoch/owner change clears timer, success stops retries; current protected profile reread and existing per-peer gates retained. Closed WebView outbound still not implemented.

### Независимые native ACK lanes и bounded проверка вложений (2026-12-03)

- NativeAckQueue по умолчанию single flight, service parallelism=3, journal TAC1 unchanged; max one active per peer, all reservations in atomic snapshot, cap/dedup across pending+flights. Failed durable reservation not admitted. Finish operates on exact reserved entry, close clears RAM without erasing journal. Service fixed scheduled pool 3, all ACK sockets tracked under lock and closed on epoch invalidation/shutdown, accepted result gated by epoch/readiness. Existing bounded expiry/retry policy and signed committed ACK authority unchanged. No second user outbox or closed-WebView text sender.
- Attachment format: ADTS declared frame length must exceed header, CRC header length checked; Ogg reserved flag bits/segment table completeness checked within prefix. No full decode or antivirus promise, no new permissions or dependencies.

### Живая recovery Dexie inbox и bounded peer retry (2026-12-03)

- RawInboxRecovery использует существующий inbox_raw primary index, 16 keys/pass, независимая tracked recovery lane с 30s periodic admission и explicit foreground/readiness wake. Startup full recovery сохранена; оба маршрута используют per-frame single-flight и exact reread. Retained failures повторяются после wrap, stop инвалидирует lane, сбрасывает cursor; shutdown ждёт tracked work. Signed hello не держит inbound lane во время peer drain. Native queue/ACK authority не меняются.
- PeerRetryWindow: bounded 64 rows/16 charged attempts per peer, local skip не расходует socket budget; uncertain exception charge и независимая обработка следующей записи, network failed останавливает peer. Cursor максимум 1024 peers, только RAM, без копии sealed frames; order within window, resume after last scanned key, reset on shutdown. Existing authoritative Dexie reread, revocation, crypto and final socket admission unchanged. Observation epoch guards peer recovery across disconnect. Закрытый WebView outbound ещё не реализован.

### Bounded native replay и актуальность кандидатов ротации (2026-12-03)

- NativeInboundReplay сохраняет один tracked flight и generation-tagged explicit wake. Новый wake после restart может инициировать один дополнительный bounded pass после отзыва старого; stop сбрасывает wake. До 4 последовательных полностью ошибочных страниц за drain при прежнем лимите 32; offset сохраняется, native removal только после durable Dexie commit. Закрытый WebView outbound не реализован.
- Validated backup listing исключает повторяющиеся имена с конфликтующими допустимыми размерами. Rotation использует snapshot LocalBackupEntry и повторный stat exact size/type кандидата перед удалением; saved archive size checks сохранены. Не является атомарной защитой от внешней подмены/одинакового размера. Нет изменения wire/schema/ключей/permissions.

### Публикация и ротация резервных копий (2026-12-03)

- Native portable backup: V2 ASCII JSON sizeBytes, write pending -> stat type/file + exact size -> rename -> stat final type/file + exact size -> success. On failure cleanup only pending; never delete final from failure handler. Size проверяет полноту длины, не ciphertext digest/пароль, не гарантирует отсутствие внешней замены или overwrite. V1/V2 format/KDF unchanged. Automatic rotation repeats saved-file size check before each deletion, aborts on mismatch; admission checks visible immediately before export, in-flight completion may continue. Default restore picks first entry from existing validated file listing, explicit filename never substituted; existing authenticated decrypt remains mandatory. No native closed-WebView backup worker or outbound queue added.

## 1. Обзор архитектуры
**Trivo Sync Elite** (`com.baurp.trivochat`) — это защищенное децентрализованное мобильное и веб-приложение (мессенджер) с асинхронной P2P-синхронизацией, сквозным шифрованием (E2EE) и возможностью анонимизации трафика.

Приложение спроектировано по принципу **Zero-Knowledge (Нулевое Доверие)**: серверы или узлы связи не имеют доступа к содержимому переписки, ключам шифрования или персональным данным пользователей.

---

## 2. Технологический стек

### Frontend & UI Shell
* **Язык и Фреймворк:** React 19, TypeScript, Vite 7, TanStack Router/Start.
* **Стилизация:** Tailwind CSS, Shadcn UI / Radix UI компоненты.
* **Иконки:** Lucide React.
* **Состояние и Контексты:** React Context API (`IdentityContext`, `LanguageContext`, `ThemeContext`).

### Мобильная платформа & Native Layer (Android)
* **Среда гибридной сборки:** Capacitor 8.5.0 (`capacitor.config.ts`).
* **Нативный язык:** Java (Android SDK).
* **Кастомные нативные плагины:**
  * `TorTransportPlugin.java` — управление анонимным Onion-трафиком и SOCKS5 прокси внутри сети Tor (`TorOnionService`, `Socks5Client`, `OnionFrameQueue`).
  * `tor/TorNativeSupport.java` — отложенная и защищённая загрузка `libtor.so`.

### P2P, Сеть и Хранение
* **Хранение и обмен:** только локальная Dexie/IndexedDB + P2P-доставка кадров через Tor onion service (никаких внешних БД и узлов).
* **Сетевой менеджер:** `connection-manager.ts` (контроль соединений, фолбэки, восстановление связи).
* **Локальное хранилище:** IndexedDB / LocalStorage. Android Keystore-backed AES-GCM защищает отдельные категории записей; полное шифрование messages/lifecycle/blobs ещё не реализовано.

### Безопасность и Криптография
* **Шифрование:** Web Crypto API, асинхронные воркеры (`crypto-async.ts`, `crypto.worker`).
* **Биометрия:** Native Biometrics (`useBiometricAuth`).
* **Защита запуска:** `boot-guard.ts` (проверка целостности окружения при старте).

---

## 3. Полная структура каталогов проекта

```text
trivo-sync-elite-main/
├── .github/workflows/
│   └── android_build.yml       # CI/CD автоматизация сборки Android APK
├── android/                    # Android нативный проект (Capacitor)
│   └── app/src/main/java/com/baurp/trivochat/
│       ├── MainActivity.java           # Точка входа в нативное приложение
│       ├── TorTransportPlugin.java     # Capacitor плагин для Tor
│       └── tor/                        # Реализация SOCKS5 и Onion службы
│           ├── OnionFrameQueue.java    # Очередь кадров/пакетов
│           ├── Socks5Client.java       # Клиент SOCKS5
│           ├── TorOnionService.java    # Фоновый сервис Tor
│           └── TorNativeSupport.java   # Ленивая загрузка JNI-рантайма tor
├── src/
│   ├── assets/                 # Иконки приложения (trivo-icon.png, app-icon.png)
│   ├── components/             # Модули интерфейса
│   │   ├── ui/                 # Атомарные UI компоненты (Shadcn UI)
│   │   ├── ChatRoom.tsx        # Главный экран активного чата
│   │   ├── ChatList.tsx        # Список диалогов и контактов
│   │   ├── CallScreen.tsx      # Экран голосовых и видеовызовов
│   │   ├── RoundVideoRecorder.tsx # Запись круглых видеосообщений
│   │   ├── AudioWaveformPlayer.tsx# Волновое воспроизведение голосовых
│   │   ├── OneTimeViewer.tsx   # Одноразовый просмотр фото/видео
│   │   ├── SecurityDashboard.tsx # Панель состояния безопасности
│   │   ├── SecurityScanOverlay.tsx# Сканер угроз и уязвимостей
│   │   ├── DisappearingMessagesModal.tsx # Настройка исчезающих сообщений
│   │   ├── TranslationPlate.tsx# Панель встроенного перевода
│   │   └── ...                 # Папки, выбор эмодзи, профиль, настройки
│   ├── contexts/               # Глобальное состояние
│   │   ├── IdentityContext.tsx # Локальная идентичность и ключи шифрования
│   │   ├── LanguageContext.tsx # Локализация и выбор языка (RU/KK/EN)
│   │   └── ThemeContext.tsx    # Темы оформления (Dark/Light)
│   ├── hooks/                  # Кастомные хуки React
│   │   ├── useBiometricAuth.ts # Сканер отпечатка / FaceID
│   │   ├── useVoiceRecorder.ts # Запись аудиосообщений
│   │   ├── useFolders.ts       # Кастомная группировка чатов по папкам
│   │   └── useBackNavigation.ts# Обработка нативной кнопки "Назад"
│   ├── i18n/
│   │   └── translations.ts     # База текстовых переводов
│   └── lib/                    # Криптография, сеть и сервисы
│       ├── connection-manager.ts# P2P соединение и синхронизация
│       ├── crypto-async.ts      # Шифрование, генерация ключей и HASH
│       ├── boot-guard.ts        # Защищенный стартовый загрузчик
│       ├── backup.ts            # Резервное копирование и экспорт
│       ├── layout-metrics.ts    # Метрики раскладки (без рекламных отступов)
│       ├── home-navigation.ts   # Относительная навигация "домой" (file://)
│       ├── support-nlp-engine.ts# Офлайн NLP.js движок ассистента
│       └── workers/             # crypto.worker.ts, nlp.worker.ts
├── scripts/fix-relative-assets.mjs # Приведение путей dist/ к относительным
├── capacitor.config.ts         # Конфигурация мобильной сборки (типизированная)
└── package.json                # Зависимости и скрипты проекта


## 4. Уточнение локального хранения (2026-11-30)

- Android chat-list metadata в legacy IndexedDB contacts шифруется AES-GCM под общим Keystore-backed ключом. Чтение по фактическому primary key, страницы по 32 записи, до 8 операций дешифрования одновременно. Перед CAS-заменой оригинала проверяется подготовленный ciphertext; при конкурентной миграции принимается только идентичная аутентифицированная запись. Полный список для UI остаётся в памяти.
- Отложенные сообщения: native SecureVault сохраняет прежний TRIVO-SCHEDULED-V1 формат. Перед записью проверяется точный round trip; максимальная длина ciphertext учитывает UTF-8 и Base64. Перед отправкой повторно сверяются запись и блокировка. Сетевая отправка не атомарна с локальной проверкой. Web preview не использует Android Keystore.
- Эти изменения не активируют полное шифрование истории и не добавляют нативную исходящую очередь Tor при закрытом WebView.

## 5. Переносимость защищённой истории и ключи (2026-11-30)

- Новый локальный master key проходит native wrap/unwrap проверку до сохранения. После атомарного insert повторно читается и открывается durable wrapper; потеря ключа не разрешает замену данных.
- Экспорт V3: согласованный Dexie snapshot → decodePortableHistory (последовательная AES-GCM аутентификация защищённых messages/lifecycle при наличии, с ограничением бюджета) → переносимые профили → необратимые privacy markers → проверка размера → кодирование media → существующий парольный архив. Устройство-получатель не зависит от исходного Keystore. Миграционные адаптеры не включены в живое хранение; полный перевод readers/writers остаётся необходимым. Canonical deletion/consumption markers запрещают миграцию даже при повреждении payload.

## 6. Адресная синхронизация профилей (2026-11-30)

- Profile sharing: contacts primary keys → проверка revocation пакетами → проверка конкретного разрешённого контакта → sealed Tor outbox. Проверка членства входит в транзакцию enqueue и повторного чтения очереди; непосредственно перед ship выполняется повторная проверка. Уже начатый сетевой I/O не атомарен с удалением контакта. Входящий профиль проверяет членство адресно. Для определения согласия не нужны расшифрованные имена контактов.

## 7. Реальный статус Tor (2026-11-30)

- Native TorOnionService → Capacitor statusOf → verifyLocalTorStatus → UI: признак inboundListening требует работающей службы, bootstrap и активного локального сокета/accept-loop. Проверка локальной onion identity применяется к опросам и событиям. Ревизия статуса предотвращает перезапись более свежего события задержанным ответом. Ошибка опроса не сохраняет прежний зелёный статус. Это локальная готовность, не подтверждение достижимости удалёнными узлами и не независимая native outgoing queue.

## 8. Офлайн-проверка форматов вложений (2026-11-30)

- security-scan.ts использует attachment-format-policy.ts для ограниченной проверки заголовка известных документов, аудио и видеоконтейнеров. Существующие upload/receive/preview проверки используют общий inspectAttachmentBlob с чтением первых 2 KiB. Неизвестные общие бинарные форматы по-прежнему допустимы по прежней политике. Это не полный парсер и не антивирус. Сетевые сервисы проверки не используются.

## 9. Срок хранения исчезающих сообщений (2026-11-30)

- Единая проверка isMessageWithinRetention применяется на изменённых границах отправки, входящей записи, UI dispatch, авторизации вложений, реакций и одноразового просмотра до периодической атомарной очистки. Не отменяет уже начатую сетевую передачу, не заменяет tombstones и не меняет wire protocol. Полная миграция локального шифрования остаётся незавершённой.

## 10. Срок хранения при резервном копировании (2026-11-30)

- Portable export после декодирования локальной истории синтезирует expiry tombstones, исключает удалённый текст, связанные edits/reactions, неразделяемые blobs и соответствующие sealed outbox frames. Restore синтезирует такие markers для просроченных входящих записей в атомарной транзакции до записи сообщений и декодирования вложений. Старые файлы резервных копий не изменяются; срок зависит от системных часов. Формат V3 и схема БД сохранены.

## 11. Реакции и уведомления (2026-11-30)

- Reaction outbox проверяет каноническую локальную запись и текущий eventId перед отправкой; живой parent, участники, expiry и tombstones обязательны. UI hydration использует bounded bulkGet parent/tombstones и отменяет устаревшие результаты. Системное уведомление из открытого чата повторно проверяет текущие настройки и доступность сообщения после permission check; не является нативной фоновой службой уведомлений. Уже начатые сетевые и системные вызовы не отзываются.

## 12. Уведомления всего рабочего пространства (2026-11-30)

- Index владеет единственной подпиской incoming-notifications на committed P2P events текущей identity. ChatRoom больше не создаёт отдельные системные уведомления. Monitor проверяет актуальную privacy policy и доступность parent перед показом, прекращает pending работу при teardown. P2P listener проверяет canonical deleted marker вместе с parent в одной read transaction. Native permission и hide-content сохраняются; это WebView-bound уведомления, не автономный native background механизм.

## 13. Защищённые готовые вложения Android (2026-11-30)

- putBlob/putReceivedBlob → Keystore-backed AES-GCM binary container, отдельные 1 MiB chunks, 12-byte nonce + 16-byte tag, AAD immutable metadata/generation/index → commit с повторной privacy проверкой. Чтение через getBlob аутентифицирует и повторно проверяет поколение; Tor reader ограничивает расшифровку одним 1 MiB cached chunk плюс текущий диапазон. Cache accounting учитывает ciphertext bytes; portable export декодирует после privacy filter. Имена, MIME, размер и индексы остаются видимыми. Legacy и backup-restored blobs пока не мигрированы, полный preview формирует Blob целиком. Полное шифрование messages/lifecycle ещё не включено.

## 14. Миграция и восстановление защищённых вложений (2026-11-30)

- Android media monitor: bounded legacy scan → durable optimistic claim → authenticated encryption outside transaction → compare claim and canonical consumed marker → atomic replacement. Сбой оставляет оригинал; повторный запуск возобновляет миграцию. Restore: consistent eligibility snapshot → encrypt selected portable files under destination key → repeat live deletion/consumption checks in atomic restore → commit only prepared ciphertext or abort. Local-only storage fields prohibited in V3. Не гарантирует физического стирания прежних plaintext страниц; открытые metadata и messages/lifecycle ещё не защищены полностью.

## 15. Шифрование текста отредактированных сообщений (2026-11-30)

- Локальный и входящий lifecycle edit: AES-GCM sealedEditedText с AAD record key; flags остаются открытыми для существующих правил удаления и закрепления. UI read раскрывает текст и ограниченно мигрирует legacy edits, проверяя canonical deletion; backup V3 раскрывает текст перед экспортом и шифрует при restore. Inventory включает edit envelope. Исходный текст messages и остальные lifecycle fields ещё не переведены на полное шифрование.

## 16. Шифрование исходного текста сообщений (2026-11-30)

- protected-message-body: AES-GCM sealedMessageBody для text/caption с привязкой к id, from/to/timestamp. Локальные и входящие writers готовят ciphertext до транзакции; duplicate detection открывает snapshot и повторно сверяет body при commit, ACK status остаётся доступным. Chat reader раскрывает тело и ограниченно мигрирует legacy записи; уведомления повторно проверяют canonical deletion и body. V3 раскрывает тело при export и шифрует при restore. Метаданные вложений, routing, expiry, статусы и прочие поля остаются открытыми; полная история ещё не переведена на ciphertext, неоткрытые чаты требуют дальнейшей миграции.

## 17. Автоматическое шифрование старой переписки

- Android media monitor запускает отдельный history sweep каждые 15 секунд. Cursor pages 128, bounded message/edit candidates, crypto outside transaction, compare-and-swap с актуальными флагами, parent и canonical deletion. Повторные проходы и restart сохраняют возможность миграции. Chat reader учитывает параллельную миграцию. Работа привязана к живому WebView; служебные метаданные и физические старые страницы не защищены полностью.

## 18. Нативные повторы подтверждений доставки

- JS durable dispatch commit → signed sealed ACK → queueCommittedAck → Android Tor service RAM queue → bounded SOCKS retry worker. Monotonic expiry, current onion identity, bounded attempts and stop cancellation. Accepted queue entry is not delivered status. Fallback direct send remains. No durable native user outbox yet; queue does not survive service/process destruction. Native bridge validates outer shape; trusted JS determines ACK kind after commit.

## 19. Постоянный журнал подтверждений доставки Tor

- NativeAckQueue → NativeAckDisk (noBackupFilesDir, AtomicFile, sync, verified commit) сохраняет sealed ACKs и bounded retry state до сетевой попытки. При restart восстановление зарезервированных попыток, wall-clock TTL, fail-closed corrupt journal. Ordinary stop сохраняет очередь; account wipe после stop очищает обе native очереди, identity transfer учитывает ACK count. Пользовательский outbox остаётся в Dexie; ACK retry не является автономной отправкой пользовательских сообщений. Android service должен быть запущен для повторов.

## 20. Атомарный исходящий commit

- sendP2PMessage → onionSendTextMessage: подготовка local body + sealed Tor frame вне транзакции; messages/outbox/lifecycle commit атомарен. Проверка точного authenticated snapshot, tombstone, expiry, route и duplicate content до записи; ACKed messages не переотправляются. Сеть после commit; неуспешный socket не отменяет durable ownership. Retry повторно проверяет родителя и актуальный frame. Native user outbox пока отсутствует; автоматическое возобновление импортированных backup frames запрещено.


## 21. Ограниченное выравнивание размеров Tor кадров

- При явном opt-in trivo-cover-traffic и разрешённом режиме экономии трафика JSON UTF-8 дополняется пробелами внутри NaCl box до 512/1024/2048/4096 bytes. Подпись v2 охватывает ciphertext, обычный JSON.parse старых получателей принимает trailing whitespace; большие payload и отключённый opt-in не меняются. Crypto worker и inline fallback получают один и тот же флаг. Нативные ACK limits сохранены, старые persisted frames не перепечатываются.
- Дополнительные cover frames проверяют актуальное членство контакта, блокировку, opt-in и локальную готовность Tor до и после шифрования. При data saver неизвестная или cellular сеть не допускает дополнительный трафик; уже начатый socket write не отзывается. Это ограниченное уменьшение утечки длины, не постоянная скорость, не защита от глобального наблюдателя и не полная маскировка сетевых шаблонов.


## 22. Аутентифицированное расписание Android

- Новые и мигрированные scheduled rows используют native AES-GCM с AAD, привязывающим id, chatId, scheduledAt, createdAt и silent. Retry fields остаются изменяемыми. Маркер V2 внутри прежнего TRIVO-SCHEDULED-V1 prefix делает старый vault parser несовместимым в безопасную сторону (отказ расшифровки, а не отправка ciphertext). Plaintext/V1 читаются только для проверенного CAS-переноса; новая запись проверяется round trip до сохранения. Подлинность исторических V1 routing metadata до миграции не доказана. Не меняется wire protocol или схема IndexedDB. Web preview остаётся legacy; закрытый WebView не поддерживает автономную scheduled dispatch.


## 23. Совместимое шифрование Android Keystore

- SecureVault использует VaultAesGcm: encryption init без caller-supplied IV, 12-byte IV от crypto provider, 128-bit tag, прежнее Base64(iv).Base64(ciphertext), optional AAD для bound schedules. Чтение identity/schedule и START_STICKY recovery требует существующий ключ и не создаёт новый. Создание ALIAS при наличии recovery copy без ключа запрещено. Проверяются фактические размеры ciphertext/plaintext; временные byte arrays plaintext очищаются в finally. Java String не гарантирует физического стирания. Старые envelope форматы сохраняются. JVM тесты проверяют JCE, но не аппаратный AndroidKeyStore provider.


## 24. Терминальные записи исходящей очереди и атомарный результат Tor

- Внутренний attemptOutboxOutcome различает sent, failed (socket failure) и skipped (нет допустимой локальной записи/пауза). Public boolean сохраняется. Reconnect/poll drain не блокирует последующие события того же peer из-за локального skip. Проверка text parent, canonical tombstone, route, retention и точного sealed frame выполняется в transaction; terminal outbox rows удаляются без изменения history. Неизвестная identity, конфликтующие route и повреждённый deadline остаются fail-closed для восстановления. После socket I/O обновление retry и статуса sent в одной transaction с повторной проверкой parent/tombstone/expiry/точного frame. ACK remains authoritative. Уже начатый socket не отзывается; очередь всё ещё Dexie/WebView, не автономная native user queue.


## 25. Восстановление и уплотнение синхронизации профиля

- Tor reconnect → проверка актуального членства/блокировки → текущая локальная profile revision → bounded per-peer cooldown и serial publish → прежний signed profile_update. Повторное подключение одного peer не рассылает профиль всем контактам. В outbox хранится необязательный local-only profileRevision, без изменения схемы индексов. В одной транзакции новая revision заменяет старые queued profile updates; равная/более новая pending revision сохраняет exact sealed frame/id. Перед socket write проверяется текущий frame и членство. Уже начатый socket не отзывается; исторические ACK и remote monotonic version остаются авторитетными. При закрытом WebView автономной синхронизации нет.


## 26. Защищённая сессия одноразовых вложений

- Один lease SecureView для всех ChatRoom; native FLAG_SECURE до consumption, отмена при скрытии документа/смене чата/unmount, проверка cancellation перед durable consumption, отзыв isolated URL при закрытии/позднем результате. Нет exit animation чувствительного DOM. Audio поддерживается наряду с image/video; неподдерживаемый file не сжигается. Сетевой download не отменяется, если уже начат; отмена после атомарного burn не возвращает право просмотра. CSS/web не обеспечивает screenshot protection; нативный флаг не защищает от физического фотографирования экрана.
- Решение пользователя 2026-11-30: №1 PQXDH/ML-KEM и №13 жалобы/AI-модерация отложены до отдельного согласования. 18 активных направлений, все 20 в отчётности; обязательные требования публикации не отменяются. Существующий протокол и механизм жалоб не изменяются.


## 27. Расширенная локальная проверка вложений

- Общая проверка upload/download/open использует bounded 2048-byte prefix с 20s timeout и проверкой полноты чтения; поздний read не становится разрешением. Запрещены DEX/compact DEX, JVM class, Mach-O variants, WASM и явные executable MIME; проверка active markup поддерживает UTF-16 BOM и XML declaration/comments. Обычные XML и generic binary attachments остаются допустимыми. Это эвристика формата, не антивирус, не полноценный parser, не проверка содержимого архивов. Источник файла не отправляется сторонним сервисам.
- OneTimeViewer audio использует HTML attribute disableremoteplayback через typed DOM ref: исправляет ошибку React AudioHTMLAttributes без отказа от предыдущих ограничений. Native FLAG_SECURE unchanged.


## 28. Восстановление реакций и актуальность уведомлений

- Signed-in workspace owns reaction recovery monitor: verified Tor status with exact self onion, reconnect and 60-second retry, single-flight per monitor, coalesced triggers, teardown on identity change. Existing durable local pending reaction rows and immutable event IDs reused. Pending flag/parent/identity/block checked before enqueue; canonical queue validation remains authoritative. Existing startup recovery may overlap, existing dispatch single-flight handles same immutable ID. No independent native dispatch; already started network cannot be recalled.
- Incoming notifications verify exact authenticated body, timestamp, one-time flag and consumed state after reading current chat preferences. Tombstone and retention rechecked; stale ordinary previews and consumed one-time notifications suppressed. Existing system notification already submitted cannot be recalled by this change.


## 29. Независимая обработка защищённых отложенных сообщений

- Android dispatch/wake selectors допускают только валидные bound V2 rows; расшифровка и AAD-проверка обязательны при фактической отправке. Повреждённые/legacy rows сохраняются, не отправляются и не блокируют независимые защищённые schedules. Миграция продолжает обработку следующих строк при ошибке отдельной строки, CAS и round-trip неизменны; глобальная проверка полноты миграции продолжает сообщать ошибку и планировать retry. User-facing listOutbox остаётся строгим и сообщает ошибку повреждённого хранилища; count учитывает все строки. Web preview не отправляет Android ciphertext. Нативная отправка при уничтоженном WebView не реализована.
- Исправлен TS2339 в incoming-notifications: явный StoredMessage сохраняет типизированный index signature при spread; privacy gates не изменены.


## 30. Независимое фоновое обслуживание Tor

- WebView poll разделён на single-flight status/inbound/outbound lanes; медленная отправка не блокирует получение локально сохранённых native frames или обновление статуса. Peer reachability TTL обрабатывается независимо. Native replay сохраняет прежнюю дедупликацию и ACK только после commit. Периодическая исходящая обработка и media retries приостанавливаются при неподтверждённой локальной готовности Tor; проверка активности перед следующим элементом, без изменения direct send, wire, retry IDs или durable queue ownership. Stop/start инвалидирует старый generation, не запускает второй экземпляр занятой lane. Уже начатая операция не прерывается, собственная native event replay остаётся прежней; автономный пользовательский outbox при уничтоженном WebView не реализован. 


## 31. Перенос собственного профиля в защищённом архиве

- Optional localProfile в существующем TRIVO-PORTABLE-PACKAGE-V1 внутри password-encrypted V2; старые архивы без поля читаются как раньше. Экспорт из durable local profile; только allowlisted fields, owner derived from signing public key, без Keystore envelope/master key. Импорт проверяет поле до history/identity write. После восстановления истории/приватных настроек/retention сохраняет отсутствующий или строго более новый профиль через существующий native AES-GCM writer и CAS; равная/старая версия не перезаписывает локальные правки. Web profile writer при expected snapshot использует CAS. UI listeners обновляются после commit; автоматической сетевой рассылки из import нет. Identity transfer на chat-empty device запрещён при существующем legacy/sealed own profile, чтобы не оставить профиль чужой личности. Fresh device restore требует не создавать профиль до импорта. Local profile/settings и Dexie остаются раздельными транзакциями: поздняя ошибка восстановления профиля не откатывает уже восстановленную историю/identity. 


## 32. Изоляция экспериментального маскировочного трафика

- Existing opt-in Tor cover packets use four bounded payload sizes matching existing 512/1024/2048/4096 byte plaintext padding buckets. No new wire version, relay, or peer identity. Incoming/outgoing cover frames no longer mutate last-seen/reachability or trigger reconnect profile/reaction events. CoverSendGate shared by timer/manual sends enforces single-flight and invalidates permission on stop; visibility/storage/data-saver opt-in checked again before send. Already initiated sockets cannot be recalled. Real storage unavailable or malformed data-saver preference disables optional padding/cover. Existing signed encrypted receiver discards cover frames. Not constant-rate traffic, no statistical anonymity guarantee, no autonomous native user outbox. 


## 33. Согласование очереди защиты истории с последней локальной настройкой

- Optional local-only historyProtectionRevision/historyProtectionEnabled in existing outbox row, no Dexie index or wire change. Before retry, transaction verifies exact current frame and canonical current protection record. Superseded and legacy rows cannot transmit outdated state; queue-only replacement seals the actual current state and atomically coalesces old rows, with no nested socket send. Existing current immutable event ID reused. Missing local choice retires orphan frame; corrupt state holds without sending. Failed re-seal preserves old row for later retry. Reconnect publication per peer serialized, bounded revision-aware cooldown reused; stale callbacks cannot queue earlier choices. Already started socket cannot be recalled; if the very first seal fails before any queue row, recovery still depends on reconnect/user action. Recipient-side edit/delete policy unchanged.


## 34. Локальная сессия записи голоса и круглого видео

- LocalCaptureSession owns a single permission grant, MediaRecorder, track listeners, chunks and finalization promise. Cancellation detaches callbacks, clears chunks/timers and stops all tracks, including late getUserMedia grants. Duplicate stop does not yield a second file; unexpected stop, disconnected track, recorder error, empty result, attachment limit or 15s finalization timeout fail closed. Voice uses actual capture duration, existing minimum 1s; round video retains 60s default and adds independent duration timer. Both cancel on hidden document or unmount; composer and round video keyed by identity/chat, no late capture sent to a different chat. Explicit send still uses existing encrypted media path. Existing 1GB attachment limit is not an OOM guarantee; capture is WebView MediaRecorder, not native CameraX or offline ASR. Once user-authorized upload starts, this capture lifecycle does not cancel that transfer.

## 35. Управление отложенными сообщениями и проверка архивных форматов (2026-12-01)

- ChatRoom вычисляет captureScope после получения identity; планировщик также scoped по identity/chat. Меню чата открывает планировщик даже без текста. ScheduleSheet читает до 30 metadata-only записей на страницу по существующему byScheduledAt index, не раскрывает body/ciphertext; явно отменяет выбранную запись через serialized + CAS с проверкой чата, ID, исходных времён и silent. Уже начатая отправка не отзывается; после отправки/замены отмена сообщает об отсутствии актуальной записи. Невалидные индексные metadata не показываются; нативный dispatch при уничтоженном WebView не добавлен. Долгое нажатие Send подавляет соответствующий pointer-click, таймер очищается при unmount/смене режима.
- Bounded header checks дополнены ZIP/OOXML/ODF, RAR, 7z и gzip по MIME/суффиксу без распаковки. Это проверка семейства контейнера, не проверка внутреннего содержания, макросов, zip bombs или антивирус. Не изменены wire/schema/ключи.

## 36. Явный выбор резервной копии и проверка актуальности истории (2026-12-01)

- SettingsPage → listAvailableBackups → validated Documents listing: finished files only, size and canonical dates, explicit filename selection, manual refresh; archive rotation cannot silently substitute another file. Separate picker source permits user-selected Android/browser File without Documents filename constraints, reuses size/timeout/authenticated import and identity checks. Picker selection deadline 5min handles older WebView without cancel event; no restore after timeout. This is WebView file chooser, not a new native SAF plugin. Android provider runtime has not been verified here. No new archive format or external upload.
- getMessagesForChat validates retention and canonical deletion for every row, including media-only/legacy rows, re-reads immutable route before and after migration/decryption and preserves concurrent delivery state. One authenticated decrypt per live encrypted row, bounded legacy migration retained; final expiry filter. No claim of atomic UI snapshot across the entire chat. Existing partial encryption remains; no wholesale schema migration. Settings notification switches read the same fail-closed storage policy as dispatch.

## 37. Согласование очереди профиля и дедупликация локальных уведомлений (2026-12-01)

- Before each profile_update retry, onion engine reads authenticated persisted own profile (existing protected profile reader, not cache), checks local owner, current revision and active recipient/block state. Legacy or older revision is re-sealed through existing queue-only compaction; missing/invalid/future local state holds the frame. Current revision is verified again after async checks; frame and recipient rechecked before socket. Queue-only failure preserves previous frame. Profile publication also obtains current persisted snapshot. No cross-database atomic transaction between settings and Dexie; already started network send cannot be revoked, first enqueue failure with no persisted row still depends on reconnect/explicit profile edit. No new wire/schema or native user outbox.
- Incoming notification monitor suppresses concurrent/repeated callbacks per message ID with bounded 2048 attempted entries during one workspace identity lifetime; eligible attempt is recorded before system submission, not a delivery receipt. A muted/blocked precheck does not mark attempted. Dedup resets on monitor teardown and is not persisted across process death. Existing privacy rechecks remain.
- build-458 failed 5 restore tests because mocked Filesystem.stat omitted required type. Test fixtures now model file type; additional refusal tests cover directory/empty/missing files. Production validation unchanged.

## 38. Исчезающие отложенные сообщения (2026-12-01)

- New schedules capture optional immutable deleteAt from durable chat disappearing preference at creation (scheduledAt + duration). Existing V2 bound text context unchanged when field absent; explicit deadline appended to AAD, so altering/removing it fails authentication and older APK readers cannot decrypt new deadline-bearing rows. Retry/CAS/list selection preserves deadline; metadata UI shows expiry. Authenticate before retiring an expired schedule; expiry rechecked after permission/storage awaits, same deleteAt transmitted in mounted and headless paths. Tor message retention remains authoritative after durable handoff. Legacy schedules without deadline retain their previous behavior; no retroactive expiry guessed from new settings. Local support scheduled path bypasses current editing/reply/translation state, keeps the draft, and retains existing local support behavior. No new schema index or wire format; no autonomous native dispatch. Retry wake/backoff can defer physical cleanup, but expired text is not eligible for send.

## 39. Изоляция одноразовых вложений от обычных действий (2026-12-01)

- Shared one-time policy excludes both flagged and consumed attachments (including malformed flags), expired/blocked content from ordinary preview/share paths. ChatProfileSheet omits them from all tabs and only indexes local blob URLs for attachment previews. ChatRoom suppresses automatic preview fetch for one-time messages and guards asynchronous preview completion, strips ordinary UI URL from loaded/received private rows. UploadMedia privateOneTime skips creating a normal object URL; voice, file and round video snapshot one-time mode at upload start, voice now sends oneTime/silent flags and resets one-shot after success. Unsupported document selection is rejected before one-time upload. Existing protected consume-before-display flow remains unchanged. Selection actions hide external sharing for private rows; copy/share/forward check current durable message route, expiry, deletion and consumed marker before handoff. No claim of OS-level DRM or prevention of recipient photographing a screen, no new wire or DB index. Existing local sender consumption semantics unchanged.

## 40. Маскировочный трафик и экономия данных (2026-12-01)

- build-461 strict TS failures corrected at loaded media type boundary, unknown stored-message privacy policy and validated file-ID extraction; no privacy check removed. Runtime non-object rows denied ordinary access.
- Cover traffic uses a bounded randomized circular candidate subset (up to 8) of existing reachable canonical peer keys, excluding self. No decrypt/migrate of entire contact book. Membership, block preference, current owner, readiness, reachability and opt-in rechecked before sealing/sending. Skip ineligible candidates rather than abandon the whole wake; at most one socket send, no new probes. Existing timer/gate and wire unchanged. No constant-rate anonymity or native autonomous user outbox.
- Automatic ordinary media download now honors system NetworkInformation.saveData even when app saver disabled; unreadable/malformed preference denies automatic transfer, normal default and manual downloads unchanged. No new network permission or endpoint.

## 41. Жизненный цикл восстановления нативной входящей очереди (2026-12-01)

- NativeInboundReplay replaces unscoped nativeReplay promise/offset in onion-engine. All poll/listener/initial wakes share one flight. start/stop invalidate earlier generation; a late page cannot begin a commit after stop, and an in-progress commit finishing after stop retains its native copy instead of acknowledging removal. Existing 8-row pages, 32-page cap, offset past failures and commit-before-native-ACK contract preserved. Malformed bridge pages/entries do not authorize removal. Account deletion stops Tor/replay then waits up to 30 seconds for already-started replay work; timeout aborts destructive stages, not a forced cancellation of storage. This guards the native replay lane, not every other independent JS task or startup race. Ordinary shutdown invalidates generation without destroying DB. Six integration-style tests with simulated native queue and account wipe exercise actual shared replay algorithm; not physical runtime proof.
- Native status verification rejects invalid port/type metadata before UI publication; unavailable listener remains non-ready; valid legacy optional fields unchanged. No wire/schema changes or new native dependencies.

## 42. Согласованный запуск и остановка Tor (2026-12-01)

- TransportStartup tracks a single native bootstrap generation; cancellation checked after identity, durable inbox recovery, listener binding and native start. Recovery stops between rows after cancellation. stopTransport invalidates startup and polling, waits for startup to settle before native stop, then waits native replay, poll lanes and currently tracked sealed dispatch/result flights. Timed-out work aborts account wipe rather than deleting DB/identity concurrently. Late native status events ignored while stopped. Initial automatic outgoing retry enters the existing tracked polling lane. Account-wipe flag rejects new transport start/send/probe and dispatch admission; explicit restart required after unsuccessful wipe. In-flight work is not forcibly cancelled; no claim that all independent application DB writes or native callbacks are covered. Ordinary shutdown retains queued messages and permits later start. No new wire/DB/native API.
- Six new automatic regression tests: five startup/wipe coordination tests and one maintenance idle barrier. Existing successful CI evidence retained; no manual device tests in the coding backlog.

## 43. Конфиденциальные превью списка чатов (2026-12-01)

- p2p summary writers and readers now consult the actual Dexie message, canonical deletion/consumed markers and retention in a read transaction. A cached preview with no verifiable source ID, deleted/expired/mismatched/redacted source is hidden; one-time/consumed content uses a generic placeholder. Cache repair uses existing protected chat metadata CAS, comparing ID/time/text, retaining profile, ordering and unread; actual messages are untouched. Temporary lookup failures hide the preview without deleting the cache; a failed CAS is retried on later reads. The two databases are not atomically coupled, so an already rendered preview may remain until the next refresh; old unbound summaries lose only their cached preview. ChatList single-flight refresh prevents older overlapping loads and ignores unmounted results. No new schema, wire, dependency or external service. Four regressions include a real AES-GCM encrypted summary cleanup round trip, not a physical-device integration test.

## 44. Атомарная передача реакций и управление в чате (2026-12-01)

- The reaction-specific queueDispatch branch validates the live parent and canonical actor/event/revision in its existing write transaction. Insert/reuse sealed frame and clear the matching intent's outboundPending together before any socket send; already handed-off intent without frame cannot generate another frame. Legacy pending rows missing an event ID can allocate it once in a guarded transaction; malformed IDs are not silently replaced. Local toggle initiates handoff independently of UI hydration. Existing Tor ACK and retry remain authoritative. Recovery generation invalidates work after disconnect/reconnect. Reactions toolbar and badges indicate own reaction; tap an existing core emoji to add/remove, with one local action at a time and chat-scoped UI completion; deleted/blocked messages cannot start this action. No wire/schema/dependency change. Four new unit regression tests for handoff decisions and reconnect invalidation; actual IndexedDB/native integration not claimed.

## 45. Жизненный цикл предпросмотра и дополнительные форматы (2026-12-01)

- media-store separates validated attachment loading from ordinary object URL registration. Sender and receiver use the same registry; deletion/repair/consumption revokes registered URLs and invalidates in-flight ordinary preview. A foreign or stale blob URL is not accepted as a cache hit; local existence and consumption checked. Single-use viewer validates live parent before fetching and does not create an ordinary URL; creates isolated URL only after the existing consume transaction commits and session remains active. Cancellation after consume retains the tombstone. No new protocol or DB schema. This guards in-process URL lifecycle, not physical erasure or OS-level DRM; a file replacement with no revocation signal is not an atomic generation check for legacy data. Four integration-style tests exercise actual media-store with real Blob header inspection and mocked DB/Tor IO.
- Added bounded AVI, ADTS AAC, legacy Office compound container header matching including generic MIME. Not a full decoder, office parser, macro inspection or antivirus. Existing supported formats and generic attachments unchanged except these known family checks.

## 46. Приоритет полезного Tor-трафика и бюджет маскировки (2026-12-01)

- Tor cover admission now checks active dispatch/outbox/download flights and one indexed due outbox key before preparing optional packets and again before socket admission. Storage failure suppresses dummy packets, not real traffic. A shared monotonic in-process CoverAttemptBudget allows at most 30 dummy socket attempts per rolling hour with a 60-second minimum interval; failed sockets also consume allowance. Timer restart/manual calls do not reset it, but process restart does. Existing single-flight timer and contact/block/opt-in checks remain. This is not atomic scheduling of all Tor sockets, does not count protocol overhead or outgoing blob streams, and does not provide constant-rate anonymity. System NetworkInformation.saveData suppresses optional padding/cover even on Wi-Fi, independently of the in-app saver switch. Settings explain the policy in Russian/Kazakh/English; no new wire/schema or dependency. Three regression tests for budget, priority and system saver.

## 47. Согласование резервного копирования и восстановления (2026-12-01)

- Shared BackupOperationGate rejects overlapping manual/automatic export, restore and pruning in one WebView; no queued cleartext password or concurrent large buffers. Account wipe closes admission and waits for active operation (30s timeout aborts deletion; does not cancel an ongoing picker/storage write). Rotation serialized with auto preferences, validates directory metadata and candidate stat, retains just-published archive despite clock rollback, skips pruning if publication missing or gate busy. No cross-process lock or atomic filesystem stat/delete. Export validates UTF-8 plaintext against the existing V2 Base64 ciphertext ceiling before encryption, plus final envelope size before write. Existing archive format and import behavior unchanged. Seven regressions: gate/wipe 3, real import function with mocked IO 1, rotation 2, size boundary 1. No new dependencies/native APIs.

## 48. Подготовка аватаров и надёжное редактирование профиля (2026-12-01)

- profile-avatar.ts validates supported raster input (JPEG/PNG/WebP/BMP, maximum 20 MiB), uses existing bounded signature read and decoder timeout, then downsizes to <=256 px edge with aspect ratio and tries smaller encodings until the existing 65536-character signed-profile limit is met. PNG/WebP use transparent encodings; JPEG/BMP use JPEG (white background if needed). Fresh local raster encoding discards source metadata; original never sent/persisted by this path. Decoder dimensions checked after image decode, not a complete image-bomb parser; unsupported formats rejected. Canvas and URL released in finally. No new dependencies, protocol, or external services.
- ProfilePage now only publishes committed values, one edit at a time, retains draft on failure and shows localized feedback. Async preparation/updates scoped to mounted identity, no late avatar write after selection becomes inactive before save. An already-started save can finish; not a global account-wipe barrier. Local profile subscription updates visible fields. Profile publishing uses existing revision cooldown at shared per-peer writer (manual reannounce/edit/reconnect) rather than just reconnect; newer revisions bypass cooldown, failed queue releases claim. Five tests cover input/resize/encoding fallback/cancellation policy; real WebView decoder behavior not claimed.

## 49. Остановка миграций перед удалением аккаунта и управление уведомлениями (2026-12-01)

- LocalMaintenanceGate coalesces monitor history/media/cache jobs per key, rejects new work after wipe and drains already admitted work before Dexie deletion. Existing epoch invalidation stops migration between rows. A 30-second deadline aborts destructive deletion; ordinary monitor stop does not close admission. This is a barrier for these monitor jobs, not all independent DB calls or native tasks.
- Global notification switches write and verify the preference before UI success. Restrictive changes invalidate pending permission/privacy checks, wait submitted native schedule calls, cancel pending and remove delivered app notifications. Browser notifications retained in a bounded registry are closed. Cleanup failure is shown in RU/KK/EN; already read notifications or OS notification history are not retractable, and native operation completion is not equivalent to an OS-level guarantee. New alerts arriving during cleanup are suppressed. No dependency or schema/wire changes.

## 50. Состояние отложенной очереди и единый монитор исчезающих сообщений (2026-12-01)

- describeScheduledEntry derives a metadata-only display state and optional next attempt from existing validated queue rows and retry policy; damaged or legacy Android rows show recovery required, expired rows await authenticated retirement. No content/ciphertext in UI, no delivery claim and no change to scheduling, network, or cancellation authority. Outbox publishes local invalidations after committed writes; the opened sheet coalesces notifications and refreshes on foreground/minute, localizes controls in RU/KK/EN, ignores cross-chat cancellation completion. No cross-process push subscription, new dependency, wire or database schema.
- IdentityProvider owns the sole expiry monitor (removed duplicate Index timer); it coalesces tracked purges and closes/drains before destructive account deletion using existing 30-second LocalMaintenanceGate. This covers the monitor, not all direct deletion callers. Existing atomic tombstones and retention rules unchanged. Two policy regression cases cover status and content exclusion; no new physical-device tests.

## 51. Независимое восстановление исходящих очередей Tor (2026-12-01)

- Periodic retry groups due sealed-frame metadata by peer and processes up to three independent peer recovery lanes; reconnect shares the same per-peer single-flight. Each pass limits attempted rows to 16, preserves per-peer creation order, skips blocked content, rechecks due time and retains existing terminal/ACK validation. A failed socket stops only that peer pass; independent failure does not abort other lanes. Busy reconnects are deferred to the durable queue, not held in an unbounded in-memory task list. Shutdown waits tracked peer drains plus existing dispatch flights. Fresh direct dispatch is not globally throttled by this recovery limit; scan still collects metadata for due rows; no native autonomous user outbox.
- Native send/probe executor callbacks capture the service instance before queuing and reject replacement service at execution. This does not revoke a socket already started or independently prove network delivery. Three coordinator tests cover parallel progress, dedupe/cap, cancellation/failure isolation. No protocol, schema or dependency change.

## 52. Защита организации переписки (2026-12-01)

- Existing folder-assignments-v1 and starred-chats settings migrate in place to AES-GCM authenticated envelopes bound to their storage keys on Android. Legacy array favorites become explicit choice map; missing choice falls back to the old per-chat preference, explicit false overrides it. Both chat list and room use one authority. Conditional writes retry conflicts; no separate plaintext backup or cache. Foreground migration and wipe barrier; key-loss inventory detects even damaged envelopes. Browser retains local plaintext operation. Folder membership reads are scoped to the current selection and failed saves are visible. Folder names in localStorage remain plaintext, portable backup format unchanged, no claim of complete DB encryption. Four mocked persistence/real WebCrypto regression cases.

## 53. Шифрование каталога папок и согласованное управление (2026-12-01)

- trivo-chat-folders-v1 migrates from localStorage into settings via existing authenticated organization storage on Android (plain IndexedDB in web preview). Stable legacy IDs and order, normalized positions, one system folder, bounded validated catalog. Before deleting legacy copy, read back committed record and authenticate/compare normalized contents; conflicts retain legacy data and surface failure. Complete migration before edits. Cross-store deletion is not atomic against an old concurrently running version. New folder IDs use UUID; both screens subscribe to committed changes and ignore stale loads, selected deleted tab falls back to system. Memberships for deleted folders may remain orphaned encrypted records; IDs not reused. No change to backup format.
- build-474 failed 1/751 unit tests: concurrent dynamic key-module import reached real Dexie with missing IndexedDB in test environment. Use static shared key import (no weakening of concurrency assertion); five additional catalog regression cases. Panic stops retention and preference migration before database/identity deletion just like normal deletion. New build pending.

## 54. Перенос папок и избранного в резервных копиях (2026-12-01)

- Optional organization extension inside the existing password-encrypted portable V1 package in V2 envelope; older archives remain readable. Validated normalized catalog, assignments and explicit favorite choices, 1 MiB UTF-8 per local record, no unknown extension fields or device-bound ciphertext. Export uses independent committed reads and filters deleted/system folder memberships. Restore occurs after identity checks, committed history and expiry purge; existing names/order/memberships and explicit favorite choices win, new groups and their assignments are restored, including fresh device. Each setting commits separately; retry may complete a partial restore, no global atomic snapshot or cross-store transaction. Folder observers refreshed after committed writes. Existing custom organization, including orphan assignments, blocks identity replacement. Four policy/round-trip tests plus two import ordering tests; no new dependencies or database schema.

## 55. Перенос старых реакций в основную историю (2026-12-01)

- Legacy reactions-* settings are converted lazily on access, after foreground on Android and before backup export, using bounded key pages and 64-message transactions. Validate source map, check exact parent route/participants, retention and deletion markers, never overwrite canonical reaction/tombstone. Imported reactions are inert revision 1 without event ID/pending flag, so old reactions cannot be sent again. Delete or reduce legacy record only via compare-and-swap after committed Dexie batches. Missing parents without marker remain recoverable in legacy storage and are not exported; malformed snapshots are preserved and abort export, with legacy UI read fallback. Identity transfer rejects surviving legacy keys. Wipe waits tracked migration. Reaction metadata is still plaintext in Dexie; no full database encryption claim. Three policy cases cover routing, expiry, format, no replay. No new dependency/schema/protocol.

## 56. Защита остаточных реакций и безопасное восстановление истории (2026-12-01)

- Legacy reaction migration encrypts unresolved valid maps in place on Android (AES-GCM bound to original legacy key), with CAS after canonical transactions and key inventory detection. Browser remains plaintext; malformed legacy source is retained, and key/authentication failure cannot fall back to reading ciphertext as a map. Canonical Dexie reaction metadata remains plaintext. Oversized residual maps fail explicitly and retain source.
- Portable reaction rows now validate canonical key, actor, emoji/removal and revision. Archive and restore retain only inert historical data, remove outbound event IDs, set pending=false. Export drops orphan/expired reactions; restore verifies actual merged parent and canonical deletion marker in bounded batches inside the transaction, preserves existing local canonical rows. Old archives with noncanonical reaction rows are rejected rather than silently converted; existing valid archives remain compatible. Six focused codec/policy cases, no schema/dependency/protocol changes.

## 57. Защита служебных ключей резервной копии и реальные транзакции IndexedDB (2026-12-01)

- Backup import/export detects reserved lifecycle key namespaces even with mismatched secondary indexes (deleted/consumed/contact revocation/reaction/profile). Reject damaged or disguised records before archive replacement or restore writes. Restore looks up deletion markers for reaction-only parent IDs as well as imported messages; existing canonical marker wins. No wire/schema change. Two focused policy tests.
- Existing CI runs one isolated local Chromium test via Bun browser bundle and Node HTTP result harness, 60-second result timeout, fresh temporary browser profile. Actual production IndexedDB/Dexie paths cover v1 contact upgrade, concurrent CAS, legacy reaction migration, deletion and inert reaction restore, portable export, invalid archive rejection, multi-table rollback. Synthetic records only; browser integration does not verify Android Keystore or native bridge. #18 remains 99.5 until required real boundary coverage and successful CI are established. No new npm dependencies.

## 58. Шифрование содержимого реакций Android (2026-12-02)

- Canonical reaction emoji (including removal null) now uses authenticated local AES-GCM, binding SHA-256 of canonical identity/revision to the existing Keystore-backed key. Route, actor, timestamp and event ownership metadata remain readable for authority and indexes. Local toggle uses bounded optimistic retries with exact snapshot compare; dispatch handoff/retry decrypts outside transaction then rechecks exact stored snapshot before writes. Incoming signed reaction and restore prepare before Dexie write; legacy conversion precomputes and retains source if parent changed; periodic bounded migration encrypts existing live canonical rows. Browser remains plaintext, transport and backup format unchanged. Corrupt envelopes fail closed; no fallback to plaintext. Portable export decrypts and strips replay intent. Four focused crypto/policy tests. No full DB encryption claim.

## 59. Первый действующий офлайн STT pipeline Android (2026-12-02)

- Native OfflineSpeech Capacitor plugin uses Vosk Android 0.3.75/JNA 5.18.1, one worker and one active job, private no-backup model copy, in-memory PCM chunks, explicit cancellation, no microphone/network/audio file persistence. Build script downloads publisher EN/RU small model ZIPs, checks pinned SHA256, bounds and validates paths, stages assets (not tracked); APK packages both models, approximately 85 MiB compressed models plus native runtime. Model archives preserve upstream files and notice. Kazakh not bundled yet. Native libraries/ABI/16K compatibility and first inference not yet verified by this commit.
- WebView decodes downloaded same-origin blob into 16kHz mono PCM, bounds compressed bytes and validates decoded shape/duration, explicit language, progress, cancellation on hide/unmount/account wipe. 120s limit; decodeAudioData may allocate before shape validation. No cloud fallback. RAM-only transcripts keyed by audio URL and selected language. Voice playback and waveform reject non-local sources. Three policy regression tests, CI builds verified model assets; actual model inference still requires automated confirmation. No Dexie schema or wire changes.

## 60. Исправление сборки STT и казахская модель (2026-12-02)

- Build-481 passed unit, actual IndexedDB, TypeScript and web build, failed at prepare model due to incorrect graph/words.txt requirement. Validate am/final.mdl, conf/model.conf, conf/mfcc.conf and HCLG or HCLr+Gr graph; retain strict archive SHA256 and path/size checks. Add older SAIDA Kazakh 0.15 (two independent identical digests), pinned fallback mirror for unavailable official archive, explicit Vosk AAR. Three source ZIPs total ~125 MiB; actual APK size unknown. Compare copied model digest marker to packaged asset and repair incomplete/stale model; worker termination releases native handles.
- Add Kazakh explicit/default language, interrupt stalled bridge/decode waits, discard late audio buffers, block overlapping pending decodes. Account wipe clears all cached transcripts; revoking a managed media URL invalidates every language and closes active panel/job. No changes to transport/schema. Three new JS tests. Existing CI API35 emulator additionally runs one Android instrumentation case loading all three bundled models and processing PCM, checks actual English speech from synthetic eSpeak fixture; Russian/Kazakh silence tests prove loading/inference only, not accuracy. Test APK and fixture not shipped as production assets. Native result pending CI. No separate emulator launch or personal-phone checks.

## 61. Согласование Android Kotlin и длинные голосовые (2026-12-02)

- Build-482 prepared all three pinned models successfully, then failed on generated Cordova AndroidTest duplicate Kotlin classes (stdlib 1.8.22 vs jdk7/jdk8 1.6.21). Align all modules' Kotlin runtime variants to the existing root 2.1.0 setting, not just app; preserve instrumentation and all security checks. No dependency version bump relative to the existing app.
- Offline speech now accepts up to 300 seconds (9,600,000 native PCM bytes), keeps 16 MiB compressed and 24 million decoded sample caps, aborts after 10 minutes, and reuses already-mono 16kHz decoded buffer rather than copying the full recording. Multichannel conversion still uses bounded existing rendering path. UI limits synchronized for RU/KK/EN; boundary tests updated. No cloud, wire, schema or queue ownership change; inference, long audio performance and APK pending exact CI. Remaining native dispatch and encrypted history not implemented by this package.

## 62. Защита временных буферов и отмена чтения вложений (2026-12-02)

- Completed-blob AES-GCM seal/verify and open paths wipe owned temporary plaintext buffers on success/failure; copied raw local key and local-record encoded/decoded buffers are wiped after WebCrypto. JS strings, Blob copies and platform internals cannot be guaranteed erased. No encryption format changes.
- Per-reader single-flight prevents concurrent cache overwrite; close rejects late plaintext/encrypted reads. Recheck close and durable authorization after the Dexie await, wipe output on failure; duplicate-authentication reads discard verified plaintext immediately. Two targeted regressions for concurrency and close. No native queue or full-history encryption claim.

## 63. Сверка разрешения уведомлений и отменяемое чтение речи (2026-12-02)

- Build-483 completed/success, API35 actual native test passed: English synthetic speech contains count word, RU/KK bundled model load and silence inference. APK, integrity and existing automated Android checks passed. No claim of RU/KK recognition accuracy or measured five-minute performance.
- Incoming notification rechecks canonical contact revocation and consumed-media authority with message in the existing read transaction; missing/changed attachment identity or malformed one-time state suppresses stale previews, including after permission waits. Existing contact-only and mute policy preserved. A notification already submitted to OS cannot be recalled by this check.
- Bounded audio read cancels a stalled ReadableStream without waiting for producer cancellation; speech fetch and stream waits are abort-raced, discard late owned data, clear compressed buffer when still attached. Four focused regression tests, no dependencies, schema or protocol changes. Native dispatch/full history protection remain unfinished.

## 64. Независимая очистка просроченных отложенных сообщений (2026-12-02)

- Scheduled maintenance wakes at min(delivery wake, immutable expiry); authenticate before CAS deletion, including blocked/offline schedules. Optional expiryRetryAt validates and bounds failed cleanup to 60s, preserves delivery attempt count and V2 AAD. Clock correction does not authorize delivery after a cleanup failure. Single wake planner during dispatch; synchronous save admission and chat-scoped completion. Three focused regression cases. No schema-version, wire, dependency or native queue change. Full native autonomous dispatch remains unfinished.

## 65. Единый визуальный отчёт о готовности (2026-12-02)

- Постоянный контракт представления всех 20 направлений: [AGENTS2.md, раздел 11](AGENTS2.md#11-постоянный-компактный-формат-отчёта). Единственный актуальный источник процентов и приростов — [PROGRESS.md: актуальный график направлений](PROGRESS.md#актуальный-график-направлений). В каждом отчёте один вертикальный график с последовательными видимыми номерами 1…N после каждой сортировки (сейчас 1…20), названиями, горизонтальными полосами 0–100%, процентом и отдельным приростом справа; одна компактная строка на направление, без больших вертикальных промежутков (2026-12-07). Подтверждённые 100% не удаляются и стоят первыми (зелёные), активные остальные строго по убыванию (серо-синие), при равенстве постоянный технический ID, приостановленные направления внизу. Номер строки — позиция в графике, не технический ID; ID сохраняется во внутренней привязке и истории. Все утверждённые направления остаются, новых фиктивных не добавлять. Положительный прирост текущего пакета зелёный, предварительный до CI явно помечен; отсутствие изменений 0. Итоговые счётчики и общая готовность под графиком. GitHub Markdown использует переносимый текстовый эквивалент; чат отображает цветные полосы точной длины. Никаких изменений архитектуры приложения, состава направлений или методики оценки. Не дублировать изменчивые проценты в этом файле.

## 66. Восстановление очередей Tor и актуальность доступности (2026-12-02)

- Bounded peer poll workers wait for existing lanes to settle rather than dropping due peers; deduplicate peer list and recheck active admission. Direct reconnect retains non-queuing path. TransportObservationEpoch invalidates pre-stop asynchronous native probe/send presence results. Stop clears peer presence and publishes offline; connection establishment checks epoch before continuing hello/drain. Durable frame receipt semantics unchanged. Three targeted regression cases; no new dependencies, native queue, schema or wire changes. Native delivery without WebView and full history protection remain open.

## 67. Жизненный цикл ключа и безопасный перенос истории (2026-12-02)

- LocalDataKeySession shares one key acquisition per account, revokes late results and closes admission before database deletion; waits up to 30 seconds for existing wrapper bootstrap, fails wipe on timeout. Existing already-issued CryptoKeys are not guaranteed revoked. Legacy history migration skips malformed/oversized body and edit records while retaining originals; portable backup checks record-count budget before any key acquisition. Four focused regression cases. No schema, protocol, dependencies or native queue changes. Full history metadata encryption and native autonomous delivery remain open.

## 68. Удаление ключей Android и проверка Keystore (2026-12-02)

- Account wipe verifies recovery artifact removal and deletes both local data wrapping and identity aliases, with post-delete alias verification. Native and JS temporary key bytes are cleared on validation/crypto failures. Added disposable-alias AndroidKeyStore integration using production key generator, AES-GCM codec and alias deletion helper; tests randomized IV, wrong-key rejection, non-exportability and missing-key behavior. Reuses existing CI emulator, not a new device run. Does not test the entire Capacitor bridge or revoke all issued in-memory keys. No protocol/schema changes.

## 69. Повторное использование офлайн-расшифровок и изоляция аудио (2026-12-02)

- Memory-only transcript cache now retains confirmed silence, refreshes LRU on read and restores results when reopening or switching language. Audio URL change remounts the private UI to prevent stale text from rendering before effect cleanup. Late native begin receives cancellation, malformed PCM rejected before allocation, mutable native transcript buffer overwritten on release. Two focused regression tests. No disk transcript storage, network, schema, wire or dependency change. RU/KK speech accuracy, full bridge testing and closed-app delivery remain unconfirmed.

## 70. Отменяемая подготовка вложений и локализованная проверка файлов (2026-12-02)

- UploadHandle abort now propagates through header inspection, image decoding and metadata-stripping canvas encoding via AbortSignal. Header reads discard and overwrite late owned bytes; timers/listeners released; no progress or new storage commit after preparation cancellation. Existing cleanup of unreferenced blob after an in-flight disk commit remains. Browser-managed work may finish later, but results are ignored. RU/KK/EN warnings accurately explain bounded file-type checks without antivirus claims. Four focused regression tests, no dependency/schema/wire changes. Not full content malware scanning or guaranteed erasure of platform-managed buffers.

## 71. Объединение обновлений профиля и согласование очереди (2026-12-02)

- ProfileBroadcastQueue serializes full contact-list passes, coalescing rapid changes into one latest pending revision; retains existing four-peer batches, individual authorization and encrypted outbox. A failed pass does not poison the next. Exact current queued revision permits atomic duplicate/older-frame compaction; a superseded callback cannot alter a newer queue. Remote hydration rejects mismatched authenticated/indexed revision and retries changed rows after decryption/migration. Three regression cases for coalescing, failure recovery and compaction. No schema/wire/dependency changes; native autonomous dispatch and complete metadata encryption remain open.

## 72. Восстановление реакций без ожидания сетевой доставки (2026-12-02)

- Recovery of durable reaction intents runs through four bounded workers, rechecks canonical row identity and cancellation, and uses queue-only encrypted handoff in the existing Dexie transaction. Regular Tor poll performs network delivery; no native queue or extra protocol. Normal user actions still attempt immediate delivery. Failed individual records remain for retry, unrelated intents proceed. UI listeners are isolated and failed local hydration clears its generation marker. Two focused regression cases for parallelism and cancellation. Closed-app autonomous dispatch and full metadata encryption remain unfinished.

## 73. Раздельный учёт выполненного кода и подтверждения CI (2026-12-02)

- КРИТИЧЕСКОЕ УТОЧНЕНИЕ ПОЛЬЗОВАТЕЛЯ (2026-12-02): в каждом отчёте разработки сразу показывать численный прирост именно за текущий кодовый пакет по всем направлениям, даже пока CI выполняется. Для сохранённого, но ещё не подтверждённого CI кода использовать обоснованную предварительную инженерную оценку (+N% или +0,N%, с пометкой «предв.»); не заменять её нулём только из-за ожидания CI. Справа в графике отдельно: текущая подтверждённая готовность, прирост текущего пакета (зелёный плюс; предварительный явно помечен), при необходимости отдельная колонка прироста ранее сделанных пакетов, подтверждённых в этом цикле. Не выдавать прошлый прирост за текущую разработку. Указывать отдельно общую подтверждённую и предварительную готовность; при success перенести уже записанный прирост в подтверждённую базу один раз, при failure не подтверждать и уточнить после исправления. При отсутствии изменений по направлению показывать 0, при одном лишь оформлении прирост кода 0. Не начислять фиктивные проценты за тесты, сохранение инвариантов или ожидание. 100% зелёным только после завершения и подтверждения. Сохранять оценку по SHA пакета в PROGRESS.md, не терять при переходе в новый чат.
- Изменение только отчётности, без изменения архитектуры приложения.

## 74. Защита восстановления истории и временных буферов резервных копий (2026-12-02)

- Restore canonical deletion lookup covers message bodies and mutable lifecycle-only mirrors (edits/pins and reactions), rather than reactions alone; independent contact, profile and file-authority namespaces excluded. Existing atomic deletion cleanup then removes stale mirrors. Export rejects mismatched authenticated remote profile revision before media encoding. Backup preflight fails at first cursor budget overflow and plaintext-only history receives the same JSON budget as protected history. Owned PBKDF2 password, AES-GCM plaintext and media codec byte buffers are cleared in finally blocks; returned Blob contents preserved, immutable JS strings/platform buffers not guaranteed erased. Three targeted regression cases plus existing backup/codec tests. No format/schema/dependency change or native queue. Full metadata encryption remains open.

## 75. Локализация уведомлений и отзыв запоздалого системного оповещения (2026-12-02)

- Generic hidden, attachment and view-once notification text follows app-language in RU/KK/EN with English fallback. After native schedule settles, recheck current durable eligibility (deletion, retention, consumption, block, mute, monitor teardown); if false or read fails, cancel pending ID, then inspect delivered alerts and remove only matching ID. Global privacy revision/cleanup still owns tray-wide changes. Native OS might show an alert before withdrawal; no guarantee of retracting already seen content, no closed-WebView receiving or new permission claims. Three new regression cases plus updated language assertions, no dependency/schema/wire changes.


## 76. Независимая передача отложенных сообщений и защиты истории (2026-12-02)

- Scheduled send transfers the same immutable message ID to the atomic protected message + sealed Dexie outbox transaction, then releases the scheduler without waiting for remote socket I/O; existing Tor poll performs delivery. Mounted and headless Tor paths use the same mode, ordinary direct send unchanged. A late mounted identity or preferences read rechecks the selected schedule; cross-DB atomic cancellation is not claimed. Clock rollback recovers blocked zero-attempt retries and retains expired state for pending expiry cleanup. History reader shares migration eligibility; protection announcements use queue-only handoff, isolate observers, and skip absent default reconnect record. No schema, wire, dependency or native queue change. Closed-WebView autonomous delivery and full history metadata encryption remain open.


## 77. Изоляция служебных записей и независимое шифрование настроек (2026-12-02)

- Shared independent lifecycle namespace guard protects profile/contact revocation/history-protection and deletion/consumption authority from ordinary message-ID cleanup, including damaged secondary indexes with recognizable reserved keys. Applied in live purge, legacy hidden-message migration, portable parent collection and export/restore cleanup. Normal edit/reaction cleanup retained. One-time view rejects malformed consumption state. Android background preference migration encrypts healthy later chats after an independent failure, leaves failed originals and reports incomplete pass for retry. No new schema/wire/dependencies/native queue; full history metadata encryption and closed-WebView delivery remain open.


## 78. Независимое восстановление вложений и безопасность архивов (2026-12-03)

- Tracked media retry lane is independent of outbound message drain, selects up to four oldest active partial transfers, verifies current request and durable parent/block/revocation/consumption before retries, checks cancellation again after sealing. Existing stop barrier includes media lane. No second queue or native closed-app delivery claim. Portable backup rejects malformed privacy flags/retention and mismatched history-protection namespace/revision; missing/null legacy deadlines retained. Native recovered signing-secret bytes are cleared even on invalid length. Four focused regression cases; no schema/wire/dependency change.


## 79. Реальная граница Android bridge и устойчивость распознавания (2026-12-03)

- Existing API35 CI launches installed MainActivity and exercises actual WebView nativePromise calls, checking Tor status/invalid offset, bound vault roundtrip and wrong context rejection, native FLAG_SECURE and speech begin/append/finish/cancel with synthetic silence. Provider and English inference tests retained. Native readiness gate clears event listeners on timeout and tracks settlement. Speech validates reported duration against frames, actual resampled mono 16kHz buffer, canonical PCM, and guarantees failed call rejection even on cleanup failure. No schema/wire/dependency changes; exact CI pending. No claim of real RU/KK accuracy, all-plugin exhaustive coverage or closed-WebView delivery.


## 80. Единая проверка защиты истории и безопасная доставка (2026-12-03)

- Shared canonical history-protection validation covers UI, live enforcement and portable archives. Invalid local choice fails closed; newer signed remote choice may repair an invalid advisory row without indexed revision rollback. Removed contacts cannot publish protection updates or receive new text commits/old private frames until explicitly restored. Final exact queue frame/authority check precedes socket; control events unchanged and in-flight socket not recallable. Notification cleanup cancels pending then delivered; browser post-display eligibility check closes only its own stale alert. Scheduled retry persistence error isolated from other due items. No schema/wire/dependency/native queue changes; two targeted regressions; CI pending.


## 81. Автоматическое восстановление моделей и защита файлов (2026-12-03)

- Pinned archive -> bounded per-file SHA-256/size JSON inventory -> signed APK assets -> streamed validation of cached or staged extraction against APK inventory; unexpected files, mismatched lengths/digests and invalid paths trigger repair/rejection. Cancellation checked per block. No network at recognition time. Existing native inference CI covers English and Russian synthetic count speech, Kazakh load/silence, and same-length cached file corruption repair; no WER claim. Attachment scan rejects ambiguous provider filename suffixes and active markup roots. No new schema/wire/dependency; exact CI pending.


## 82. Исправление native speech bridge и восстановление вложений (2026-12-03)

- Build-504 native bridge failed in speech lifecycle while direct recognizer/Keystore tests and APK smoke passed. Fixed value-based job ID matching before atomic cleanup using slot reference; actual bridge scenario exercises successive jobs after finish and cancel. Initial/retry attachment request authority is shared and rechecked after sealing, cancelled owners cannot overwrite live progress; merge exact recovered manifest indexes, isolate invalid chunks, serialize recovered assembly with inbound writes, check current request and revocation in chunk commit. Clear owned verification buffers and retain valid persisted chunks. No schema/wire/dependency changes; exact CI pending.


## 83. Отложенные сообщения, отзыв уведомлений и исправление CI (2026-12-03)

- Scheduled admission and Tor retries honor durable removed-contact authority; encrypted pending schedules retain identity and attempt count, privacy control events remain eligible. Final text socket gate includes current retention and delivery state. Native scheduling rejection triggers targeted withdrawal. Build-505 unsupported Android ICU regex replaced with exact Russian count-word token check; build-506 large blob timeout addressed through length/all-byte comparison rather than generic deep equality, same full data checked. Two focused regressions; exact CI pending, no schema/wire/dependency changes.


## 84. Поколение speech session, восстановление очереди и ключей (2026-12-03)

- Build-507 exact code green including actual native bridge and Russian synthetic count recognition. Automation direction completed within agreed scope. Native jobs capture unique generation objects instead of string-based cleanup; scheduled retry-write failure cooldown is bounded, per-ID/creation time, monotonic and RAM-only. Partial chunk inventory treats damaged marker as protected; protected-row existence queries stop at first match. No new schema/wire/dependencies; exact new CI pending. Remaining full metadata encryption, closed-WebView delivery and actual Kazakh speech open.


## 85. Аутентификация параметров приватности сообщений (2026-12-03)

- Live encrypted message body now binds immutable retention/silent/one-time-view/round-video choices as sixth authenticated payload element, including attachment-only messages. Original five-element payload is still readable. Concurrent delivery/consumption stay mutable, but migration and retry compare immutable privacy bindings. Outgoing retry authenticates protected body before acting on visible retention fields and compares snapshot in final DB gate. Backup decode reuses same body verification. Query-required fields remain visible; old envelopes still lack the new binding, no complete metadata encryption claim. No schema/wire/dependencies; exact CI pending.


## 86. Автоматическое обновление старых защищённых сообщений (2026-12-03)

- Existing bounded Android history sweep upgrades legacy encrypted body payloads using ciphertext-size budget and exact snapshot CAS. Five-element payload becomes six-element privacy binding; unmarked six-element envelope verified before attaching hint. Actual open validates hint and payload. Previously unbound values cannot be retrospectively authenticated. One-time viewer authenticates parent before fetch and rechecks snapshot in consume transaction. ACK/consumption preserved; deleted/expired rows cannot be resurrected. No schema/wire/dependency change; exact CI pending; query-required fields remain visible.


## 87. Восстановление завершённых загрузок и отмена сборки (2026-12-03)

- Build-510 exact CI passed. Incoming media assembly binds exact owner, invalidates damaged indices and retries full assemblies through existing serialized lane, retains durable parts after cancellation/admission failure, clears verification buffers, and rechecks durable parent/contact/consumption before final blob commit. Completed/unsafe cleanup checks active owner. No schema/wire/dependency changes; exact new CI pending. Conflicting corrupt manifest recovery remains limited; no claim of recall after commit.


## 88. Восстановление полученных файлов с повреждённым GCM-тегом (2026-12-03)

- Received-cache same-length authentication failure is distinct from missing key/shape/storage failures; read can request fresh authenticated media, keep original bytes until a replacement commits, and require exact failed generation under existing durable admission gates. No local/unknown-origin overwrite. Repair revokes cached URL without cancelling repairing flight. GCM failure alone cannot distinguish foreign key from corrupt bytes; only received cache eligible. No schema/wire/dependency changes; exact CI pending.


## 89. Изоляция манифестов медиа и финальная проверка отправки (2026-12-03)

- Resume and assembly filter exact canonical [fileId, sender, index] keys and active manifest metadata; unrelated persisted rows cannot poison a complete authorized manifest. Recovery verifies decoded byte length before accepting an index. Completion cleanup is scoped to that canonical manifest; unrelated rows remain for policy-owned cleanup. Outgoing chunk streaming rechecks shutdown, chat block, blob availability and durable live parent/revocation/consumption after read and after sealing; owned mutable slices are cleared on all exits. No recall after socket submission, no new schema/wire/dependencies. Conflicting canonical rows still require safe repair; no claim of complete metadata encryption. Exact CI pending.


## 90. Восстановление канонических частей и точная длина возобновляемой передачи (2026-12-03)

- Build-514 exact CI success. Canonical received fragments can repair damaged metadata or digest if the newly signed bytes match the recorded digest or readable original. Intact conflicting data is retained; no plaintext downgrade of a protected marker. CAS compares route, manifest, digest, timestamp, protection and Blob shape before writing under existing parent/tombstone authority. Verified duplicate parts avoid encryption and disk writes. Resume chooses metadata only from current signed live parents, checks exact signed chunk length including the tail, and keeps live progress if a disk manifest differs. No schema/wire/dependency changes; unreadable conflicting digests remain unresolved. Exact new CI pending.


## 91. Отмена шифрования медиа и изоляция повреждённых записей кэша (2026-12-03)

- Build-515 exact CI success. Completed-blob sealing accepts bounded cancellation checks around read/encrypt/verify operations, clears mutable plaintext buffers and denies cancelled output. Upload, received transfer and legacy migration propagate their own admission/epoch; local commit checks cancellation in the same transaction. Cache sweep counts actual Blob bytes despite damaged metadata, excludes malformed victims and continues healthy received-cache eviction. Strict size validation remains on ordinary reads/export; non-Blob damage remains preserved, not counted as a known binary size. No schema/wire/dependency change; exact new CI pending.


## 92. Отмена чтения и проверка поколения вложения перед просмотром (2026-12-03)

- Completed blob decryption observes cancellation before and after each bounded crypto read. Readable snapshot carries original stored generation and revealed Blob; media safety scan then repeats snapshot check, one-time consumption compares it inside the existing tombstone transaction. Streaming transfer also rejects normal legacy replacement/claim change. Legacy metadata cannot prove same-content identity; protected generation remains authoritative for normal writers. No schema/wire/dependency change; exact CI pending.


## 93. Защита от понижения шифрования между проверкой и отправкой (2026-12-03)

- Build-516 exact CI success. Build-517 failed 4/848 tests in media-store-preview because its old Dexie mock lacked getBlobWithSnapshot/isCurrentBlobSnapshot; updated the fixture and retained all four assertions, added explicit stored-snapshot guard regression. Dispatch commit rejects a plaintext replacement after an authenticated protected snapshot rather than bypassing crypto. Legacy plaintext without prior protected snapshot and legitimate ACK updates remain supported. No schema/wire/dependencies. Exact new CI pending; memory/media remains preliminary until green.


## 94. Согласованное ускорение разработки и параллельный CI (2026-12-03)

- See current architecture summary and AGENTS2 fast contract. No product source/schema/wire/dependency changes. All required checks preserved; exact immutable APK bundle and source SHA verified before each smoke and publication. New CI pending. Prior Build-518 remains verified baseline.


## 95. Аутентификация описания вложения в локальной истории (2026-12-03)

- Format 3 extends authenticated message-body payload to seven fields with SHA-256 of bounded fileId/id/name/size/mimeType/type (not URL) and initial consumption state. Formats 1/2 remain readable and existing bounded Keystore sweep upgrades validated legacy metadata after authentication. Snapshot-to-current checks reject substitutions and consumption rollback, allow irreversible removal and preserve ACK; both migration CAS paths and authenticated dispatch/UI reads use the guard. Portable backup strips local envelope and restores through existing preparation, including consumed tombstones. No wire/schema-index/dependency change; older APK cannot read new local format. Metadata still visible for query/transaction use; direct metadata-only authority paths not fully authenticated, legacy binding cannot retrospectively prove origin, no claim of full rollback resistance. CI pending.


## 96. Подключение аутентификации родителей к Tor-передаче (2026-12-03)

- Outgoing requests authenticate live parent before reading attachment, then compare its snapshot and privacy markers before every chunk. Incoming request owns bounded proof cache (16 snapshots), authenticates outside Dexie, rechecks live rows and requires authenticated parent at chunk write. Completed receive independently authenticates candidate before expensive blob preparation and compares exact proof at commit. One-time and queued text use directional snapshot checks. No new schema, wire, key or dependencies; legacy compatible, corrupt candidates rejected. Exact CI pending.


## 97. Событийное восстановление очереди Tor (2026-12-03)

- Verified not-ready→ready status wakes inbound replay and outbound drain immediately; queue-only text/scheduled/profile/reaction/control dispatch wakes the same durable outbox after commit, never awaits sockets. Foreground requests fresh native status via tracked lane before recovery; periodic polling remains fallback. PollLanes explicit wake coalesces to one pending callback per lane, generation-scoped, discarded on stop; periodic runs do not accumulate. Ready→not-ready invalidates old reachability observations, clears cached peers. No extra queue/identity/protocol/storage/dependency changes. Still requires active WebView for user outbound processing. Three regression tests. CI pending.


## 98. Потоковая обработка резервных копий (2026-12-03)

- Export reads the original immutable snapshot through createCompletedBlobReader, not a full decrypted Blob, including authenticated empty records. Android restore feeds bounded canonical Base64 ranges directly to the existing AES-GCM chunk container, validating exact length, round-trip and wiping each owned buffer. Browser restore composes immutable chunks and wipes mutable buffers immediately; rejects noncanonical and internally padded Base64. Export preflight count/size and materialization now share the same read transaction. Existing portable V3, encrypted binary format, atomic merge, privacy markers, size cap and keys unchanged. Archive JSON/Base64 still held in memory; no claim of unlimited streaming. Three targeted regressions; CI pending.


## 99. Надёжная синхронизация профилей и реакций (2026-12-03)

- Profile publication uses queue-only durable handoff so unreachable peers cannot hold contact-list broadcast batches on remote socket I/O. Reaction local toggle, sealed handoff, outbound retry and inbound commit use authenticated parent snapshots; final socket admission checks exact current intent/parent/deletion. Prior inbound reaction and remote-profile revision verified before monotonic update, concurrent changes abort and retain raw frame. Legacy compatibility retained; damaged protected records fail closed, not automatically repaired. No changes to identity, transport, DB schema, backup format or dependencies. Two focused regressions; exact CI pending.


## 100. Жизненный цикл Android Tor bridge и восстановление сборки (2026-12-03)

- Build-524 failed TypeScript because generic overloaded Dexie get ReturnType inferred {}; use explicit LifecycleRecord | undefined, preserving reaction authentication. Legacy pending reaction event-ID repair authenticates intent and parent before comparing snapshots in write transaction. Native plugin owns listener registration and compare-and-clear prevents an old Activity destroy detaching a replacement; destroyed callbacks and stale status ignored. Startup uses monotonic elapsed deadline and exits if an observed service stops; RTT uses elapsed time and old-service probe result cannot claim success. No new queue, permissions, schema or wire format. Full closed-WebView outbound not implemented. New CI pending; no local execution.


## 101. Восстановление отложенной отправки после прерывания (2026-12-03)

- When a crash leaves a scheduled row after the atomic Dexie message+outbox commit, reconcile the authenticated original schedule and live authenticated history outside crypto transactions, then compare current snapshot and exact queue route or delivered/read state. Canonical deletion marker retires stale schedule, even if recipient blocked. Pending history alone cannot prove handoff; collisions remain retryable rather than lost. UI cancellation of already handed-off/deleted schedule returns false and removes only the stale schedule. Existing schedule CAS and serialized sender retained; separate databases cannot provide a cross-process atomic cancellation after handoff. Existing local support sender unchanged. Two focused tests. CI pending.


## 102. Закрытие повторного сохранения одноразовых вложений и файловая защита (2026-12-03)

- Local message write checks the file's canonical consumed marker and previous consumption state in the same transaction as persistence, removing the descriptor while preserving text/status and format-3 authenticated monotonic transition. Fresh signed one-time messages referencing a consumed file are persisted as consumed shells, not re-openable media; ordinary shared references retain metadata for duplicate identity, existing marker still denies media. Existing consumption/delete/backup/transport policies unchanged. Filename policy blocks Windows alternate-stream colon names and additional active shortcut/script types and disguised suffixes. Three focused tests. No schema/wire/key/dependency changes. CI pending; no claim of antivirus or full rollback protection.


## 103. Изоляция повреждённых расписаний и точная приватность уведомлений (2026-12-03)

- Reserved scheduled ciphertext shape is checked before migration or dispatch, and at the native encryption/open boundary. Empty/truncated/extra malformed envelope components remain on disk, never become legacy plaintext or occupy the due selector. V1/V2 storage, native authentication, context, retry and expiry semantics remain unchanged. Shape is not a substitute for Keystore authentication.
- Notification recheck compares the opened authoritative stored body with the originating event in both directions, including caption, immutable privacy binding and the full portable attachment descriptor. Valid ACK/read progress is still allowed; current deletion/consumption/revocation and permission checks remain authoritative. No claim of recalling previously displayed notifications.
- Three focused regression tests; exact CI pending. No schema, protocol, key, dependency or permanent process change.
