import type { UserProfile } from "./profile";
import { validateEditableProfile } from "./profile-policy";
import { isValidOnion } from "./onion-id";

const FIELDS = new Set(["userId", "name", "avatar", "status", "customStatus", "updatedAt"]);

/** Portable plaintext exists only inside the password-encrypted archive.
 * Bind its owner to the archive's signing key, not a supplied profile ID. */
export function validatePortableLocalProfile(value: unknown, owner: string): UserProfile | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !/^[a-z2-7]{56}\.onion$/.test(owner) || !isValidOnion(owner))
    throw new Error("Invalid portable local profile");
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some(key => !FIELDS.has(key)) || p.userId !== owner ||
      typeof p.updatedAt !== "number" || !Number.isSafeInteger(p.updatedAt) || p.updatedAt < 0)
    throw new Error("Invalid portable local profile owner or revision");
  validateEditableProfile(p as unknown as UserProfile);
  return {
    userId: owner, name: p.name as string, avatar: p.avatar as string | null,
    status: p.status as UserProfile["status"], customStatus: p.customStatus as string,
    updatedAt: p.updatedAt,
  };
}

/** Equal revisions are not proof that two snapshots contain the same
 * edits. Never silently overwrite an existing profile on equal/older data. */
export function shouldRestorePortableProfile(
  existing: UserProfile | undefined, incoming: UserProfile,
): boolean {
  if (existing && existing.userId !== incoming.userId)
    throw new Error("Cannot restore a profile over another identity");
  return existing === undefined || incoming.updatedAt > existing.updatedAt;
}
