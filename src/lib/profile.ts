// User profile store (avatar, display name, presence status, custom status).
//
// Storage model:
//  - The local user's profile is persisted in IndexedDB ("settings" store) so it
//    survives component unmount/remount and full app restarts.
//  - Every profile mutation is published on the peer channel keyed by User ID,
//    so mutual contacts receive avatar / custom-status updates for that exact ID.
//  - Remote profiles are cached in memory and mirrored into the contacts meta
//    (ChatMeta.friendAvatar) so every list view renders the latest avatar.

import type { SettingsWriteGuard } from "./storage";
import localPeerCache from "./local-peer-cache";
import { readStoredLocalProfile, saveStoredLocalProfile, assertStoredProfileOwner } from "./protected-local-profile";
import { validateEditableProfile, nextProfileTimestamp } from "./profile-policy";
import { validatePortableLocalProfile, shouldRestorePortableProfile } from "./backup-profile-policy";
import { getOrCreateIdentity } from "./crypto";
import { onionFromPublicKey } from "./onion-id";
import { mutateChatMeta } from "./p2p";
import { getProfileSharingPeers, hasActiveProfileContact, dxdb } from "./dexie-db";
import { onionRegisterIncomingListener, onionSendDispatch, onionOnConnectionChange, onionOnStatus, ensureLocalIdentity } from "./onion-engine";
import { KeyedSerialQueue } from "./keyed-serial-queue";
import { ProfileReconnectGate, ProfileBroadcastQueue, publishProfileMembershipPass, createProfileRecovery, ProfileMembershipFlights, LocalProfileOperations, ProfileHydrationRetry, ReconnectPublicationScope } from "./profile-sync-policy";
import { createTorReadinessObserver } from "./tor-status-policy";
import { watchTransportResume } from "./transport-startup";
import { subscribeOutboundPermissionChanges } from "./privacy-change-signal";
import { subscribeContactMembershipChanges } from "./contact-membership-policy";
import { isValidOnion } from "./onion-id";
import { getChatPreferences, chatAllowsOutbound } from "./chat-preferences";
import { makeSharedProfile, validateSharedProfile } from "./profile-wire";
import { remoteProfileDataKey, openRemoteProfile, sealRemoteProfile,
  looksLikeSealedRemoteProfile, sameRemoteProfileRow } from "./protected-remote-profile";

export type ProfileStatus = "online" | "away" | "dnd" | "offline" | "custom";

export interface UserProfile {
  userId: string;
  name: string;
  avatar: string | null;
  status: ProfileStatus;
  customStatus: string;
  updatedAt: number;
}

const CHANNEL = "trivo-profiles";

const remoteCache = new Map<string, UserProfile>();
const membershipFlights=new ProfileMembershipFlights();
const remoteListeners = new Set<(profile: UserProfile) => void>();
const localListeners = new Set<(profile: UserProfile) => void>();
const subscriptions = new Map<string, { count: number; stop: () => void }>();

let localProfile: UserProfile | null = null;
let localLoaded = false;
const localProfileOperations=new LocalProfileOperations();

function emptyProfile(userId: string): UserProfile {
  return {
    userId,
    name: "",
    avatar: null,
    status: "online",
    customStatus: "",
    updatedAt: 0,
  };
}

function normalize(raw: unknown, fallbackId: string): UserProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const userId = typeof data.userId === "string" && data.userId ? data.userId : fallbackId;
  if (!userId) return null;
  return {
    userId,
    name: typeof data.name === "string" ? data.name : "",
    avatar: typeof data.avatar === "string" && data.avatar ? data.avatar : null,
    status: (["online", "away", "dnd", "offline", "custom"] as const).includes(
      data.status as ProfileStatus,
    )
      ? (data.status as ProfileStatus)
      : "online",
    customStatus: typeof data.customStatus === "string" ? data.customStatus : "",
    updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : Date.now(),
  };
}

