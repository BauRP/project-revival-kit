// Isolated synthetic data only. Real Chromium IndexedDB and production
// storage/Dexie code, not mocked transactions or an Android runtime.
import { dbGetStrict, dbPutStrict, dbPutIfUnchangedStrict, dbDeleteIfUnchangedStrict, dbReadSettingsGroup, dbCommitSettingsGroup } from "../src/lib/storage";
import { dxdb, importDexieDump, exportDexieDump, getLifecycleMap, type DexieDump, type StoredMessage, type LifecycleRecord } from "../src/lib/dexie-db";
import { migrateLegacyReactions } from "../src/lib/legacy-reaction-migration";
import { deletedMessageKey } from "../src/lib/message-deletion-policy";
import { subscribePrivacyChanges, subscribeRestoredHistoryProtection } from "../src/lib/privacy-change-signal";
import { subscribeContactMembershipChanges } from "../src/lib/contact-membership-policy";
import { onionFromPublicKey } from "../src/lib/onion-id";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function rejects(fn: () => Promise<unknown>, message: string) {
  let failed = false;
  try { await fn(); } catch { failed = true; }
  check(failed, message);
}
async function seedV1() {
  await new Promise<void>((resolve,reject) => {
    const req = indexedDB.open("trivo-chat",1);
    req.onupgradeneeded = () => {
      const db=req.result;
      db.createObjectStore("identity"); db.createObjectStore("settings");
      db.createObjectStore("messages",{keyPath:"id"});
      db.createObjectStore("contacts",{keyPath:"friendId"}).add({friendId:"legacy",name:"saved"});
    };
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>{req.result.close();resolve();};
  });
}
const message = (id:string):StoredMessage => ({id,from:"alice",to:"bob",text:"test",timestamp:1,status:"read"});
const reaction = (id:string,emoji:string|null="👍"):LifecycleRecord => ({
  key:JSON.stringify(["reaction","bob",id,"alice"]), chatKey:"reaction::bob",messageId:id,
  updatedAt:2,data:{reactorId:"alice",emoji,outboundPending:true,outboundEventId:"old-event-"+id},
});
const dump = (messages:StoredMessage[],lifecycle:LifecycleRecord[]):DexieDump => ({
  schemaVersion:3,createdAt:1,contacts:[],messages,lifecycle,outbox:[],blobs:[],
});
async function run() {
  await seedV1();
  check((await dbGetStrict<{name:string}>("contacts","legacy"))?.name==="saved","v1 contact lost during actual upgrade");
  await dbPutStrict("settings","cas",{n:0});
  const results=await Promise.allSettled([
    dbPutIfUnchangedStrict("settings","cas",{n:0},{n:1}),
    dbPutIfUnchangedStrict("settings","cas",{n:0},{n:2}),
  ]);
  check(results.filter(x=>x.status==="fulfilled").length===1,"CAS admitted two competing writers");
  await rejects(()=>dbDeleteIfUnchangedStrict("settings","cas",{n:0}),"stale CAS deleted current record");
  check(!!await dbGetStrict("settings","cas"),"CAS record missing");
  const organizationKeys=["integration-folders","integration-members","integration-favorites"];
  const before=await dbReadSettingsGroup(organizationKeys);
  const competing=await Promise.allSettled([
    dbCommitSettingsGroup(organizationKeys,before,[1,1,1]),
    dbCommitSettingsGroup(organizationKeys,before,[2,2,2]),
  ]);
  check(competing.filter(x=>x.status==="fulfilled").length===1,"group CAS admitted two competing writers");
  const group=await dbReadSettingsGroup(organizationKeys);
  check(group.every(value=>value===group[0]),"mixed committed settings group");
  await rejects(()=>dbCommitSettingsGroup(organizationKeys,[group[0],group[1],"stale"],[3,3,3]),"stale settings group committed");
  check(JSON.stringify(await dbReadSettingsGroup(organizationKeys))===JSON.stringify(group),"stale group partially wrote");
  // A synchronous DataCloneError on the second put must abort the first.
  await rejects(()=>dbCommitSettingsGroup(organizationKeys,group,[3,()=>3,3]),"uncloneable group committed");
  check(JSON.stringify(await dbReadSettingsGroup(organizationKeys))===JSON.stringify(group),"failed group left a partial write");
  await dxdb.messages.bulkAdd([message("live"),message("removed"),message("existing")]);
  await dxdb.lifecycle.add({...reaction("existing",null),data:{reactorId:"alice",emoji:null,outboundPending:false}});
  await dbPutStrict("settings","reactions-bob",{live:{alice:"👍",other:"🔥"},missing:{bob:"❤️"},removed:{alice:"👍"}});
  await dxdb.lifecycle.add({key:deletedMessageKey("removed"),chatKey:"deleted-message-local",messageId:"removed",data:{deleted:true},updatedAt:3});
  await migrateLegacyReactions("bob");
  check((await dxdb.lifecycle.get(reaction("live").key))?.data.emoji==="👍","live reaction not migrated");
  check(!await dxdb.lifecycle.get(reaction("removed").key),"deleted reaction resurrected");
  const pending=await dbGetStrict<Record<string,unknown>>("settings","reactions-bob");
  check(pending && Object.keys(pending).join(",")==="missing","unresolved legacy parent not preserved");
  await importDexieDump(dump([message("restored"),message("removed")],[reaction("restored"),reaction("removed"),reaction("existing")]));
  check(!await dxdb.messages.get("removed"),"restore revived deleted parent");
  const restored=await dxdb.lifecycle.get(reaction("restored").key);
  check(restored?.data.emoji==="👍" && restored.data.outboundPending===false &&
    !("outboundEventId" in restored.data),"restored history retained dispatch authority");
  check((await dxdb.lifecycle.get(reaction("existing").key))?.data.emoji===null,"old backup overwrote local removal");
  check(await dxdb.outbox.count()===0,"restore reactivated network queue");
  // Actual IndexedDB restore commits before privacy observers run.
  let invalidations=0;
  const off=subscribePrivacyChanges(()=>{invalidations++;});
  const editRow:LifecycleRecord={key:"alice__bob::restored",chatKey:"alice__bob",messageId:"restored",updatedAt:5,data:{isEdited:true,editedText:"restored edit"}};
  const wrongChat:LifecycleRecord={...editRow,key:"alice__other::restored",chatKey:"alice__other"};
  // Revoke recovery after preparation, at the final admission fence.
  let checks=0;
  await rejects(()=>importDexieDump(dump([message("revoked-restore")],[]),async()=>{
    if(++checks===3)throw Error("Recovery authority changed");
  }),"revoked recovery was admitted");
  check(checks===3,"restore did not revalidate after preparation");
  check(!await dxdb.messages.get("revoked-restore"),"revoked restore wrote history");
  check(Number(invalidations)===0,"revoked restore notified committed privacy change");
  await importDexieDump(dump([],[editRow,wrongChat]));
  check(invalidations===1,"restore did not invalidate live privacy readers");
  check((await getLifecycleMap("alice__bob")).restored?.editedText==="restored edit","valid restored edit not visible");
  check(!(await getLifecycleMap("alice__other")).restored,"cross-chat restored edit exposed");
  off();
  // Restored membership must wake subscribers only after commit, once.
  const restoredPeer=onionFromPublicKey(new Uint8Array(32).fill(11));
  const contactDump={...dump([],[]),contacts:[{onion:restoredPeer,addedAt:1}]};
  const membershipEvents:string[]=[];
  const stopMembership=subscribeContactMembershipChanges(({peer,added})=>{
    if(peer===restoredPeer)membershipEvents.push(added?"added":"removed");
  });
  await rejects(()=>importDexieDump(contactDump,async()=>{throw Error("revoked restore");}),"revoked contact restore accepted");
  check(membershipEvents.join(",")===""&&!await dxdb.contacts.get(restoredPeer),"failed restore announced membership");
  await importDexieDump(contactDump);
  check(!!await dxdb.contacts.get(restoredPeer),"restored contact absent");
  check(membershipEvents.join(",")==="added","restored contact did not announce membership");
  await importDexieDump(contactDump);
  check(membershipEvents.join(",")==="added","duplicate restore reannounced existing membership");
  stopMembership();
  let restoredProtectionEvents=0;
  const stopProtection=subscribeRestoredHistoryProtection(()=>{restoredProtectionEvents++;});
  const protection:LifecycleRecord={key:"history-protection::local::"+restoredPeer,
    chatKey:"history-protection-local",messageId:restoredPeer,updatedAt:12,data:{enabled:true,updatedAt:12}};
  const protectionDump=dump([],[protection]);
  await rejects(()=>importDexieDump(protectionDump,async()=>{throw Error("revoked restore");}),"revoked protection restore accepted");
  check(Number(restoredProtectionEvents)===0&&!await dxdb.lifecycle.get(protection.key),"failed restore woke history publication");
  await importDexieDump(protectionDump);
  check((await dxdb.lifecycle.get(protection.key))?.data.enabled===true,"local protection not restored");
  check(Number(restoredProtectionEvents)===1,"restored protection did not wake publication");
  await importDexieDump(protectionDump);
  check(Number(restoredProtectionEvents)===1,"duplicate restore woke unchanged protection");
  stopProtection();
  const archive=await exportDexieDump();
  check(archive.lifecycle.some(row=>row.key===reaction("restored").key),"portable export lost restored reaction");
  check(!archive.messages.some(row=>row.id==="removed"),"portable export included deleted content");
  await rejects(()=>importDexieDump(dump([message("must-not-commit")],[{
    key:deletedMessageKey("live"),chatKey:"ordinary",messageId:"live",data:{},updatedAt:4,
  }])),"disguised marker passed import");
  check(!await dxdb.messages.get("must-not-commit"),"invalid archive partly committed");
  await dxdb.lifecycle.put({key:deletedMessageKey("live"),chatKey:"ordinary",messageId:"live",data:{},updatedAt:4});
  await rejects(()=>exportDexieDump(),"disguised local marker was exported");
  // Real IndexedDB rollback on a failing multi-table transaction.
  await rejects(()=>dxdb.transaction("rw",[dxdb.messages,dxdb.lifecycle],async()=>{
    await dxdb.messages.add(message("rollback"));
    await dxdb.lifecycle.add(reaction("existing"));
  }),"duplicate key failed to abort actual transaction");
  check(!await dxdb.messages.get("rollback"),"transaction rollback left a partial message");
  dxdb.close();
}
void run().then(()=>fetch("/result",{method:"POST",body:JSON.stringify({ok:true})}))
  .catch(error=>fetch("/result",{method:"POST",body:JSON.stringify({ok:false,error:String(error)})}));
