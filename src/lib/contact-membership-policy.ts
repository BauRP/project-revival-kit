/** Chat previews are not consent to share our profile with a peer. */
export type ContactMembershipOrigin = "explicit" | "chat-summary";
export function mayCreateContact(
  origin: ContactMembershipOrigin, hasCurrentContact: boolean,
): boolean {
  if (origin !== "explicit" && origin !== "chat-summary")
    throw new Error("Invalid contact membership origin");
  return hasCurrentContact || origin === "explicit";
}

/** Only durable, current membership grants profile sharing. A damaged but
 * present revocation record still denies consent. Never decrypt a contact
 * name merely to establish whether its owner is an accepted peer.
 */
export function hasProfileSharingMembership(peer: string, contact: unknown, revocation: unknown): boolean {
  return !!contact && typeof contact === "object" && !Array.isArray(contact) &&
    (contact as { onion?: unknown }).onion === peer && revocation === undefined;
}