/** Loads the local user's persisted profile (creates an empty one on first run). */
export function loadMyProfile(userId:string):Promise<UserProfile>{
  return localProfileOperations.run(()=>readMyProfile(userId,false));
}
async function readMyProfile(userId:string,refresh:boolean):Promise<UserProfile>{
  if (!refresh && localLoaded && localProfile && localProfile.userId === userId) return localProfile;
  const { value: stored, migrateLegacy } = await readStoredLocalProfile(userId);
  // A malformed or foreign existing record is NOT a fresh install.
  // Never overwrite such a profile with a default state or another identity.
  assertStoredProfileOwner(stored, userId);
  const normalized = normalize(stored, userId);
  const resolved = normalized
    ? { ...normalized, userId: userId || normalized.userId }
    : emptyProfile(userId);
  // On Android, migrate a legacy plaintext profile only after authenticated
  // ciphertext is durably committed and read back; no silent fallback to raw.
  if (migrateLegacy) await saveStoredLocalProfile(resolved, resolved);
  localProfile = resolved;
  localLoaded = true;
  return localProfile;
}

/** Snapshot persisted profile, not stale in-memory state. No network side
 * effect and no export of the device-specific encryption key or envelope. */
export async function exportMyProfileForBackup(userId: string): Promise<UserProfile | undefined> {
  const { value } = await readStoredLocalProfile(userId);
  assertStoredProfileOwner(value, userId);
  return validatePortableLocalProfile(value, userId);
}

/** Restore after history and identity commit, through the existing protected
 * profile writer. A backup must not undo a newer live profile edit. */
export function restoreMyProfileFromBackup(incoming: UserProfile,guard?:SettingsWriteGuard): Promise<boolean> {
  return localProfileOperations.run(async () => {
    const owner = onionFromPublicKey((await getOrCreateIdentity()).signing.publicKey);
    const next = validatePortableLocalProfile(incoming, owner);
    if (!next) throw new Error("Missing local profile in restore");
    const { value } = guard?await readStoredLocalProfile(owner,guard):await readStoredLocalProfile(owner);
    assertStoredProfileOwner(value, owner);
    const previous = value as UserProfile | undefined;
    if (!shouldRestorePortableProfile(previous, next)) return false;
    if(guard)await saveStoredLocalProfile(next, previous ?? emptyProfile(owner),guard);
    else await saveStoredLocalProfile(next, previous ?? emptyProfile(owner));
    localProfile = next;
    localLoaded = true;
    // Do not broadcast private profile content as a side effect of importing
    // an archive. Normal authorized profile synchronization resumes later.
    localListeners.forEach((callback) => {
      try { callback(next); } catch { /* isolate listeners */ }
    });
    return true;
  });
}

/** Returns the in-memory copy of the local profile without touching IndexedDB. */
export function getMyProfileSync(): UserProfile | null {
  return localProfile;
}

/**
 * Persists a partial profile update, then broadcasts the full profile on the
 * channel keyed by this User ID so every mutual contact re-renders it.
 */
export function saveMyProfile(
  userId: string,
  patch: Partial<Omit<UserProfile, "userId" | "updatedAt">>,
): Promise<UserProfile> {
  return localProfileOperations.run(async (): Promise<UserProfile> => {
    // Re-read durable state on every edit. An earlier failed CAS, another
    // session or a restore must not strand subsequent valid user patches.
    const current = await readMyProfile(userId,true);
    const next: UserProfile = {
      ...current,
      ...patch,
      userId: userId || current.userId,
      updatedAt: nextProfileTimestamp(current.updatedAt, Date.now()),
    };
    validateEditableProfile(next);
    // Never inform UI/listeners of success before the database transaction
    // has committed. A storage failure keeps the previous in-memory profile.
    await saveStoredLocalProfile(next, current);
    localProfile = next;
    publishProfile(next);
    void publishProfileToContacts(next).catch((error) => {
      console.warn("[profile] Tor synchronization unavailable", error);
      recoverProfileOnReady.requestRetry(next.userId);
    });
    localListeners.forEach((callback) => {
      try { callback(next); } catch { /* isolate listeners */ }
    });
    return next;
  });
  // Reads, migrations, edits and restores share this serial owner.
}

function publishProfile(profile: UserProfile): void {
  if (!profile.userId) return;
  try {
    localPeerCache.get(CHANNEL).get(profile.userId).put({
      userId: profile.userId,
      name: profile.name,
      avatar: profile.avatar,
      status: profile.status,
      customStatus: profile.customStatus,
      updatedAt: profile.updatedAt,
    });
  } catch {
    /* broadcasting is best effort; the local copy is already persisted */
  }
}

