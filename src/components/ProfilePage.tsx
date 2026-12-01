import { Settings, ChevronRight, Camera, X, Check, Pencil } from "lucide-react";
import { useState, useRef, useEffect } from "react";
import SettingsPage from "./SettingsPage";
import DefaultAvatar from "./DefaultAvatar";
import { useLanguage } from "@/contexts/LanguageContext";
import { useIdentity } from "@/contexts/IdentityContext";
import {
  loadMyProfile,
  saveMyProfile,
  republishMyProfile,
  onMyProfileChange,
  type UserProfile,
  type ProfileStatus,
} from "@/lib/profile";
import { prepareProfileAvatar } from "@/lib/profile-avatar";

const ProfilePage = () => {
  const { userId } = useIdentity();
  const { t, language } = useLanguage();

  const [avatar, setAvatar] = useState<string | null>(null);
  const [name, setName] = useState("");
  // Name editing is explicit: the text itself is inert, only the pencil opens
  // the editor, and confirm/cancel both close it.
  const [isEditingName, setIsEditingName] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [status, setStatus] = useState<ProfileStatus>("online");
  // Saved value (source of truth) vs. the in-progress draft in the input.
  const [customStatus, setCustomStatus] = useState("");
  const [draftStatus, setDraftStatus] = useState("");
  // Controls the inline custom-status editor (input + confirm + cancel).
  const [isEditingCustomStatus, setIsEditingCustomStatus] = useState(false);
  const [ready, setReady] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scopeRef = useRef<symbol | null>(null);
  const actionRef = useRef<symbol | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const failureText = language === "ru" ? "Не удалось сохранить профиль. Прежние данные сохранены." :
    language === "kk" ? "Профиль сақталмады. Бұрынғы деректер сақталды." : "Could not save profile. Previous data was retained.";
  const photoFailureText = language === "ru" ? "Не удалось подготовить или сохранить фото. Выберите JPG, PNG, WebP или BMP до 20 МБ." :
    language === "kk" ? "Фотосуретті дайындау немесе сақтау мүмкін болмады. 20 МБ дейінгі JPG, PNG, WebP немесе BMP таңдаңыз." : "Could not prepare or save photo. Choose JPG, PNG, WebP or BMP up to 20 MB.";
  const applySavedProfile = (profile: UserProfile) => {
    setAvatar(profile.avatar);
    setName(profile.name);
    setStatus(profile.status);
    setCustomStatus(profile.customStatus);
  };

  // Scope asynchronous reads and writes to this mounted identity. Never
  // show an optimistic avatar/name/status when encrypted storage rejected it.
  useEffect(() => {
    const scope = Symbol("profile");
    scopeRef.current = scope;
    actionRef.current = null;
    setReady(false);
    setSaving(false);
    setFeedback("");
    setAvatar(null);
    setName("");
    setStatus("online");
    setCustomStatus("");
    setDraftName("");
    setDraftStatus("");
    setIsEditingName(false);
    setIsEditingCustomStatus(false);
    if (!userId) return () => { if (scopeRef.current === scope) scopeRef.current = null; };
    const unsubscribe = onMyProfileChange(profile => {
      if (scopeRef.current === scope && profile.userId === userId) applySavedProfile(profile);
    });
    void loadMyProfile(userId).then(profile => {
      if (scopeRef.current !== scope) return;
      applySavedProfile(profile);
      setDraftName(profile.name);
      setDraftStatus(profile.customStatus);
      setReady(true);
      void republishMyProfile(userId).catch(() => console.warn("[profile] publication deferred"));
    }).catch(() => {
      if (scopeRef.current === scope) setFeedback(failureText);
    });
    return () => {
      if (scopeRef.current === scope) scopeRef.current = null;
      unsubscribe();
    };
  }, [userId]);

  const runEdit = async (
    prepare: (active: () => boolean) => Promise<Partial<Omit<UserProfile, "userId" | "updatedAt">>>,
    afterSave?: (saved: UserProfile) => void,
    errorText = failureText,
  ) => {
    const scope = scopeRef.current;
    if (!scope || !userId || !ready || actionRef.current) return;
    const action = Symbol("profile-edit");
    actionRef.current = action;
    const active = () => scopeRef.current === scope && actionRef.current === action;
    setSaving(true);
    setFeedback("");
    try {
      const patch = await prepare(active);
      if (!active()) return;
      const saved = await saveMyProfile(userId, patch);
      if (!active()) return;
      applySavedProfile(saved);
      afterSave?.(saved);
    } catch {
      if (active()) setFeedback(errorText);
    } finally {
      if (active()) { actionRef.current = null; setSaving(false); }
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    void runEdit(async active => ({ avatar: await prepareProfileAvatar(file, active) }), undefined, photoFailureText);
  };

  const removeAvatar = () => { void runEdit(async () => ({ avatar: null })); };
  const startEditName = () => {
    if (!ready || actionRef.current) return;
    setDraftName(name);
    setIsEditingName(true);
  };
  const confirmName = () => {
    const value = draftName.trim();
    void runEdit(async () => ({ name: value }), saved => {
      setDraftName(saved.name);
      setIsEditingName(false);
    });
  };
  const cancelName = () => {
    if (actionRef.current) return;
    setDraftName(name);
    setIsEditingName(false);
  };
  const selectStatus = (next: ProfileStatus) => {
    void runEdit(async () => next === "custom" ? { status: next, customStatus } : { status: next }, saved => {
      setIsEditingCustomStatus(saved.status === "custom");
      if (saved.status === "custom") setDraftStatus(saved.customStatus);
    });
  };
  const confirmCustomStatus = () => {
    const value = draftStatus.trim();
    void runEdit(async () => ({ status: "custom", customStatus: value }), saved => {
      setDraftStatus(saved.customStatus);
      setIsEditingCustomStatus(false);
    });
  };
  const cancelCustomStatus = () => {
    if (actionRef.current) return;
    setDraftStatus(customStatus);
    setIsEditingCustomStatus(false);
  };

  const statusOptions: { id: ProfileStatus; label: string; color: string }[] = [
    { id: "online", label: t("online"), color: "bg-primary" },
    { id: "away", label: t("away"), color: "bg-yellow-500" },
    { id: "dnd", label: t("doNotDisturb"), color: "bg-destructive" },
    { id: "offline", label: t("offline"), color: "bg-muted-foreground/40" },
    { id: "custom", label: t("custom"), color: "bg-blue-400" },
  ];

  if (showSettings) {
    return <SettingsPage onBack={() => setShowSettings(false)} />;
  }

  return (
    <div className="flex flex-col h-full">
      <div className="header-safe-zone px-5 pb-2 shrink-0">
        <div className="header-bar-56 flex items-center justify-between">
          <h1 className="text-2xl font-bold gradient-text">{t("profile")}</h1>
          <button
            disabled={saving}
            onClick={() => setShowSettings(true)}
            className="p-2 rounded-xl hover:bg-secondary/50 text-muted-foreground transition-colors"
            aria-label={t("settings")}
          >
            <Settings size={22} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-hide">
        {/* Avatar */}
        <div className="flex flex-col items-center px-5 pb-6">
          <div className="relative group">
            <DefaultAvatar src={avatar} size={112} />
            <button
              disabled={!ready || saving}
              onClick={() => fileInputRef.current?.click()}
              className="absolute inset-0 rounded-full bg-background/50 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity"
              aria-label={t("profile")}
            >
              <Camera size={24} className="text-foreground" />
            </button>
            {avatar && (
              <button
                disabled={!ready || saving}
                onClick={removeAvatar}
                className="absolute -top-1 -right-1 w-6 h-6 rounded-full bg-destructive text-destructive-foreground flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
              >
                <X size={12} />
              </button>
            )}
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/bmp"
            disabled={!ready || saving}
            onChange={handleFileChange}
            className="hidden"
          />

          {feedback && <p role="alert" className="mt-3 text-xs text-destructive text-center">{feedback}</p>}
          {saving && <p role="status" className="mt-3 text-xs text-muted-foreground">{language === "ru" ? "Сохранение…" : language === "kk" ? "Сақталуда…" : "Saving…"}</p>}

          {/* Name row: the label itself is NOT tappable. A persistent pencil
              sits beside it and never gets pushed off-screen thanks to the
              min-w-0 / flex-shrink pairing on the text. */}
          <div className="mt-4 w-full px-6 flex justify-center">
            {isEditingName ? (
              // The input stays dead-centre; the confirm/cancel buttons are
              // absolutely positioned beside it so they add no layout width
              // and therefore cannot shift the centred field.
              <div className="relative inline-flex items-center justify-center">
                <input
                  autoFocus
                  disabled={saving}
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value.slice(0, 12))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      confirmName();
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      cancelName();
                    }
                  }}
                  maxLength={12}
                  size={12}
                  className="w-[9.5rem] text-xl font-bold text-foreground bg-transparent text-center border-b border-primary/40 outline-none focus:ring-0"
                  placeholder={t("yourName")}
                />
                <div className="absolute left-full ml-2 flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={confirmName}
                    aria-label={t("confirmStatus")}
                    className="w-8 h-8 shrink-0 rounded-xl flex items-center justify-center bg-primary/15 text-primary neon-border"
                  >
                    <Check size={15} />
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={cancelName}
                    aria-label={t("cancel")}
                    className="w-8 h-8 shrink-0 rounded-xl flex items-center justify-center bg-secondary/60 text-muted-foreground"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
            ) : (
              // Same trick for the read-only state: the pencil is absolutely
              // positioned to the right of the label, so the name text itself
              // remains perfectly centred beneath the avatar.
              <div className="relative inline-flex max-w-[70%] items-center justify-center">
                <span className="truncate text-xl font-bold text-foreground">
                  {name || t("yourName")}
                </span>
                <button
                  type="button"
                  disabled={!ready || saving}
                  onClick={startEditName}
                  aria-label={t("yourName")}
                  className="absolute left-full ml-1.5 w-8 h-8 shrink-0 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-secondary/50 transition-colors"
                >
                  <Pencil size={15} />
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 mt-2">
            <div
              className={`w-2.5 h-2.5 rounded-full ${statusOptions.find((s) => s.id === status)?.color}`}
              style={
                status === "online" ? { boxShadow: "0 0 6px hsl(var(--neon-glow) / 0.6)" } : {}
              }
            />
            <span className="text-sm text-muted-foreground">
              {status === "custom"
                ? customStatus || t("setStatus")
                : statusOptions.find((s) => s.id === status)?.label}
            </span>
          </div>
        </div>

        {/* Status selector */}
        <div className="px-5 space-y-1.5 pb-6">
          <p className="text-xs text-muted-foreground font-medium mb-2 px-1">{t("status")}</p>
          {statusOptions.map((s) => (
            <button
              key={s.id}
              disabled={!ready || saving}
              onClick={() => selectStatus(s.id)}
              className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl transition-all ${
                status === s.id ? "glass-panel neon-border" : "glass-panel-sm hover:neon-border"
              }`}
            >
              <div
                className={`w-3 h-3 rounded-full ${s.color}`}
                style={
                  s.id === "online" && status === s.id
                    ? { boxShadow: "0 0 6px hsl(var(--neon-glow) / 0.6)" }
                    : {}
                }
              />
              <span className="text-sm text-foreground flex-1 text-left">{s.label}</span>
              {status === s.id && <ChevronRight size={16} className="text-primary" />}
            </button>
          ))}

          {status === "custom" && isEditingCustomStatus && (
            <div className="flex items-center gap-2 mt-2">
              <input
                disabled={saving}
                value={draftStatus}
                onChange={(e) => setDraftStatus(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    confirmCustomStatus();
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    cancelCustomStatus();
                  }
                }}
                placeholder={t("whatsOnYourMind")}
                className="glass-input flex-1 text-sm"
                maxLength={50}
              />
              <button
                type="button"
                disabled={saving}
                    onClick={confirmCustomStatus}
                aria-label={t("confirmStatus")}
                className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center bg-primary/15 text-primary neon-border  transition-opacity"
              >
                <Check size={18} />
              </button>
              <button
                type="button"
                disabled={saving}
                    onClick={cancelCustomStatus}
                aria-label={t("cancel")}
                className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center bg-secondary/60 text-muted-foreground  transition-opacity"
              >
                <X size={18} />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default ProfilePage;
