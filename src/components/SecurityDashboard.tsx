import {
  Shield,
  Key,
  Fingerprint,
  Lock,
  Wifi,
  RefreshCw,
  Activity,
  Zap,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { onionCurrentStatus, onionOnStatus, onionInit, onionQueueDiagnostics, requestTorQueueRecovery } from "@/lib/onion-engine";
import { isTorServiceReady, sameQueueDiagnosticSession, type TransportQueueDiagnostics } from "@/lib/tor-status-policy";
import { isTorNativeAvailable } from "@/lib/tor-native";
import { motion } from "framer-motion";
import { useIdentity } from "@/contexts/IdentityContext";
import { useLanguage } from "@/contexts/LanguageContext";
import { useBiometricAuth } from "@/hooks/useBiometricAuth";
import { readCoverTrafficDiagnostics } from "@/lib/stealth";

const SecurityDashboard = () => {
  const { identity, fingerprint, stealthMode } = useIdentity();
  const { t, language } = useLanguage();
  const { isEnabled: biometricEnabled } = useBiometricAuth();
  // Key Information accordion — collapsed by default to save vertical space.
  const [keysOpen, setKeysOpen] = useState(false);
  const [coverSnapshot,setCoverSnapshot]=useState(()=>readCoverTrafficDiagnostics());
  const coverCopy=language==="ru"?{title:"Маскировка трафика",refresh:"Обновить состояние",used:"Попытки за последний час",sent:"Принятые сокетом пакеты за сеанс",note:"Дополнительные пакеты только при свободной сети. Не гарантия анонимности.",states:{off:"Выключена",unknown:"Неизвестно", "system-saver":"Приостановлена системной экономией", "app-saver":"Приостановлена экономией трафика",unsupported:"Недоступна", "tor-unready":"Ожидает Tor",hidden:"Приостановлена в фоне",stopped:"Таймер остановлен",limited:"Ожидает лимита",eligible:"Разрешена, ожидает свободной сети"}}:language==="kk"?{title:"Трафикті бүркемелеу",refresh:"Күйді жаңарту",used:"Соңғы сағаттағы әрекеттер",sent:"Сеанста сокет қабылдаған пакеттер",note:"Қосымша пакеттер тек желі бос кезде. Анонимдікке кепілдік бермейді.",states:{off:"Өшірулі",unknown:"Белгісіз","system-saver":"Жүйелік үнемдеу тоқтатты","app-saver":"Трафик үнемдеу тоқтатты",unsupported:"Қолжетімсіз","tor-unready":"Tor күтілуде",hidden:"Фонда тоқтатылған",stopped:"Таймер тоқтатылған",limited:"Лимит күтілуде",eligible:"Рұқсат етілген, бос желіні күтуде"}}:{title:"Traffic masking",refresh:"Refresh status",used:"Attempts in the last hour",sent:"Socket-accepted packets this session",note:"Extra packets only when the transport is idle. Not an anonymity guarantee.",states:{off:"Off",unknown:"Unknown","system-saver":"Paused by system data saver","app-saver":"Paused by data saver",unsupported:"Unavailable","tor-unready":"Waiting for Tor",hidden:"Paused in background",stopped:"Timer stopped",limited:"Waiting for budget",eligible:"Eligible, waiting for idle transport"}};
  useEffect(()=>{
    const refresh=()=>setCoverSnapshot(readCoverTrafficDiagnostics());
    const stop=onionOnStatus(refresh);
    document.addEventListener("visibilitychange",refresh);
    window.addEventListener("trivo:data-saver",refresh);
    return ()=>{stop();document.removeEventListener("visibilitychange",refresh);window.removeEventListener("trivo:data-saver",refresh);};
  },[]);
  const [torState, setTorState] = useState(() => onionCurrentStatus());
  const [reconnecting, setReconnecting] = useState(false);
  const [torRetryError, setTorRetryError] = useState<string | null>(null);
  const [queueSnapshot,setQueueSnapshot] = useState<TransportQueueDiagnostics | null>(null);
  const [readingQueues,setReadingQueues] = useState(false);
  const [recoveryRequested,setRecoveryRequested] = useState(false);
  const queueRead = useRef(0);
  const queueBusy = useRef(false);
  const queueScope = useRef(onionCurrentStatus());
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = onionOnStatus(status => {
      if (!sameQueueDiagnosticSession(queueScope.current,status)) {
        queueRead.current++;
        setQueueSnapshot(null);
        setRecoveryRequested(false);
      }
      queueScope.current = status;
      setTorState(status);
    });
    return () => {mounted.current=false;queueRead.current++;unsubscribe();};
  }, []);
  const torConnected = isTorServiceReady(torState);
  const torCopy = language === "kk"
    ? {ready:"Tor қосылды, жергілікті қабылдағыш белсенді", unverified:"Tor күйі расталмаған", waiting:"Tor желісі іске қосылды, хабар қабылдау күтілуде", connecting:"Tor қосылуда", off:"Tor өшірулі", retry:"Tor желісіне қайта қосылу", busy:"Қосылуда…"}
    : language === "en"
      ? {ready:"Tor connected, local receiver active", unverified:"Tor status unverified", waiting:"Tor network started, waiting for receiver", connecting:"Connecting to Tor", off:"Tor disconnected", retry:"Reconnect Tor", busy:"Connecting…"}
      : {ready:"Tor подключён, локальный приёмник активен", unverified:"Состояние Tor не подтверждено", waiting:"Сеть Tor запущена, ожидается приём сообщений", connecting:"Tor подключается", off:"Tor отключён", retry:"Подключить Tor повторно", busy:"Подключение…"};
  const torStatusText = torConnected ? torCopy.ready : torState.lastError
    ? torCopy.unverified : torState.running && torState.bootstrapped
      ? torCopy.waiting : torState.running
        ? `${torCopy.connecting}: ${torState.bootstrapPercent}%` : torCopy.off;

  const queueCopy = language === "kk"
    ? {refresh:"Кезектерді тексеру", inbound:"Сақталған кіріс кадрлары", acks:"Жіберілмеген растаулар", unknown:"Белгісіз", note:"Соңғы тексеру. Бұл хабарламалар саны немесе жеткізу дәлелі емес."}
    : language === "en"
      ? {refresh:"Check local queues", inbound:"Stored inbound frames", acks:"Pending acknowledgements", unknown:"Unknown", note:"Last check. These are not message counts or proof of delivery."}
      : {refresh:"Проверить локальные очереди", inbound:"Сохранённые входящие кадры", acks:"Ожидающие подтверждения", unknown:"Неизвестно", note:"Последняя проверка. Это не число сообщений и не подтверждение доставки."};
  const extraQueueCopy = language === "kk"
    ? {outgoing:"Жіберілетін кадрлар", raw:"Өңделмеген жергілікті кадрлар", scheduled:"Жоспарланған хабарламалар", recover:"Кезектерді қалпына келтіру және Tor күйін жаңарту", requested:"Қалпына келтіру сұралды. Жергілікті кезектер желісіз қалпына келтіріледі; жеткізу расталған жоқ."}
    : language === "en"
      ? {outgoing:"Stored outgoing frames", raw:"Unprocessed local frames", scheduled:"Scheduled messages", recover:"Recover queues and refresh Tor", requested:"Recovery requested. Local queues can recover offline; delivery is not confirmed."}
      : {outgoing:"Сохранённые исходящие кадры", raw:"Необработанные локальные кадры", scheduled:"Отложенные сообщения", recover:"Восстановить очереди и обновить Tor", requested:"Обработка запрошена. Локальные очереди доступны без сети; доставка не подтверждена."};
  const refreshQueues = async () => {
    if (queueBusy.current || !isTorNativeAvailable()) return;
    queueBusy.current = true;
    const revision = ++queueRead.current;
    setReadingQueues(true);
    setQueueSnapshot(null);
    try {
      const result = await onionQueueDiagnostics();
      if (mounted.current && revision === queueRead.current) setQueueSnapshot(result);
    } finally {
      queueBusy.current = false;
      if (mounted.current) setReadingQueues(false);
    }
  };
  const resumeQueues = () => {
    setRecoveryRequested(requestTorQueueRecovery());
    setQueueSnapshot(null);
    queueRead.current++;
  };

  const statusItems = [
    {
      icon: Lock,
      label: t("encryptionStatus"),
      value: t("e2eeActive"),
      color: "text-primary",
      active: true,
    },
    {
      icon: Fingerprint,
      label: t("biometricLock"),
      value: biometricEnabled ? t("active") : t("inactive"),
      color: "text-pink-400",
      active: biometricEnabled,
    },
    {
      icon: stealthMode ? EyeOff : Eye,
      label: t("stealthMode"),
      value: stealthMode ? t("active") : t("inactive"),
      color: stealthMode ? "text-primary" : "text-muted-foreground",
      active: stealthMode,
    },
  ];

  return (
    <div className="flex flex-col h-full">
      <div className="header-safe-zone px-4 pb-3 shrink-0">
        <h1 className="text-xl font-bold gradient-text">{t("security")}</h1>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-hide">
        {/* Shield Icon — separated from the list below with a fixed bottom gap */}
        <div
          className="flex justify-center mb-8"
          style={{ paddingTop: "0.75rem", paddingBottom: "0.5rem" }}
        >
          <motion.div
            animate={{ scale: [1, 1.05, 1] }}
            transition={{ duration: 2, repeat: Infinity, ease: "easeInOut" }}
            className="w-20 h-20 rounded-full bg-primary/10 flex items-center justify-center neon-glow"
          >
            <Shield size={34} className="text-primary" />
          </motion.div>
        </div>

        {/* 1. Encryption  2. Biometric Lock  3. Stealth Mode */}
        <div className="px-4 space-y-1.5">
          {statusItems.map(({ icon: Icon, label, value, color, active }) => (
            <motion.div
              key={label}
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl glass-panel-sm neon-border"
            >
              <Icon
                size={20}
                className={color}
                style={active ? { filter: "drop-shadow(0 0 4px currentColor)" } : {}}
              />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-foreground">{label}</p>
                <p className={`text-xs ${active ? "text-primary" : "text-muted-foreground"}`}>
                  {value}
                </p>
              </div>
              {/* Read-only status badge */}
              <span
                className={`text-[10px] px-2 py-0.5 rounded-full ${active ? "bg-primary/20 text-primary" : "bg-muted text-muted-foreground"}`}
              >
                {active ? t("active") : t("inactive")}
              </span>
            </motion.div>
          ))}
        </div>

        <div className="px-4 mt-1.5 space-y-1.5 pb-6">
          {/* 4. P2P Network */}
          <div className="glass-panel-sm neon-border rounded-xl p-3">
            <div className="flex items-start gap-3">
              <Wifi size={18} className="text-primary mt-0.5 shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{t("p2pNetwork")}</p>
                <p className={`text-xs mt-1 ${torConnected ? "text-primary" : "text-muted-foreground"}`} role="status" aria-live="polite">{torStatusText}</p>
                {(torRetryError || torState.lastError) && (
                  <p className="text-xs text-destructive mt-1 break-words">{torRetryError || torState.lastError}</p>
                )}
                {isTorNativeAvailable() && (
                  <div className="mt-2 space-y-1">
                    <button type="button" disabled={readingQueues}
                      className="inline-flex items-center gap-1 text-xs text-primary disabled:opacity-50"
                      onClick={() => { void refreshQueues(); }}>
                      <RefreshCw size={12} className={readingQueues ? "animate-spin" : ""} />
                      {queueCopy.refresh}
                    </button>
                    <button type="button" disabled={readingQueues}
                      className="block text-xs text-primary disabled:opacity-50"
                      onClick={resumeQueues}>{extraQueueCopy.recover}</button>
                    {recoveryRequested && <p role="status" className="text-xs text-muted-foreground">{extraQueueCopy.requested}</p>}
                    {queueSnapshot && (
                      <div className="text-xs text-muted-foreground space-y-1" role="status">
                        <p>{queueCopy.inbound}: {queueSnapshot.inbound ?? queueCopy.unknown}</p>
                        <p>{queueCopy.acks}: {queueSnapshot.committedAcks ?? queueCopy.unknown}</p>
                        <p>{extraQueueCopy.outgoing}: {queueSnapshot.outgoing ?? queueCopy.unknown}</p>
                        <p>{extraQueueCopy.raw}: {queueSnapshot.rawIncoming ?? queueCopy.unknown}</p>
                        <p>{extraQueueCopy.scheduled}: {queueSnapshot.scheduled ?? queueCopy.unknown}</p>
                        <p>{queueCopy.note}</p>
                      </div>
                    )}
                  </div>
                )}
                {!torConnected && (
                  <button
                    type="button"
                    disabled={reconnecting}
                    className="mt-2 inline-flex items-center gap-1 text-xs text-primary disabled:opacity-50"
                    onClick={() => {
                      setTorRetryError(null);
                      setReconnecting(true);
                      void onionInit().catch((error) =>
                        setTorRetryError(error instanceof Error ? error.message : String(error)),
                      ).finally(() => setReconnecting(false));
                    }}
                  >
                    <RefreshCw size={12} className={reconnecting ? "animate-spin" : ""} />
                    {reconnecting ? torCopy.busy : torCopy.retry}
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="glass-panel-sm neon-border rounded-xl p-3 space-y-1 text-xs text-muted-foreground">
            <p className="text-sm font-medium text-foreground">{coverCopy.title}</p>
            <p role="status">{coverCopy.states[coverSnapshot.state]}</p>
            {coverSnapshot.budget && <p>{coverCopy.used}: {coverSnapshot.budget.used}/{coverSnapshot.budget.limit}</p>}
            <p>{coverCopy.sent}: {coverSnapshot.packetsSent}</p>
            <p>{coverCopy.note}</p>
            <button type="button" className="text-primary" onClick={()=>setCoverSnapshot(readCoverTrafficDiagnostics())}>{coverCopy.refresh}</button>
          </div>

          {/* 5. Key Info — collapsible accordion (collapsed by default), always last */}
          <button
            type="button"
            onClick={() => setKeysOpen((open) => !open)}
            aria-expanded={keysOpen}
            aria-controls="security-key-info"
            className="w-full flex items-center gap-2 px-1 py-1.5 mt-2"
          >
            <span className="flex-1 min-w-0 text-left text-xs text-muted-foreground font-medium truncate">
              {t("localKeyInfo")}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {keysOpen ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
            </span>
          </button>

          {keysOpen && (
            <div
              id="security-key-info"
              className="glass-panel neon-border rounded-xl p-3 space-y-2.5"
            >
              <div className="flex items-center gap-3">
                <Fingerprint
                  size={18}
                  className="text-pink-400"
                  style={{ filter: "drop-shadow(0 0 4px #f472b6)" }}
                />
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground">{t("keyFingerprint")}</p>
                  <p className="text-sm font-mono text-foreground truncate">
                    {fingerprint || "..."}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <Key
                  size={18}
                  className="text-yellow-400"
                  style={{ filter: "drop-shadow(0 0 4px #facc15)" }}
                />
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground">{t("signingKey")}</p>
                  <p className="text-sm font-mono text-foreground truncate">
                    {identity?.signing.publicKey.substring(0, 24)}...
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <Zap
                  size={18}
                  className="text-blue-400"
                  style={{ filter: "drop-shadow(0 0 4px #60a5fa)" }}
                />
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground">{t("exchangeKey")}</p>
                  <p className="text-sm font-mono text-foreground truncate">
                    {identity?.exchange.publicKey.substring(0, 24)}...
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <Activity
                  size={18}
                  className="text-purple-400"
                  style={{ filter: "drop-shadow(0 0 4px #a78bfa)" }}
                />
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground">{t("pqxdhStatus")}</p>
                  <p className="text-sm text-muted-foreground font-medium">Постквантовая защита не подтверждена</p>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default SecurityDashboard;