/** Re-publishes the current profile (used on transport reconnect / app start). */
export async function republishMyProfile(userId: string): Promise<void> {
  const profile = await loadMyProfile(userId);
  if (profile.updatedAt > 0) {
    publishProfile(profile);
    try { await publishProfileToContacts(profile); }
    catch (error) {
      recoverProfileOnReady.requestRetry(profile.userId);
      throw error;
    }
  }
}

export function onMyProfileChange(cb: (profile: UserProfile) => void): () => void {
  localListeners.add(cb);
  return () => {
    localListeners.delete(cb);
  };
}

/** Cached remote profile for a User ID, if one has been received. */
export function getProfile(userId: string): UserProfile | null {
  return remoteCache.get(userId) || null;
}

const profileHydrationQueue=new KeyedSerialQueue();
const profileHydrationRetry=new ProfileHydrationRetry(hydrateRemoteProfile);
export async function hydrateRemoteProfile(userId: string): Promise<void> {
  if(!isValidOnion(userId))return;
  const flight=membershipFlights.capture(userId);
  try{
    await profileHydrationQueue.run(userId,async()=>{
      if(!flight.active())return;
      try{
        await hydrateCurrentRemoteProfile(userId,flight.active);
        if(flight.active())profileHydrationRetry.forget(userId);
      }catch(error){
        if(flight.active())profileHydrationRetry.failed(userId);
        throw error;
      }
    });
  }finally{flight.release();}
}
async function hydrateCurrentRemoteProfile(userId:string,active:()=>boolean):Promise<void>{
  const id = `profile::${userId}`;
  for (let attempt = 0; attempt < 6; attempt++) {
    if(!active())return;
    if (!await hasActiveProfileContact(userId)) {
      if(active())remoteCache.delete(userId);
      return;
    }
    if(!active())return;
    const row = await dxdb.lifecycle.get(id);
    if (!row) return;
    if (row.chatKey !== "remote-profile" || row.messageId !== userId)
      throw new Error("Remote profile identity mismatch");
    const key = await remoteProfileDataKey();
    const decoded = await openRemoteProfile(key, userId, row.data);
    if (decoded.updatedAt !== row.updatedAt)
      throw new Error("Remote profile revision does not match authenticated content");
    let expected = row;
    if (key && !looksLikeSealedRemoteProfile(row.data)) {
      // Commit authenticated ciphertext only if another writer did not win.
      const next = await sealRemoteProfile(key, decoded);
      await openRemoteProfile(key, userId, next);
      const protectedRow = { ...row, data: { ...next } };
      const committed = await dxdb.transaction("rw", [dxdb.lifecycle, dxdb.contacts], async () => {
        if (!active() || !await hasActiveProfileContact(userId) || !active()) return false;
        const latest = await dxdb.lifecycle.get(id);
        if (!sameRemoteProfileRow(latest, row)) return false;
        await dxdb.lifecycle.put(protectedRow);
        return true;
      });
      if (!committed) continue;
      expected = protectedRow;
    }
    const state = await dxdb.transaction("r", [dxdb.lifecycle, dxdb.contacts], async () => {
      if (!await hasActiveProfileContact(userId)) return "revoked";
      return sameRemoteProfileRow(await dxdb.lifecycle.get(id), expected) ? "current" : "changed";
    });
    if(!active())return;
    if (state === "revoked") {
      remoteCache.delete(userId);
      return;
    }
    if (state === "changed") continue;
    const applied=await handleIncoming(userId, decoded, async () => dxdb.transaction("r", [dxdb.contacts,dxdb.lifecycle], async () =>
      active() && await hasActiveProfileContact(userId) && sameRemoteProfileRow(await dxdb.lifecycle.get(id), expected) && active()),active);
    if(applied||!active())return;
  }
  if(active())throw new Error("Remote profile changed during encrypted migration");
}

export function onProfileChange(cb: (profile: UserProfile) => void): () => void {
  remoteListeners.add(cb);
  return () => {
    remoteListeners.delete(cb);
  };
}

