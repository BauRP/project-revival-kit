import {
  ArrowLeft,
  Bell,
  BellOff,
  Check,
  ExternalLink,
  EyeOff,
  FileText,
  Fingerprint,
  Globe,
  Languages,
  Mail,
  Moon,
  Shield,
  Sun,
  Trash2,
  Wifi,
  Download,
  Upload,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLanguage } from "@/contexts/LanguageContext";
import { useTheme } from "@/contexts/ThemeContext";
import { useIdentity } from "@/contexts/IdentityContext";
import { useBiometricAuth } from "@/hooks/useBiometricAuth";
import { useBackNavigation } from "@/hooks/useBackNavigation";
import { languageNames } from "@/i18n/translations";
import TransparencyPage from "./TransparencyPage";
import TranslationSettingsPanel from "./TranslationSettingsPanel";
import { Switch } from "./ui/switch";
import { nukeAllData } from "@/lib/storage";
import { isDataSaverEnabled, setDataSaverEnabled } from "@/lib/data-saver";
import { LocalNotifications } from "@capacitor/local-notifications";
import { clearPrivateNotifications, saveNotificationPreference } from "@/lib/notifications";
import { isNative } from "@/lib/platform";
import { startNetworkNoise, stopNetworkNoise } from "@/lib/stealth";
import { exportBackup, importBackup, listAvailableBackups, hasPendingBackupTransfer } from "@/lib/backup";
import type { LocalBackupEntry } from "@/lib/backup-files";
import { isStorageAvailable } from "@/lib/safe-storage";
import { readNotificationPreference, notificationPreferenceUnavailable } from "@/lib/notification-policy";
import { disableAutomaticBackups, enableAutomaticBackups, readAutomaticBackupStatus,
  subscribeAutomaticBackupStatus, type AutomaticBackupStatus } from "@/lib/auto-backup";

interface SettingsPageProps {
  onBack: () => void;
}

const readStoredBoolean = (key: string, fallback: boolean) => {
  try {
    if (!isStorageAvailable("localStorage")) return notificationPreferenceUnavailable(key, fallback);
    const value = localStorage.getItem(key);
    return readNotificationPreference(key, value, fallback);
  } catch {
    return notificationPreferenceUnavailable(key, fallback);
  }
};

const writeStoredBoolean = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Storage may be unavailable in private WebViews; UI state still updates.
  }
};

type SettingsRowProps = {
  icon: ReactNode;
  title: string;
  description?: string;
  checked: boolean;
  onToggle: (checked: boolean) => void | Promise<void>;
};

const SettingsSwitchRow = ({ icon, title, description, checked, onToggle }: SettingsRowProps) => {
  const nextChecked = !checked;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => void onToggle(nextChecked)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void onToggle(nextChecked);
        }
      }}
      className="flex w-full cursor-pointer items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-gray-50 active:bg-gray-100 dark:hover:bg-neutral-800/70 dark:active:bg-neutral-800 pointer-events-auto touch-manipulation"
    >
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-primary dark:bg-neutral-800">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium leading-5 text-gray-900 dark:text-neutral-100">{title}</p>
        {description && (
          <p className="mt-0.5 text-[11px] leading-4 text-gray-500 dark:text-neutral-400">
            {description}
          </p>
        )}
      </div>
      <div onClick={(event) => event.stopPropagation()} className="shrink-0 pointer-events-auto">
        <Switch
          checked={checked}
          onCheckedChange={(value) => void onToggle(value)}
          aria-label={title}
        />
      </div>
    </div>
  );
};

