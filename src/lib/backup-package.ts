import type { DexieDump } from "./dexie-db";
import type { IdentityKeys } from "./crypto";
import type { UserProfile } from "./profile";
import { onionFromPublicKey } from "./onion-id";
import { validatePortableLocalProfile } from "./backup-profile-policy";
import { validateBackupStructure } from "./backup-validation";
import { validatePortableOrganization, type PortableOrganization } from "./backup-organization-policy";
import { validatePortableChatPreferences, type PortableChatPreference } from "./backup-chat-preferences";

/**
 * Versioned plaintext format INSIDE the authenticated encrypted backup V2
 * envelope. Never store or transmit the plaintext package independently.
 */
export interface PortableBackupPackage {
  format: "TRIVO-PORTABLE-PACKAGE-V1";
  identity: IdentityKeys;
  database: DexieDump;
  /** Optional for archives created before Android chat settings encryption. */
  chatPreferences?: PortableChatPreference[];
  localProfile?: UserProfile;
  organization?: PortableOrganization;
}
export function makePortableBackupPackage(
  identity: IdentityKeys, database: DexieDump,
  chatPreferences?: PortableChatPreference[],
  localProfile?: UserProfile,
  organization?: PortableOrganization,
): PortableBackupPackage {
  validateBackupStructure(database);
  const portable = chatPreferences === undefined
    ? undefined : validatePortableChatPreferences(chatPreferences);
  const profile = localProfile === undefined ? undefined :
    validatePortableLocalProfile(localProfile, onionFromPublicKey(identity.signing.publicKey));
  const organized = validatePortableOrganization(organization);
  return { format: "TRIVO-PORTABLE-PACKAGE-V1", identity, database,
    ...(organized === undefined ? {} : { organization: organized }),
    ...(portable === undefined ? {} : { chatPreferences: portable }),
    ...(profile === undefined ? {} : { localProfile: profile }) };
}

export function readPortableBackupPayload(
  value: unknown,
): { dump: DexieDump; identity: IdentityKeys | null; chatPreferences: PortableChatPreference[];
  localProfile?: UserProfile; organization?: PortableOrganization } {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid backup content");
  const candidate = value as Partial<PortableBackupPackage> & Partial<DexieDump>;
  if (candidate.format === "TRIVO-PORTABLE-PACKAGE-V1") {
    if (!candidate.identity) throw new Error("Backup does not contain an identity");
    validateBackupStructure(candidate.database);
    const chatPreferences = validatePortableChatPreferences(candidate.chatPreferences);
    const profile = candidate.localProfile === undefined ? undefined :
      validatePortableLocalProfile(candidate.localProfile,
        onionFromPublicKey(candidate.identity.signing.publicKey));
    const organization = validatePortableOrganization(candidate.organization);
    return { dump: candidate.database as DexieDump, identity: candidate.identity,
      ...(organization === undefined ? {} : { organization }), chatPreferences, ...(profile === undefined ? {} : { localProfile: profile }) };
  }
  if (Object.prototype.hasOwnProperty.call(candidate,"format"))
    throw new Error("Unsupported portable backup package format");
  // Old encrypted V2 / legacy V1 backups contain only the Dexie dump. Keep
  // backwards compatibility without pretending that identity was recovered.
  validateBackupStructure(value);
  return { dump: value as DexieDump, identity: null, chatPreferences: [] };
}

/** Never silently merge another person's chats into this device identity. */
export function assertMatchingBackupIdentity(
  backup: IdentityKeys, device: IdentityKeys,
): void {
  if (backup.signing.publicKey !== device.signing.publicKey ||
      backup.exchange.publicKey !== device.exchange.publicKey)
    throw new Error(
      "Backup belongs to a different Trivo identity. Account transfer requires a separate verified recovery flow; no keys were replaced.",
    );
}