async function handleIncoming(userId: string, raw: unknown, current: () => Promise<boolean>,active:()=>boolean): Promise<boolean> {
  const profile = validateSharedProfile(raw, userId);
  if (!profile || !active() || !await current() || !active()) return false;
  const prev = remoteCache.get(userId);
  if (prev && prev.updatedAt > profile.updatedAt) return true;
  // Equal revision may still need its derived chat summary repaired.
  // The per-peer hydration queue serializes mirror writes.
  const changed=!prev||prev.updatedAt<profile.updatedAt;
  let mirrorFailed=false;

  // Mirror the avatar/name into the contact record so every chat surface
  // (chat list, chat header, friends list) renders the newest version.
  try {
    await mutateChatMeta(userId, (meta) => {
      if (!active() || !meta ||
          (meta.friendAvatar === profile.avatar &&
           (!profile.name || meta.friendName === profile.name)))
        return undefined;
      return {
        ...meta,
        friendAvatar: profile.avatar,
        friendName: profile.name || meta.friendName,
      };
    });
  } catch {
    mirrorFailed=true;
  }

  // Contact removal or a newer signed row can occur during the separate
  // summary-store write. Never publish that obsolete version to subscribers.
  if (!active() || !await current() || !active()) return false;
  if(changed){
    remoteCache.set(userId,profile);
    remoteListeners.forEach((cb) => {
      try { cb(profile); } catch { /* ignore listener failures */ }
    });
  }
  if(mirrorFailed)throw new Error("Remote profile summary recovery required");
  return true;
}

/** Subscribes to a specific User ID's profile stream. Ref-counted. */
export function subscribeToProfile(userId: string): () => void {
  if (!userId) return () => {};
  const existing = subscriptions.get(userId);
  if (existing) {
    existing.count += 1;
    return () => releaseProfile(userId);
  }

  let node: ReturnType<typeof localPeerCache.get> | null = null;
  try {
    node = localPeerCache.get(CHANNEL).get(userId);
    // Hydrate from whatever is already cached locally, then stream updates.
    // Only authenticated Tor updates can mutate a remote profile.
    // Legacy local-peer cache is not an authenticated source.
  } catch {
    node = null;
  }

  void hydrateRemoteProfile(userId).catch((error) => console.warn("[profile] hydrate failed", error));
  subscriptions.set(userId, {
    count: 1,
    stop: () => {
      try {
        node?.off();
      } catch {
        /* ignore */
      }
    },
  });

  return () => releaseProfile(userId);
}

function releaseProfile(userId: string): void {
  const entry = subscriptions.get(userId);
  if (!entry) return;
  entry.count -= 1;
  if (entry.count <= 0) {
    entry.stop();
    subscriptions.delete(userId);
  }
}

const profilePublishQueue = new KeyedSerialQueue();
const profileReconnectGate = new ProfileReconnectGate();
const profileReconnectScope = new ReconnectPublicationScope(membershipFlights);

async function publishProfileToPeer(peer: string, profile: UserProfile, permitted: () => boolean = () => true): Promise<void> {
  const flight=membershipFlights.capture(peer);
  const active=()=>flight.active()&&permitted();
  try{await profilePublishQueue.run(peer, async () => {
    if (!active() || !await hasActiveProfileContact(peer) ||
        !chatAllowsOutbound(await getChatPreferences(peer))) return;
    // A slow earlier broadcast cannot publish a superseded local snapshot.
    const current = await exportMyProfileForBackup(profile.userId);
    if (!current || current.updatedAt < profile.updatedAt || current.updatedAt <= 0) return;
    if (await ensureLocalIdentity() !== current.userId ||
        !await hasActiveProfileContact(peer) ||
        !chatAllowsOutbound(await getChatPreferences(peer))) return;
    if (!active()) return;
    const claim=profileReconnectGate.claim(peer,current.updatedAt,Date.now());
    if(!claim)return;
    try {
      await onionSendDispatch(peer, {
        type: "profile_update", id: crypto.randomUUID(), profile: makeSharedProfile(current),
      }, true, active);
    } catch (error) {
      claim.failed();
      if(active())throw error;
    }
  });}finally{flight.release();}
}