const SettingsLinkRow = ({
  icon,
  title,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    onClick={onClick}
    className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-gray-50 active:bg-gray-100 dark:hover:bg-neutral-800/70 dark:active:bg-neutral-800 pointer-events-auto touch-manipulation"
  >
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-primary dark:bg-neutral-800">
      {icon}
    </div>
    <span className="min-w-0 flex-1 text-sm font-medium text-gray-900 dark:text-neutral-100">
      {title}
    </span>
    <ArrowLeft size={14} className="shrink-0 rotate-180 text-gray-400 dark:text-neutral-500" />
  </button>
);

const settingsGroupClass =
  "overflow-hidden rounded-2xl border border-gray-300 bg-white shadow-sm divide-y divide-gray-100 dark:border-neutral-800 dark:bg-neutral-900 dark:shadow-none dark:divide-neutral-800/60 pointer-events-auto";

const SettingsPage = ({ onBack }: SettingsPageProps) => {
  const { theme, setTheme } = useTheme();
  const { t, language, setLanguage } = useLanguage();
  const { stealthMode, toggleStealth, deleteAccount } = useIdentity();
  const { isEnabled: biometricEnabled, toggle: toggleBiometric } = useBiometricAuth();

  const [notifications, setNotifications] = useState(() =>
    readStoredBoolean("trivo-notifications", true),
  );
  const [hideContent, setHideContent] = useState(() =>
    readStoredBoolean("trivo-hide-content", true),
  );
  const [notificationFeedback, setNotificationFeedback] = useState("");
  const [dataSaver, setDataSaver] = useState(() => isDataSaverEnabled());
  const [coverTraffic, setCoverTraffic] = useState(() => readStoredBoolean("trivo-cover-traffic", false));
  const [showTransparency, setShowTransparency] = useState(false);
  const [showTranslationSettings, setShowTranslationSettings] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showLanguageSheet, setShowLanguageSheet] = useState(false);
  const [backupPassword, setBackupPassword] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);
  const [allowIdentityTransfer, setAllowIdentityTransfer] = useState(false);
  const [autoBackupStatus, setAutoBackupStatus] = useState<AutomaticBackupStatus | null>(null);
  const [autoBackupRequested, setAutoBackupRequested] = useState(false);
  const [autoBackupReadError, setAutoBackupReadError] = useState(false);
  const autoBackupCopy = language === "kk" ? {
    loading:"Автокөшірме күйі оқылуда…", unavailable:"Автокөшірме күйін оқу мүмкін болмады.", enabled:"Автокөшірме қосулы",
    disabled:"Автокөшірме өшірулі", pending:"Қосу үшін алғашқы көшірмені жасаңыз.", last:"Соңғы расталған көшірме", unknown:"Әлі тіркелмеген",
    enableFailed:"Көшірме сақталды, бірақ автокөшірме баптауы сақталмады.", disableFailed:"Автокөшірмені өшіру мүмкін болмады.",
  } : language === "en" ? {
    loading:"Reading automatic backup status…", unavailable:"Unable to read automatic backup status.", enabled:"Automatic backups enabled",
    disabled:"Automatic backups disabled", pending:"Create the first backup to enable.", last:"Last confirmed backup", unknown:"Not recorded yet",
    enableFailed:"Backup saved, but automatic backup settings could not be saved.", disableFailed:"Unable to disable automatic backups.",
  } : {
    loading:"Чтение статуса автокопий…", unavailable:"Не удалось прочитать статус автокопий.", enabled:"Автокопии включены",
    disabled:"Автокопии выключены", pending:"Для включения создайте первую копию.", last:"Последняя подтверждённая копия", unknown:"Пока не зарегистрирована",
    enableFailed:"Копия сохранена, но настройку автокопий сохранить не удалось.", disableFailed:"Не удалось отключить автокопии.",
  };
  const [backupFeedback, setBackupFeedback] = useState("");
  const [backupEntries, setBackupEntries] = useState<LocalBackupEntry[]>([]);
  const [selectedBackup, setSelectedBackup] = useState("");
  const [backupListLoading, setBackupListLoading] = useState(false);
  const [backupListError, setBackupListError] = useState(false);
  const [backupListRevision, refreshBackupList] = useState(0);
  const backupOperation = useRef(false);
  useEffect(() => {
    if (!isNative()) return;
    let live = true;
    setBackupListLoading(true); setBackupListError(false);
    void listAvailableBackups().then(entries => {
      if (!live) return;
      setBackupEntries(entries);
      // Keep an explicit selection even if automatic rotation removed it.
      // Never silently restore a different archive.
    }).catch(() => { if (live) { setBackupEntries([]); setBackupListError(true); } })
      .finally(() => { if (live) setBackupListLoading(false); });
    return () => { live = false; };
  }, [backupListRevision]);

  // Android hardware Back / web Back / Esc must pop THIS screen back to
  // Profile instead of exiting the app. Layered LIFO: any open sub-sheet or
  // modal closes first.
  useBackNavigation(
    showDeleteModal,
    useCallback(() => {
      setShowDeleteModal(false);
      return true;
    }, []),
  );
  useBackNavigation(
    showLanguageSheet,
    useCallback(() => {
      setShowLanguageSheet(false);
      return true;
    }, []),
  );
  useBackNavigation(
    true,
    useCallback(() => {
      if (showTransparency) {
        setShowTransparency(false);
        return true;
      }
      if (showTranslationSettings) {
        setShowTranslationSettings(false);
        return true;
      }
      onBack();
      return true;
    }, [onBack, showTransparency, showTranslationSettings]),
  );

  const handleToggleNotifications = useCallback(async (checked: boolean) => {
    setNotificationFeedback("");
    try {
      saveNotificationPreference("trivo-notifications", checked);
      setNotifications(checked);
    } catch {
      setNotifications(readStoredBoolean("trivo-notifications", true));
      setNotificationFeedback(language === "kk" ? "Баптау сақталмады." :
        language === "en" ? "Setting could not be saved." : "Не удалось сохранить настройку.");
      return;
    }
    if (!checked) {
      try { await clearPrivateNotifications(); }
      catch {
        setNotificationFeedback(language === "kk" ? "Бұрынғы хабарландыруларды толық жою мүмкін болмады." :
          language === "en" ? "Some previous notifications could not be cleared." : "Не удалось очистить все прежние уведомления.");
      }
    }
    if (checked) {
      try {
        if (isNative()) {
          await LocalNotifications.requestPermissions();
        } else if ("Notification" in window) {
          await Notification.requestPermission();
        }
      } catch {
        // Permission prompts may be blocked by the WebView; keep preference state stable.
      }
    }
  }, [language]);

  const handleToggleHideContent = useCallback(async (checked: boolean) => {
    setNotificationFeedback("");
    try {
      saveNotificationPreference("trivo-hide-content", checked);
      setHideContent(checked);
    } catch {
      setHideContent(readStoredBoolean("trivo-hide-content", true));
      setNotificationFeedback(language === "kk" ? "Баптау сақталмады." :
        language === "en" ? "Setting could not be saved." : "Не удалось сохранить настройку.");
      return;
    }
    if (checked) {
      try { await clearPrivateNotifications(); }
      catch {
        setNotificationFeedback(language === "kk" ? "Бұрынғы хабарландыруларды толық жою мүмкін болмады." :
          language === "en" ? "Some previous notifications could not be cleared." : "Не удалось очистить все прежние уведомления.");
      }
    }
  }, [language]);

  const handleToggleCoverTraffic = useCallback((enabled: boolean) => {
    setCoverTraffic(enabled);
    writeStoredBoolean("trivo-cover-traffic", enabled);
    if (enabled && isNative()) startNetworkNoise();
    else stopNetworkNoise();
  }, []);

  const handleToggleDataSaver = useCallback((checked: boolean) => {
    setDataSaver(checked);
    setDataSaverEnabled(checked);
  }, []);

  const handleToggleTheme = useCallback(
    (checked: boolean) => {
      setTheme(checked ? "dark" : "light");
    },
    [setTheme],
  );

  const handleToggleBiometric = useCallback(() => {
    void toggleBiometric();
  }, [toggleBiometric]);

  const handleToggleStealth = useCallback(() => {
    toggleStealth();
  }, [toggleStealth]);

  // Show only the committed opt-in, not an optimistic checkbox or a
  // guessed value after a failed settings read. Refresh on durable changes.
  useEffect(() => {
    let live = true, revision = 0;
    const read = () => {
      const current = ++revision;
      void readAutomaticBackupStatus().then(status => {
        if (!live || current !== revision) return;
        setAutoBackupStatus(status); setAutoBackupReadError(false);
      }).catch(() => {
        if (!live || current !== revision) return;
        setAutoBackupStatus(null); setAutoBackupReadError(true);
      });
    };
    const changed = () => { read(); refreshBackupList(v => v + 1); };
    const unsubscribe = subscribeAutomaticBackupStatus(changed);
    document.addEventListener("visibilitychange", read);
    read();
    return () => { live = false; unsubscribe(); document.removeEventListener("visibilitychange", read); };
  }, [backupListRevision]);

  const changeAutomaticBackup = async (enabled: boolean) => {
    if (backupOperation.current || !autoBackupStatus) return;
    if (enabled) { setAutoBackupRequested(true); return; }
    setAutoBackupRequested(false);
    if (!autoBackupStatus.enabled) return;
    backupOperation.current = true; setBackupBusy(true); setBackupFeedback("");
    try {
      await disableAutomaticBackups();
    } catch {
      setBackupFeedback(autoBackupCopy.disableFailed);
    } finally {
      refreshBackupList(v => v + 1);
      backupOperation.current = false; setBackupBusy(false);
    }
  };

  const handleBackup = async (restore: boolean, source: "documents" | "picker" = "documents") => {
    if (backupOperation.current) return;
    const selection = restore && isNative() && source === "documents"
      ? backupEntries.find(entry => entry.filename === selectedBackup) : undefined;
    if (restore && isNative() && source === "documents" && (!selection || backupListLoading)) {
      setBackupFeedback("Выберите доступную резервную копию из списка");
      return;
    }
    if (backupPassword.trim().length < 12) {
      setBackupFeedback("Введите пароль резервной копии длиной от 12 символов");
      return;
    }
    backupOperation.current = true;
    setBackupBusy(true);
    setBackupFeedback("");
    try {
      if (restore) {
        const result = await importBackup(backupPassword,
          isNative() && source === "documents" ? selectedBackup : undefined, {
          allowEmptyDeviceIdentityTransfer: allowIdentityTransfer,
          source,
          selection,
        });
        if (result.identityChanged) {
          window.location.reload(); // reload all cached signing/Tor identity state
          return;
        }
        setBackupFeedback("Переписка восстановлена без удаления текущих сообщений");
      } else {
        const result = await exportBackup(backupPassword);
        if (isNative()) {
          setSelectedBackup(result.filename);
          refreshBackupList(v => v + 1);
        }
        if (autoBackupRequested || autoBackupStatus?.enabled) {
          try {
            await enableAutomaticBackups(backupPassword);
            setAutoBackupRequested(false);
          } catch {
            setBackupFeedback(autoBackupCopy.enableFailed + " " + result.filename);
            refreshBackupList(v => v + 1);
            return;
          }
        }
        setBackupFeedback("Зашифрованная копия создана: " + result.filename +
          (autoBackupRequested || autoBackupStatus?.enabled ? ". Ежедневные автокопии включены." : ""));
      }
    } catch (error) {
      if (hasPendingBackupTransfer()) {
        setBackupFeedback(language === "kk" ?
          "Аккаунт пен хаттар қалпына келтірілді, бірақ операция аяқталмады. Қолданбаны жаппай, сол сақтық көшірмені таңдап, құпиясөзді қайта енгізіңіз." :
          language === "en" ?
          "Account and messages were recovered, but restore is incomplete. Keep the app open, select the same backup and enter its password again." :
          "Аккаунт и переписка восстановлены, но операция не завершена. Не закрывайте приложение, выберите ту же копию и повторно введите пароль.");
      } else setBackupFeedback(error instanceof Error ? error.message : "Не удалось обработать резервную копию");
      if (selection) refreshBackupList(v => v + 1);
    } finally {
      setBackupPassword(""); // Never retain a recovery password in UI after use
      backupOperation.current = false;
      setBackupBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    try {
      // Single wipe path. Never reload or claim success after a failed delete.
      await deleteAccount();
    } catch (error) {
      console.error("[account] deletion failed", error);
      alert("Не удалось полностью удалить данные. Закройте другие окна приложения и повторите попытку.");
    }
  };

  if (showTransparency) {
    return <TransparencyPage onBack={() => setShowTransparency(false)} />;
  }

  if (showTranslationSettings) {
    return <TranslationSettingsPanel onBack={() => setShowTranslationSettings(false)} />;
  }

  return (
    <div className="flex h-full flex-col bg-gray-50 text-gray-900 dark:bg-neutral-950 dark:text-neutral-100">
      <div className="flex shrink-0 items-center gap-3 px-3 pb-2 pt-4">
        <button
          type="button"
          onClick={onBack}
          className="rounded-lg p-2 text-gray-700 transition-colors hover:bg-gray-100 active:bg-gray-200 dark:text-neutral-200 dark:hover:bg-neutral-900 dark:active:bg-neutral-800"
          aria-label="Back"
        >
          <ArrowLeft size={20} />
        </button>
        <h1 className="text-xl font-bold text-gray-900 dark:text-neutral-100">{t("settings")}</h1>
      </div>

      <div className="flex-1 space-y-6 overflow-y-auto px-4 pb-3 scrollbar-hide pointer-events-auto">
        <section className="space-y-2">
          <p className="px-1 pt-2 text-xs font-medium text-gray-500 dark:text-neutral-400">
            {t("settings")}
          </p>
          <div className={settingsGroupClass}>
            <SettingsSwitchRow
              icon={theme === "dark" ? <Moon size={18} /> : <Sun size={18} />}
              title={t("darkTheme")}
              checked={theme === "dark"}
              onToggle={handleToggleTheme}
            />
            <button
              type="button"
              onClick={() => setShowLanguageSheet(true)}
              className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-gray-50 active:bg-gray-100 dark:hover:bg-neutral-800/70 dark:active:bg-neutral-800 pointer-events-auto touch-manipulation"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-primary dark:bg-neutral-800">
                <Globe size={18} />
              </div>
              <span className="min-w-0 flex-1 text-sm font-medium text-gray-900 dark:text-neutral-100">
                {t("language")}
              </span>
              <span className="max-w-[45%] truncate text-xs font-medium text-primary">
                {languageNames[language as keyof typeof languageNames] ?? language}
              </span>
              <ArrowLeft
                size={14}
                className="shrink-0 rotate-180 text-gray-400 dark:text-neutral-500"
              />
            </button>
            <SettingsLinkRow
              icon={<Languages size={18} />}
              title={t("translationSettings")}
              onClick={() => setShowTranslationSettings(true)}
            />
          </div>
        </section>

        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-gray-500 dark:text-neutral-400">
            {t("notificationsSection")}
          </p>
          <div className={settingsGroupClass}>
            <SettingsSwitchRow
              icon={<Bell size={18} />}
              title={t("notifications")}
              checked={notifications}
              onToggle={handleToggleNotifications}
            />
            <SettingsSwitchRow
              icon={<BellOff size={18} />}
              title={t("hideMessageContent")}
              description={t("hideMessageContentDesc")}
              checked={hideContent}
              onToggle={handleToggleHideContent}
            />
            {notificationFeedback && (
              <p role="status" className="px-4 py-2 text-xs text-gray-700 dark:text-neutral-300">
                {notificationFeedback}
              </p>
            )}
          </div>
        </section>

        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-gray-500 dark:text-neutral-400">
            {t("dataAndMemory")}
          </p>
          <div className={settingsGroupClass}>
            <SettingsSwitchRow
              icon={<Wifi size={18} />}
              title={t("dataSaver")}
              description={t("dataSaverDesc")}
              checked={dataSaver}
              onToggle={handleToggleDataSaver}
            />
          </div>
        </section>

        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-gray-500 dark:text-neutral-400">
            Резервная копия
          </p>
          <div className={settingsGroupClass + " p-4 space-y-3"}>
            <p className="text-xs leading-5 text-gray-500 dark:text-neutral-400">
              Копия шифруется на устройстве и включает переписку и ключи личности.
              Для переноса на новый телефон требуется пустая установка и
              отдельное подтверждение замены личности. Пароль не сохраняется.
            </p>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="Пароль копии, минимум 12 символов"
              aria-label="Пароль резервной копии"
              value={backupPassword}
              onChange={(event) => setBackupPassword(event.target.value)}
              className="w-full rounded-lg border border-gray-300 bg-transparent px-3 py-2 text-sm text-gray-900 dark:border-neutral-700 dark:text-neutral-100"
            />
            <label className="flex items-start gap-2 text-xs text-gray-600 dark:text-neutral-300">
              <input type="checkbox" checked={autoBackupRequested || autoBackupStatus?.enabled === true}
                disabled={backupBusy || !isNative() || autoBackupStatus === null}
                onChange={(event) => { void changeAutomaticBackup(event.target.checked); }}
                className="mt-0.5 shrink-0"
              />
              <span>Ежедневные зашифрованные автокопии при открытом приложении.
                Чтобы включить, отметьте и создайте первую копию. Пароль
                сохранится только в Android Keystore в зашифрованном виде.</span>
            </label>
            {isNative() && <div role="status" className="text-xs text-gray-600 dark:text-neutral-300">
              {autoBackupReadError ? autoBackupCopy.unavailable : !autoBackupStatus ? autoBackupCopy.loading :
                autoBackupStatus.enabled ? autoBackupCopy.enabled :
                  autoBackupRequested ? autoBackupCopy.pending : autoBackupCopy.disabled}
              {autoBackupStatus?.enabled && <p>{autoBackupCopy.last}: {autoBackupStatus.lastSavedAt === null
                ? autoBackupCopy.unknown : new Date(autoBackupStatus.lastSavedAt).toLocaleString(language)}</p>}
            </div>}
            <label className="flex items-start gap-2 text-xs text-gray-600 dark:text-neutral-300">
              <input type="checkbox" checked={allowIdentityTransfer}
                disabled={backupBusy}
                onChange={(event) => setAllowIdentityTransfer(event.target.checked)}
                className="mt-0.5 shrink-0"
              />
              <span>Я переношу аккаунт на пустой телефон и разрешаю заменить временную личность
                ключами из зашифрованной копии. При наличии переписки замена будет отклонена.</span>
            </label>
            {isNative() && <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-gray-600 dark:text-neutral-300">
                <span>Доступные резервные копии ({backupEntries.length})</span>
                <button type="button" disabled={backupBusy || backupListLoading} onClick={() => refreshBackupList(v => v + 1)} className="text-primary disabled:opacity-50">Обновить</button>
              </div>
              {backupListError && <p role="alert" className="text-xs text-destructive">Не удалось прочитать список копий. Можно выбрать файл вручную.</p>}
              {backupListLoading && <p role="status" className="text-xs">Загрузка списка…</p>}
              <select aria-label="Выбрать резервную копию" value={selectedBackup} disabled={backupBusy || backupListLoading}
                onChange={event => setSelectedBackup(event.target.value)}
                className="w-full rounded-lg border border-gray-300 bg-transparent px-2 py-2 text-xs text-gray-900 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100">
                <option value="">Выберите копию</option>
                {selectedBackup && !backupEntries.some(entry => entry.filename === selectedBackup) && <option value={selectedBackup} disabled>Выбранная копия недоступна</option>}
                {backupEntries.map(entry => <option key={entry.filename} value={entry.filename}>
                  {entry.createdAt === null ? "Старая копия" : new Date(entry.createdAt).toLocaleString()} · {entry.kind === "auto" ? "Авто" : "Ручная"} · {(entry.size / 1048576).toFixed(1)} МБ · {entry.filename.slice(-12,-4)}
                </option>)}
              </select>
            </div>}
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={backupBusy} onClick={() => void handleBackup(false)}
                className="flex items-center justify-center gap-2 rounded-lg bg-primary/15 px-2 py-3 text-xs font-semibold text-primary disabled:opacity-50">
                <Download size={16} /> Создать копию
              </button>
              <button type="button" disabled={backupBusy || (isNative() && (backupListLoading || !backupEntries.some(entry => entry.filename === selectedBackup)))} onClick={() => void handleBackup(true)}
                className="flex items-center justify-center gap-2 rounded-lg bg-primary/15 px-2 py-3 text-xs font-semibold text-primary disabled:opacity-50">
                <Upload size={16} /> Восстановить
              </button>
            </div>
            {isNative() && <button type="button" disabled={backupBusy} onClick={() => void handleBackup(true, "picker")}
              className="w-full rounded-lg border border-primary/30 px-2 py-2 text-xs font-semibold text-primary disabled:opacity-50">Выбрать файл с устройства</button>}
            {backupFeedback && <p role="status" className="break-words text-xs text-gray-600 dark:text-neutral-300">{backupFeedback}</p>}
          </div>
        </section>

        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-gray-500 dark:text-neutral-400">
            {t("securitySection")}
          </p>
          <div className={settingsGroupClass}>
            <SettingsSwitchRow
              icon={<Fingerprint size={18} />}
              title={t("biometricLock")}
              checked={biometricEnabled}
              onToggle={handleToggleBiometric}
            />
            <SettingsSwitchRow
              icon={<EyeOff size={18} />}
              title={t("invisibleMode")}
              description={t("invisibleModeDesc")}
              checked={stealthMode}
              onToggle={handleToggleStealth}
            />
            <SettingsSwitchRow
              icon={<Wifi size={18} />}
              title="Экспериментальные пакеты через Tor"
              description={language === "ru" ? "Дополнительные пакеты только к разрешённым подключённым контактам. До 30 попыток в час работы приложения, приоритет у обычных сообщений и загрузок. Системная экономия данных отключает дополнительный трафик. Не гарантирует анонимности." : language === "kk" ? "Қосымша пакеттер тек рұқсат етілген қосылған контактілерге жіберіледі. Сағатына 30 әрекетке дейін. Хабарламалар мен жүктеулер басым. Жүйелік трафик үнемдеу қосымша трафикті өшіреді. Анонимдікке кепілдік бермейді." : "Extra packets only to authorized connected contacts. Up to 30 attempts per app-session hour; messages and downloads have priority. System data saver disables extra traffic. No anonymity guarantee."}
              checked={coverTraffic && isNative()}
              onToggle={handleToggleCoverTraffic}
            />
            <SettingsLinkRow
              icon={<FileText size={18} />}
              title={t("technicalTransparency")}
              onClick={() => setShowTransparency(true)}
            />
          </div>
        </section>

        <section className="space-y-2">
          <p className="px-1 text-xs font-medium text-gray-500 dark:text-neutral-400">
            {t("supportPrivacy")}
          </p>
          <div className={settingsGroupClass}>
            <div className="flex items-center gap-3 px-4 py-3.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-primary dark:bg-neutral-800">
                <Mail size={18} />
              </div>
              <span className="min-w-0 flex-1 text-sm font-medium text-gray-900 dark:text-neutral-100">
                {t("supportEmail")}
              </span>
              <a href="mailto:trivo.support@proton.me" className="text-xs font-medium text-primary">
                trivo.support@proton.me
              </a>
            </div>
            <a
              href="https://baurp.github.io/privacy/"
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center gap-3 px-4 py-3.5 transition-colors hover:bg-gray-50 active:bg-gray-100 dark:hover:bg-neutral-800/70 dark:active:bg-neutral-800 pointer-events-auto touch-manipulation"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-primary dark:bg-neutral-800">
                <Shield size={18} />
              </div>
              <span className="min-w-0 flex-1 text-sm font-medium text-gray-900 dark:text-neutral-100">
                {t("privacyPolicy")}
              </span>
              <ExternalLink size={14} className="shrink-0 text-gray-400 dark:text-neutral-500" />
            </a>
          </div>
        </section>

        {/* Tight, balanced tail: only the OS safe-area inset is reserved below
            the warning text — no dead space on any screen size. */}
        <div className="flex w-full flex-col items-center gap-2 pt-1 safe-pb">
          <button
            type="button"
            onClick={() => setShowDeleteModal(true)}
            className="flex w-full max-w-md items-center justify-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 py-4 font-semibold text-destructive transition-colors hover:bg-destructive/20"
          >
            <Trash2 size={18} />
            {t("deleteAccount")}
          </button>
          <p className="w-full max-w-md px-1 text-center text-[11px] leading-4 text-gray-500 dark:text-neutral-400">
            {t("deleteAccountWarning")} Зашифрованные архивы, ранее сохранённые в Documents,
            остаются на устройстве. При необходимости удалите их отдельно.
          </p>
        </div>
      </div>

      {/* Custom in-app language picker (bottom sheet). Replaces the native OS
          <select> dropdown so it matches the app theme exactly. */}
      {showLanguageSheet && (
        <div
          className="fixed inset-0 z-[110] flex items-end justify-center bg-black/60 backdrop-blur-sm"
          onClick={() => setShowLanguageSheet(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("language")}
            onClick={(event) => event.stopPropagation()}
            className="w-full max-w-md rounded-t-3xl border-t border-gray-200 bg-white pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl dark:border-neutral-800 dark:bg-neutral-900"
          >
            <div className="flex justify-center pt-3">
              <div className="h-1 w-10 rounded-full bg-gray-300 dark:bg-neutral-700" />
            </div>
            <h2 className="px-5 pb-2 pt-3 text-base font-bold text-gray-900 dark:text-neutral-100">
              {t("language")}
            </h2>
            <div className="max-h-[55vh] overflow-y-auto scrollbar-hide px-2 pb-2">
              {Object.entries(languageNames).map(([code, name]) => {
                const selected = code === language;
                return (
                  <button
                    key={code}
                    type="button"
                    onClick={() => {
                      setLanguage(code);
                      setShowLanguageSheet(false);
                    }}
                    className={`flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left transition-colors ${
                      selected
                        ? "bg-primary/10 text-primary"
                        : "text-gray-900 hover:bg-gray-100 active:bg-gray-200 dark:text-neutral-100 dark:hover:bg-neutral-800/70 dark:active:bg-neutral-800"
                    }`}
                  >
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
                        selected ? "border-primary" : "border-gray-300 dark:border-neutral-600"
                      }`}
                    >
                      {selected && <span className="h-2.5 w-2.5 rounded-full bg-primary" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
                    {selected && <Check size={16} className="shrink-0 text-primary" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {showDeleteModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 px-6 backdrop-blur-sm">
          <div className="w-full max-w-sm space-y-4 rounded-2xl border border-gray-200 bg-white p-6 shadow-xl dark:border-neutral-800 dark:bg-neutral-900">
            <h2 className="text-center text-lg font-bold text-destructive">{t("deleteAccount")}</h2>
            <p className="text-center text-sm leading-relaxed text-gray-500 dark:text-neutral-400">
              {t("deleteAccountConfirm")}
            </p>
            <div className="flex gap-3 pt-2">
              <button
                type="button"
                onClick={() => setShowDeleteModal(false)}
                className="flex-1 rounded-xl border border-gray-200 bg-white py-2.5 text-sm font-medium text-gray-900 transition-colors hover:bg-gray-50 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100 dark:hover:bg-neutral-800"
              >
                {t("cancel")}
              </button>
              <button
                type="button"
                onClick={handleDeleteAccount}
                className="flex-1 rounded-xl bg-destructive py-2.5 text-sm font-bold text-destructive-foreground transition-colors hover:bg-destructive/90"
              >
                {t("deleteAccount")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SettingsPage;
