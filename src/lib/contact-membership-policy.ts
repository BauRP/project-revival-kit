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

/** Process-local notification of an actual committed membership change.
 * Carries only the affected local contact key, never a profile or message.
 * This is invalidation, not permission to send. */
type ContactMembershipChange={peer:string;added:boolean};
const membershipListeners=new Set<(change:ContactMembershipChange)=>void>();
export function subscribeContactMembershipChanges(listener:(change:ContactMembershipChange)=>void):()=>void{
  membershipListeners.add(listener);
  return ()=>{membershipListeners.delete(listener);};
}
export function publishContactMembershipChange(peer:string,added:boolean):void{
  for(const listener of [...membershipListeners]){
    try{listener({peer,added});}catch{/* the committed change remains authoritative */}
  }
}