/** Reconnect only re-announces to the specific authorized peer. No broadcast
 * to every contact on an incoming probe, and no network side effects for strangers. */
onionOnConnectionChange((peer, connected) => {
  if (!connected || !isValidOnion(peer)) return;
  const scope=profileReconnectScope.capture(peer);
  void (async () => {
    try {
      if(!scope.active()||!scope.owner||scope.owner===peer)return;
      const self=await ensureLocalIdentity();
      if(!scope.active()||self!==scope.owner)return;
      if (!await hasActiveProfileContact(peer) ||
          !chatAllowsOutbound(await getChatPreferences(peer)) || !scope.active()) return;
      const profile = await loadMyProfile(self);
      if (!scope.active() || profile.updatedAt <= 0) return;
      await publishProfileToPeer(peer, profile, scope.active);
    } catch (error) {
      if(scope.active()&&scope.owner)recoverProfileOnReady.requestRetry(scope.owner);
      if(scope.active())throw error;
    } finally{scope.release();}
  })().catch((error) => console.warn("[profile] reconnect synchronization deferred", error));
});

/** Send only to explicitly added contacts; delivery uses the existing sealed outbox. */
const profileBroadcastQueue = new ProfileBroadcastQueue<UserProfile>(publishProfilePass);
function publishProfileToContacts(profile: UserProfile): Promise<void> {
  return profileBroadcastQueue.run(profile);
}
async function publishProfilePass(profile: UserProfile, active: () => boolean = () => true): Promise<void> {
  if (!active() || !isValidOnion(profile.userId)) return;
  const peers = (await getProfileSharingPeers()).filter((peer) => peer !== profile.userId);
  const failed = await publishProfileMembershipPass(peers,membershipFlights,
    (peer,permitted)=>publishProfileToPeer(peer,profile,permitted),active);
  if (failed) throw new Error(`Profile updates could not be queued for ${failed} contact(s)`);
}

// A crash after saving the local profile but before the first peer queue
// commit must not strand that revision until another manual edit. Recover
// from the protected persisted source, not from a stale UI cache. Per-peer
// serialization, membership checks and existing queue compaction still apply.
const recoverProfileOnReady = createProfileRecovery(async (owner, active) => {
  const current = await exportMyProfileForBackup(owner);
  if (!active() || !current || current.updatedAt <= 0) return;
  await publishProfilePass(current, active);
}, () => console.warn("[profile] readiness synchronization deferred"));
let stopProfileResume:(()=>void)|undefined;
onionOnStatus(createTorReadinessObserver(owner => {
  profileReconnectScope.setReady(owner);
  profileReconnectGate.reset();
  stopProfileResume?.();stopProfileResume=undefined;
  recoverProfileOnReady(owner);
  if(owner && typeof document!=="undefined" && typeof window!=="undefined")
    stopProfileResume=watchTransportResume(document,window,recoverProfileOnReady.requestCurrent);
}));
// A profile edit made while a contact was blocked may have no outbox row.
// Re-read the current protected revision after explicit unblock; the
// existing recovery lane coalesces requests and checks membership again.
subscribeContactMembershipChanges(({peer,added})=>{
  membershipFlights.invalidate(peer);
  profileHydrationRetry.forget(peer);
  profileReconnectGate.forget(peer);
  remoteCache.delete(peer);
  // Durable row remains for monotonic revision authority. Re-added contacts
  // hydrate only through current membership and existing authentication.
  if(added){
    recoverProfileOnReady.requestCurrent();
    if(subscriptions.has(peer))
      void hydrateRemoteProfile(peer).catch(()=>console.warn("[profile] re-added contact hydration deferred"));
  }
});
subscribeOutboundPermissionChanges(()=>{
  profileReconnectGate.reset();
  recoverProfileOnReady.requestCurrent();
});

onionRegisterIncomingListener((payload) => {
  if (payload.type !== "profile_update") return;
  const from = String(payload.from || "");
  const profile = validateSharedProfile(payload.profile, from);
  if (!profile || !isValidOnion(from)) return;
  void hydrateRemoteProfile(from).catch((error) => console.warn("[profile] invalid incoming update", error));
});
