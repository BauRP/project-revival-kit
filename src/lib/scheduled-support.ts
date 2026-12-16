/** The bundled support chat has no Tor frame. Commit the scheduled user
 * text and its deterministic local reply together, using the same Dexie
 * history/tombstone authority. No NLP or crypto inside a transaction. */
import type { ScheduledItem } from "./outbox";
import { dxdb, type StoredMessage } from "./dexie-db";
import { ensureLocalIdentity } from "./onion-engine";
import { prepareMessageBody, openMessageBody, sameMessageBody } from "./protected-message-body";
import { deletedMessageKey, hasStoredDeletedMessageMarker } from "./message-deletion-policy";
import { isMessageWithinRetention } from "./message-retention";
import { planLocalScheduledTextCommit, assertTextHandoffAllowed } from "./dispatch-commit";
import { assertScheduledCommitDue } from "./dispatch-commit";
import { isLocalSupportPeer } from "./local-only-peer-policy";
import { scheduledSupportReplyId, scheduledSupportReplyMatches, validateScheduledItem, boundedScheduledSupportReply } from "./scheduled-policy";
import { recordScheduledChatSummary, type P2PMessage } from "./p2p";
import { SUPPORT_BOT_NAME } from "./mock-peer";
import { supportBot, type BotLang } from "./support-bot";

const asMessage = (row: StoredMessage): P2PMessage => row as unknown as P2PMessage;
function exact(a: StoredMessage | undefined,b: StoredMessage | undefined): boolean {
  return a === undefined || b === undefined ? a === b :
    sameMessageBody(a,b) && sameMessageBody(b,a);
}

export async function finishScheduledSupport(
  item: ScheduledItem, active: () => boolean, admission?: () => Promise<boolean>, signal?: AbortSignal,
): Promise<P2PMessage[] | null> {
  if (!isLocalSupportPeer(item.chatId)) throw new Error("Not the local support chat");
  validateScheduledItem(item);
  const current=()=>active()&&!signal?.aborted;
  if (!current()) return null;
  const self = await ensureLocalIdentity();
  const replyId = await scheduledSupportReplyId(item.id);
  if (replyId === item.id) throw new Error("Scheduled support reply ID collision");
  const read = () => dxdb.transaction("r",[dxdb.messages,dxdb.lifecycle,dxdb.outbox],async()=>{
    const [user,reply,userMarker,replyMarker,userFrame,replyFrame] = await Promise.all([
      dxdb.messages.get(item.id), dxdb.messages.get(replyId),
      dxdb.lifecycle.get(deletedMessageKey(item.id)), dxdb.lifecycle.get(deletedMessageKey(replyId)),
      dxdb.outbox.get(item.id), dxdb.outbox.get(replyId),
    ]);
    return {user,reply,userDeleted:hasStoredDeletedMessageMarker(userMarker),
      replyDeleted:hasStoredDeletedMessageMarker(replyMarker),userFrame,replyFrame};
  });
  const before = await read();
  if (!current()) return null;
  if (before.userDeleted) return [];
  if (before.userFrame || before.replyFrame) throw new Error("Local support conflicts with a Tor frame");
  if (!before.user && (before.reply || before.replyDeleted))
    throw new Error("Scheduled support reply has no matching user message");
  const user:StoredMessage = {id:item.id,from:self,to:item.chatId,text:item.text,
    timestamp:item.scheduledAt,status:"delivered",silent:item.silent,deleteAt:item.deleteAt};
  const openedUser = before.user ? await openMessageBody(before.user) : undefined;
  planLocalScheduledTextCommit(user,openedUser,false);
  const openedReply = before.reply && !before.replyDeleted ? await openMessageBody(before.reply) : undefined;
  if (openedReply && !scheduledSupportReplyMatches(openedReply,replyId,self,item.chatId,item.scheduledAt))
    throw new Error("Scheduled support reply identity conflict");
  let preparedUser:StoredMessage|undefined, preparedReply:StoredMessage|undefined, reply:StoredMessage|undefined;
  if (!before.reply && !before.replyDeleted) {
    if (!admission) return null;
    await assertTextHandoffAllowed(admission);
    if (!current()) return null;
    let lang:BotLang|undefined;
    try {const value=localStorage.getItem("app-language");if(value==="ru"||value==="en")lang=value;} catch {}
    let text:string;
    try {text=await boundedScheduledSupportReply(() => supportBot.getReply(item.text,lang),90_000,signal);}
    catch {
      if (signal?.aborted || !active()) return null;
      text=lang==="ru"?"⚠️ Локальный ассистент временно недоступен. Попробуйте ещё раз.":
      "⚠️ The local assistant is temporarily unavailable. Please try again.";}
    if (signal?.aborted || !active()) return null;
    reply={id:replyId,from:item.chatId,to:self,text,timestamp:Math.max(item.scheduledAt,Date.now()),status:"delivered"};
    if (!scheduledSupportReplyMatches(reply,replyId,self,item.chatId,item.scheduledAt))
      throw new Error("Invalid scheduled support response");
    preparedUser=before.user ? undefined : await prepareMessageBody(user);
    preparedReply=await prepareMessageBody(reply);
    await assertTextHandoffAllowed(admission);
  }
  if (!current()) return null;
  const committed=await dxdb.transaction("rw",[dxdb.messages,dxdb.lifecycle,dxdb.outbox],async()=>{
    const latest=await read();
    if (latest.userDeleted) return [];
    if (!current()) throw new Error("Scheduled support stopped");
    if (latest.userFrame || latest.replyFrame ||
        !exact(before.user,latest.user) || !exact(before.reply,latest.reply) ||
        before.replyDeleted!==latest.replyDeleted)
      throw new Error("Scheduled support history changed during preparation");
    if (!isMessageWithinRetention(user)) throw new Error("Scheduled support expired");
    if (!latest.user && !preparedUser) throw new Error("Scheduled support missing user");
    if (latest.user && latest.user.status!=="delivered" && latest.user.status!=="read")
      throw new Error("Unexpected local support delivery status");
    if ((!latest.user && preparedUser) || (preparedReply && !latest.reply && !latest.replyDeleted))
      assertScheduledCommitDue(item.scheduledAt);
    if (!current()) throw new Error("Scheduled support stopped");
    if (!latest.user && preparedUser) await dxdb.messages.add(preparedUser);
    if (preparedReply && !latest.reply && !latest.replyDeleted) await dxdb.messages.add(preparedReply);
    const result=[{...user,status:latest.user?.status??user.status}];
    if (openedReply && latest.reply && !latest.replyDeleted) {
      if (!scheduledSupportReplyMatches({...openedReply,status:latest.reply.status},replyId,self,item.chatId,item.scheduledAt))
        throw new Error("Scheduled support reply status conflict");
      result.push({...openedReply,status:latest.reply.status});
    } else if (reply && preparedReply) result.push(reply);
    return result;
  });
  if (!active()) return null;
  const last=committed.at(-1);
  if(last) await recordScheduledChatSummary({friendId:item.chatId,friendName:SUPPORT_BOT_NAME,
    messageId:last.id,text:last.text,timestamp:last.timestamp},active);
  return committed.map(asMessage);
}
