import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { assertFails, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import * as firestore from "firebase/firestore";
import { currentPeriod, deadlineWarnings } from "../public/equipment/execution-model.js";
import { encodeActivities } from "../public/equipment/activity-codec.js";
import { equipmentStore } from "../public/equipment/firestore-store.js";

const { doc, setDoc, updateDoc, getDoc, deleteDoc, serverTimestamp, writeBatch, disableNetwork, enableNetwork } = firestore;
const projectId = "demo-elab-equip-rules";
const operator = "equip-op";
let env;
const legacy = { name: "Miernik", month: "11", type: "Sprawdzenie", doneDate: "2026-10-04", timestamp: 1 };
const device = { name: "Miernik", number: "", notes: "", status: "active", verified: false, mergedInto: "", nextActivity: 2, registry: 0, revision: 1, activities: encodeActivities([{id:"a1",kind:"Sprawdzenie",label:"",active:true}]) };
const activity = { device: "r1", activity: "a1", kind: "Sprawdzenie", label: "", active: true, revision: 1 };
const op = () => env.authenticatedContext(operator).firestore();
const setMode = (mode, allowDeviceDelete = true) => env.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), "equipmentState", "cutover"), { mode, allowDeviceDelete }));
const engine = db => equipmentStore({ db, firestore, userId: () => operator, canWrite: () => true, canDelete: () => true });
const entry = (month, deviceId = "r1") => ({ id: randomUUID(), deviceId, activityId: "a1", month });
const termRow = id => ({ device: "r1", activity: "a1", slots: { "11": id }, position:1 });

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules: await readFile(new URL("../firestore.rules", import.meta.url), "utf8") } });
});
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await Promise.all([setDoc(doc(db,"app_users",operator),{active:true,role:"operator"}),
      setDoc(doc(db,"app_users","disabled"),{active:false,role:"admin"}),
      setDoc(doc(db,"wzorcowanie","old"),legacy),
      setDoc(doc(db,"equipmentDevices","r1"),device),
      setDoc(doc(db,"equipmentState","registry"),{revision:0,device:""}),
      setDoc(doc(db,"equipmentLinks","old"),{device:"r1",activity:"a1",revision:1}),
    ]);
  });
});
after(async () => { await env?.cleanup(); });

test("cutover freezes the legacy collection during preparation, active use and rollback, with protected configuration", async () => {
  const db = op();
  const old = doc(db,"wzorcowanie","old");
  await updateDoc(old,{doneDate:null});
  for (const mode of ["preparing","active","paused"]) {
    await setMode(mode);
    await assertFails(updateDoc(old,{doneDate:"2026-10-05"}));
    await assertFails(deleteDoc(old));
    await assertFails(setDoc(doc(db,"wzorcowanie","new"),legacy));
    assert.equal((await getDoc(old)).data().doneDate,null);
    await assertFails(updateDoc(doc(db,"equipmentState","cutover"),{mode:"legacy"}));
  }
  await assertFails(updateDoc(doc(db,"equipmentDevices","r1"),{revision:2,name:"Zmiana"}));
});

test("all new paths require active authorized users and registry records cannot be erased or malformed", async () => {
  await setMode("active");
  const db = op();
  for (const untrusted of [env.unauthenticatedContext().firestore(),env.authenticatedContext("disabled").firestore()]) {
    for (const path of ["equipmentState/cutover","equipmentDevices/r1","equipmentActivities/r1:a1","equipmentLinks/old",
      "equipmentYears/2026","equipmentYears/2026/versions/whatever","equipmentYears/2026/versions/whatever/rows/r1:a1",
      "equipmentYears/2026/results/one","equipmentHistory/one"]) await assertFails(getDoc(doc(untrusted,path)));
  }
  const card = doc(db,"equipmentDevices","r1");
  await assertFails(updateDoc(card,{name:"Zapis bez rewizji"}));
  await assertFails(updateDoc(card,{revision:2,number:"x".repeat(81)}));
  await assertFails(updateDoc(card,{revision:2,foreignField:true}));
  await assertFails(updateDoc(card,{revision:2,status:"withdrawn",mergedInto:"r1"}));
  await assertFails(updateDoc(card,{revision:2,status:"withdrawn",mergedInto:"brak"}));
  await assertFails(deleteDoc(card));
  await assertFails(setDoc(doc(db,"equipmentActivities","r2:a1"),{...activity,device:"r2"}));
  await assertFails(updateDoc(doc(db,"equipmentActivities","r1:a1"),{revision:2,activity:"a2"}));
  await assertFails(deleteDoc(doc(db,"equipmentActivities","r1:a1")));
  await assertFails(setDoc(doc(db,"equipmentLinks","not-source"),{device:"r1",activity:"a1",revision:1}));
  await assertFails(deleteDoc(doc(db,"equipmentLinks","old")));
  const api = engine(db);
  const before = (await api.loadRegistry()).state.equipment.r1;
  const updated = await api.saveDevice({...before,number:"I-1",nextActivity:3,
    activities:[...before.activities,{id:"a2",kind:"Konserwacja",label:"",active:true}]},before);
  await api.linkSource("old","r1","a2",1);
  assert.equal(updated.state.equipment.r1.activities.length,2);
  await assert.rejects(api.saveDevice({...before,name:"Stary zapis"},before), /zmieniły/);
});

test("legacy merged records keep their source identity while new merges and logical removal are rejected", async () => {
  await setMode("active");
  const db = op(), api = engine(db);
  const split = await api.splitSource({ id:"old", name:legacy.name, type:legacy.type },1);
  const newId = split.state.mapping.assignments.old.groupId;
  assert.notEqual(newId,"r1");
  assert.deepEqual((await getDoc(doc(db,"wzorcowanie","old"))).data(),legacy);
  const current = split.state.equipment[newId];
  await assert.rejects(api.mergeDevices(current,split.state.equipment.r1));
  await assert.rejects(api.saveDevice({...current,status:"withdrawn"},current));
  await env.withSecurityRulesDisabled(context => updateDoc(doc(context.firestore(),"equipmentDevices",newId),{status:"withdrawn",mergedInto:"r1"}));
  const merged = await api.loadRegistry();
  await assert.rejects(api.deleteDevice(merged.state.equipment[newId],randomUUID()));
  await assert.rejects(api.saveDevice({...merged.state.equipment[newId],status:"active",mergedInto:""},merged.state.equipment[newId]));
  assert.equal(merged.state.equipment[newId].status,"withdrawn");
  assert.equal(merged.state.equipment[newId].mergedInto,"r1");
  assert.equal(merged.state.mapping.assignments.old.groupId,"r1");
  assert.equal((await getDoc(doc(db,"equipmentLinks","old"))).data().device,newId);
  assert.deepEqual((await getDoc(doc(db,"wzorcowanie","old"))).data(),legacy);
});

test("explicit device deletion is atomic, cancels outstanding terms and preserves independent history", async () => {
  await setMode("active");
  const db = op(), api = engine(db), another = engine(op());
  const source = (await api.loadRegistry()).state.equipment.r1;
  const link = doc(db,"equipmentLinks","old");
  const sourceLink = (await getDoc(link)).data();
  assert.equal(await api.hasPendingTerms("r1"),false);
  const plan = await api.savePlan(2026,0,{action:"approve",entries:[entry(10),entry(11)]},randomUUID());
  assert.equal(await api.hasPendingTerms("r1"),true);
  const first = plan.state.approved.entries.find(row=>row.month===10);
  const done = await api.savePlan(2026,plan.revision,{action:"complete",entryId:first.id,doneDate:"2026-10-04"},randomUUID());
  await api.savePlan(2027,0,{action:"draft",entries:[entry(12)]},randomUUID());
  assert.equal(await api.hasPendingTerms("r2"),false);
  const before = await api.historyPage({year:2026});
  const header = doc(db,"equipmentYears","2026");
  const card = doc(db,"equipmentDevices","r1");
  const rawBefore = (await getDoc(header)).data();
  await assertFails(deleteDoc(card));
  assert.equal((await getDoc(card)).exists(),true);
  const registryBefore = (await getDoc(doc(db,"equipmentState","registry"))).data();
  const interrupted = equipmentStore({db, userId:()=>operator, canWrite:()=>true, canDelete:()=>true, firestore:{ ...firestore,
    runTransaction(client, callback) {
      return firestore.runTransaction(client, async transaction => {
        await callback(transaction);
        throw new Error("Przerwano przed zatwierdzeniem");
      });
    },
  }});
  await assert.rejects(interrupted.deleteDevice(source), /Przerwano/);
  assert.equal((await getDoc(card)).exists(),true);
  assert.deepEqual((await getDoc(doc(db,"equipmentState","registry"))).data(),registryBefore);

  const edited = (await another.saveDevice({...source,notes:"Równoległa edycja"},source)).state.equipment.r1;
  await assert.rejects(api.deleteDevice(source), /zmieniły/);
  const race = await Promise.allSettled([api.deleteDevice(edited),another.deleteDevice(edited)]);
  assert.equal(race.filter(item=>item.status==="fulfilled").length,1);
  assert.equal((await getDoc(card)).exists(),false);
  const fresh = (await another.loadRegistry()).state;
  assert.equal(Object.hasOwn(fresh.mapping.assignments,"old"),false);
  assert.equal(Object.hasOwn(fresh.equipment,"r1"),false);
  assert.deepEqual((await getDoc(link)).data(),sourceLink);
  assert.deepEqual((await getDoc(header)).data(),rawBefore);
  assert.deepEqual(await api.historyPage({year:2026}),before);
  const result = (await api.loadPlan(2026,true)).state.approved.entries;
  assert.equal(result.length,1);
  assert.equal(result[0].id,first.id);
  assert.equal(result[0].doneDate,"2026-10-04");
  assert.equal(result[0].deviceName,source.name);
  assert.deepEqual((await api.loadPlan(2027)).state.draft.entries,[]);
  assert.equal(await api.hasPendingTerms("r1"),false);
  await assert.rejects(another.savePlan(2026,done.revision,{
    action:"complete",entryId:plan.state.approved.entries.find(row=>row.month===11).id,doneDate:"2026-10-04",
  },randomUUID()));
  await assert.rejects(another.savePlan(2028,0,{action:"approve",entries:[entry(11)]},randomUUID()));
  await assert.rejects(another.saveDevice({...source},undefined));
  const newId = await another.createDevice(source);
  assert.equal((await getDoc(doc(db,"equipmentDevices",newId))).data().name,source.name);
  assert.equal((await getDoc(card)).exists(),false);
  const revised = await api.savePlan(2026,done.revision,{
    action:"approve", entries:[...result,{...entry(12,newId)}],
  },randomUUID());
  assert.equal(revised.state.approved.entries.find(row=>row.id===first.id).doneDate,"2026-10-04");
  assert.equal(revised.state.approved.entries.find(row=>row.month===12).deviceId,newId);
});

test("deletion and a racing completion preserve any committed execution", async () => {
  await setMode("active");
  const db=op(), a=engine(db), b=engine(op());
  const device=(await a.loadRegistry()).state.equipment.r1;
  const plan=await a.savePlan(2026,0,{action:"approve",entries:[entry(10)]},randomUUID());
  const term=plan.state.approved.entries[0];
  const race=await Promise.allSettled([
    a.deleteDevice(device),
    b.savePlan(2026,plan.revision,{action:"complete",entryId:term.id,doneDate:"2026-10-02"},randomUUID()),
  ]);
  assert.equal(race[0].status,"fulfilled");
  assert.equal((await getDoc(doc(db,"equipmentDevices","r1"))).exists(),false);
  const history=(await a.historyPage({year:2026})).entries;
  const remaining=(await a.loadPlan(2026,true)).state.approved.entries;
  assert.equal(remaining.length,history.length);
  if (history.length) {
    assert.equal(remaining[0].doneDate,"2026-10-02");
    assert.equal(remaining[0].deviceName,device.name);
  }
  if (race[1].status==="fulfilled") assert.equal(history.length,1);
});

test("the revision gives competing creates distinct IDs and cannot be rolled back or reused", async () => {
  await setMode("active");
  const db=op(), a=engine(db), b=engine(op());
  const value={name:"Wspólna nazwa",number:"",notes:"",status:"active",verified:true,mergedInto:"",activities:[]};
  const ids=await Promise.all([a.createDevice(value),b.createDevice(value)]);
  assert.deepEqual(ids.toSorted(),["eqr-1","eqr-2"]);
  assert.equal((await a.loadRegistry()).revision,2);
  const saved=(await a.loadRegistry()).state.equipment[ids[0]];
  await a.deleteDevice(saved);
  const clock=doc(db,"equipmentState","registry");
  assert.equal((await getDoc(clock)).data().revision,3);
  await assertFails(deleteDoc(clock));
  await assertFails(updateDoc(clock,{revision:1,device:ids[0]}));
  await assertFails(updateDoc(clock,{revision:5,device:ids[0]}));
  for (const [id,next] of [[ids[0],4],[ids[0],1],["eq-"+randomUUID(),4],["eqr-04",4],["r1",4]]) {
    const batch=writeBatch(db);
    batch.set(doc(db,"equipmentDevices",id),{
      name:value.name,number:"",notes:"",status:"active",verified:true,mergedInto:"",activities:"",
      revision:1, registry:next,nextActivity:1,
    });
    batch.update(clock,{revision:next,device:id});
    await assertFails(batch.commit());
  }
  assert.equal((await getDoc(doc(db,"equipmentDevices",ids[0]))).exists(),false);
  assert.equal(await a.createDevice(value),"eqr-4");
});

test("emergency mode keeps history readable and prevents deletion by cached clients", async () => {
  await setMode("active",false);
  const db=op(), api=engine(db);
  const current=(await api.loadRegistry()).state.equipment.r1;
  await assert.rejects(api.deleteDevice(current));
  await assertFails(updateDoc(doc(db,"equipmentState","cutover"),{allowDeviceDelete:true}));
  const id=await api.createDevice({name:"Tryb awaryjny",number:"I-42",notes:"",status:"active",verified:true,mergedInto:"",
    activities:[{id:"a1",kind:"Sprawdzenie",label:"NH4",active:true}]});
  const term=await api.savePlan(2026,0,{action:"approve",entries:[entry(10,id)]},randomUUID());
  await api.savePlan(2026,term.revision,{action:"complete",entryId:term.state.approved.entries[0].id,doneDate:"2025-12-05"},randomUUID());
  await setMode("active",true);
  await api.deleteDevice((await api.loadRegistry()).state.equipment[id]);
  await setMode("active",false);
  const restored=(await api.loadPlan(2026,true)).state.approved.entries[0];
  assert.equal(restored.deviceName,"Tryb awaryjny");
  assert.equal(restored.number,"I-42");
  assert.equal(restored.label,"NH4");
  assert.equal(restored.doneDate,"2025-12-05");
  await assert.rejects(api.deleteDevice(current));
});

test("selective recovery from an older copy keeps the registry revision above deleted IDs", async () => {
  await setMode("active");
  const db = op(), api = engine(db);
  const value = { name:"Urządzenie", number:"", notes:"", status:"active", verified:true, mergedInto:"", activities:[] };
  const id = await api.createDevice(value);
  const previous = (await api.loadRegistry()).state.equipment.r1;
  await api.saveDevice({ ...previous, name:"Błędna nazwa do odtworzenia" },previous);
  await api.deleteDevice((await api.loadRegistry()).state.equipment[id]);
  const clock = doc(db,"equipmentState","registry");
  const revision = (await getDoc(clock)).data().revision;
  assert.equal(revision,3);
  await setMode("paused",false);
  await assert.rejects(api.createDevice(value));
  await env.withSecurityRulesDisabled(context =>
    updateDoc(doc(context.firestore(),"equipmentDevices","r1"),{name:previous.name}));
  await setMode("active",false);
  assert.equal((await getDoc(clock)).data().revision,revision);
  assert.equal((await api.loadRegistry()).state.equipment.r1.name,previous.name);
  assert.equal(await api.createDevice(value),"eqr-4");
  assert.equal((await getDoc(doc(db,"equipmentDevices",id))).exists(),false);
});

test("an unavailable registry read does not turn pending terms into cancellations", async () => {
  await setMode("active");
  const db=op(), api=engine(db);
  await api.savePlan(2026,0,{action:"approve",entries:[entry(10)]},randomUUID());
  await disableNetwork(db);
  const offline=engine(db);
  try {
    await assert.rejects(offline.loadPlan(2026),/offline|server|internet/i);
  } finally {
    await enableNetwork(db);
  }
  assert.equal((await offline.loadPlan(2026)).state.approved.entries.length,1);
  const noPermission=engine(env.unauthenticatedContext().firestore());
  await assert.rejects(noPermission.loadPlan(2026),/permission/i);
});

test("remote deletion refreshes two warmed readers while preserving executions, warnings and copy", async () => {
  await setMode("active");
  const reader = engine(op()), db = op(), execution = engine(db), writer = engine(op());
  const original = (await reader.loadRegistry()).state.equipment.r1;
  const retained = await writer.createDevice({ ...original, name: "Ważne urządzenie" });
  const plan = await writer.savePlan(2026, 0, { action: "approve", entries: [
    entry(9), entry(10), entry(11, retained),
  ] }, randomUUID());
  const done = plan.state.approved.entries.find(term => term.month === 9);
  const saved = await writer.savePlan(2026, plan.revision, {
    action: "complete", entryId: done.id, doneDate: "2026-09-05", doneNotes: "Zachowany wpis",
  }, randomUUID());
  execution.setHeaders([[2026, (await getDoc(doc(db, "equipmentYears", "2026"))).data()]]);
  const before = await reader.loadPlan(2026, true);
  assert.equal(before.state.approved.entries.length, 3);
  assert.equal((await execution.loadExecution())[0].entries.length, 3);
  await writer.deleteDevice(original);
  const [annual, activity] = await Promise.all([reader.loadPlan(2026, true), execution.loadExecution(true)]);
  assert.equal(annual.revision, saved.revision);
  assert.ok(annual.registryRevision > before.registryRevision);
  for (const entries of [annual.state.approved.entries, activity[0].entries]) {
    assert.deepEqual(entries.map(term => term.month).sort((a, b) => a - b), [9, 11]);
    const history = entries.find(term => term.id === done.id);
    assert.equal(history.deviceName, original.name);
    assert.equal(history.doneDate, "2026-09-05");
    assert.equal(history.doneNotes, "Zachowany wpis");
  }
  assert.deepEqual(deadlineWarnings(activity, { year: 2026, month: 12 }).overdue.map(term => term.deviceId), [retained]);
  const selectedIds = annual.state.approved.entries.filter(term => term.deviceId === retained).map(term => term.id);
  const command = { action: "copy", sourceYear: 2026, sourceRevision: annual.revision, selectedIds };
  await assert.rejects(reader.savePlan(2027, 0, { ...command, registryRevision: before.registryRevision }, randomUUID()), /zmieniły/);
  await assert.rejects(reader.savePlan(2027, 0, { ...command, selectedIds: [done.id], registryRevision: annual.registryRevision }, randomUUID()), /niedostępna/);
  const copied = await reader.savePlan(2027, 0, { ...command, registryRevision: annual.registryRevision }, randomUUID());
  assert.deepEqual(copied.state.draft.entries.map(term => term.deviceId), [retained]);
  assert.equal((await getDoc(doc(db, "equipmentYears", "2026"))).data().revision, saved.revision);
});

test("registry subscriber follows a remote deletion and rejects an incomplete or offline refresh", { timeout: 12000 }, async () => {
  await setMode("active");
  const db = op(), writer = engine(op());
  const reader = engine(db);
  const card = (await writer.loadRegistry()).state.equipment.r1;
  await writer.savePlan(2026, 0, { action: "approve", entries: [entry(11)] }, randomUUID());
  const original = await reader.loadPlan(2026);
  let settle;
  let reject;
  const removed = new Promise((resolve, failure) => { settle = resolve; reject = failure; });
  removed.catch(() => {});
  const displayed = [];
  let subscribed;
  const started = new Promise(resolve => { subscribed = resolve; });
  const stop = reader.watchRegistry(value => {
    displayed.push(Object.hasOwn(value.state.equipment, card.id));
    if (displayed.at(-1)) subscribed();
    else settle(value);
  }, reject);
  let offline = false;
  try {
    await started;
    await disableNetwork(db);
    offline = true;
    await assert.rejects(reader.loadPlan(2026), /offline|server|internet/i);
    assert.ok(displayed.every(Boolean));
    await enableNetwork(db);
    offline = false;
    // Use a separate reader without an already refreshed subscription.
    let incomplete = false;
    const isolated = equipmentStore({ db: op(), userId: () => operator, canWrite: () => true, firestore: {
      ...firestore,
      getDocsFromServer(reference) {
        if (incomplete && reference.path === "equipmentDevices") {
          return Promise.resolve({ docs: [], metadata: { fromCache: true, hasPendingWrites: false } });
        }
        return firestore.getDocsFromServer(reference);
      },
    } });
    await isolated.loadPlan(2026);
    await writer.createDevice({ ...card, name: "Dodatkowe urządzenie" });
    incomplete = true;
    await assert.rejects(isolated.loadPlan(2026), /zmieniły/);
    assert.ok(displayed.every(Boolean));
    incomplete = false;
    assert.deepEqual((await isolated.loadPlan(2026)).state.approved.entries, original.state.approved.entries);
    await writer.deleteDevice(card);
    await removed;
    assert.equal(displayed.at(-1), false);
    assert.deepEqual((await reader.loadPlan(2026)).state.approved.entries, []);
  } finally {
    stop();
    if (offline) await enableNetwork(db);
    await db.terminate();
  }
});

test("registry devices are independent from planning, execution, copying and year rollover", async () => {
  await setMode("active");
  const db = op(), api = engine(db);
  const unplanned = await api.createDevice({ name: "Samodzielna karta", number: "", notes: "", status: "active", verified: true, activities: [] });
  const original = (await api.loadRegistry()).state.equipment.r1;
  const kinds = ["Sprawdzenie","Wzorcowanie","Kalibracja","Konserwacja"];
  const activities = kinds.map((kind, index) => ({ id: "a"+(index+1), kind, label: "", active: true }));
  await api.saveDevice({ ...original, activities }, original);
  const registryPaths = ["equipmentDevices/r1","equipmentDevices/"+unplanned,"equipmentState/registry","equipmentLinks/old"];
  const registryState = async () => Promise.all(registryPaths.map(async path => (await getDoc(doc(db,path))).data()));
  const unchanged = await registryState();
  assert.equal(unchanged[1].status,"active");

  const first = await api.savePlan(2026,0,{action:"approve",entries:[entry(11)]},randomUUID());
  const emptyDraft = await api.savePlan(2026,first.revision,{action:"draft",entries:[]},randomUUID());
  const emptyPlan = await api.savePlan(2026,emptyDraft.revision,{action:"approve",entries:[]},randomUUID());
  assert.deepEqual(emptyPlan.state.approved.entries,[]);
  assert.deepEqual(await registryState(),unchanged);

  const planned = await api.savePlan(2026,emptyPlan.revision,{
    action:"approve",entries:activities.map(activity => ({ ...entry(12), activityId:activity.id })),
  },randomUUID());
  let current = planned;
  for (const term of planned.state.approved.entries) {
    current = await api.savePlan(2026,current.revision,{action:"complete",entryId:term.id,doneDate:"2026-11-14"},randomUUID());
    assert.deepEqual(await registryState(),unchanged);
  }
  const undoTerm = current.state.approved.entries[0];
  current = await api.savePlan(2026,current.revision,{action:"undo",entryId:undoTerm.id},randomUUID());
  assert.deepEqual(await registryState(),unchanged);
  current = await api.savePlan(2026,current.revision,{action:"complete",entryId:undoTerm.id,doneDate:"2026-11-14"},randomUUID());
  current = await api.savePlan(2026,current.revision,{action:"correct",entryId:undoTerm.id,doneDate:"2026-11-14",doneNotes:"Korekta"},randomUUID());
  assert.deepEqual(await registryState(),unchanged);
  const source = current.state.approved.entries;
  assert.ok(source.every(term => term.doneDate === "2026-11-14"));
  const headerDoc = await getDoc(doc(db,"equipmentYears","2026"));
  api.setHeaders([[2026,headerDoc.data()]]);
  const nextPeriod = currentPeriod(new Date("2026-12-31T23:30:00Z"));
  assert.deepEqual(nextPeriod,{year:2027,month:1});
  assert.equal(deadlineWarnings(await api.loadExecution(),nextPeriod).overdue.length,0);
  assert.equal((await api.loadPlan(nextPeriod.year)).revision,0);
  assert.deepEqual(await registryState(),unchanged);

  const registry = await api.loadRegistry();
  const copied = await api.savePlan(2027,0,{
    action:"copy",sourceYear:2026,sourceRevision:current.revision,registryRevision:registry.revision,selectedIds:source.map(term=>term.id),
  },randomUUID());
  assert.equal(copied.state.draft.entries.length,4);
  assert.ok(copied.state.draft.entries.every(term => !term.doneDate));
  const edited = await api.savePlan(2027,copied.revision,{action:"approve",entries:copied.state.draft.entries.slice(1)},randomUUID());
  const final = await api.savePlan(2027,edited.revision,{action:"approve",entries:[]},randomUUID());
  assert.deepEqual(final.state.approved.entries,[]);
  assert.deepEqual((await api.loadPlan(2026)).state.approved.entries,source);
  assert.deepEqual(await registryState(),unchanged);
  assert.equal((await api.loadRegistry()).state.equipment[unplanned].status,"active");
});

test("reading completed terms without a registry card uses immutable matching event labels", async () => {
  await setMode("active");
  const year = 2025;
  const device = "r99", activity = "a1", term = randomUUID(), eventId = randomUUID(), version = randomUUID();
  const id = device+":"+activity+":"+term;
  const result = { device, activity, term, month:"10", date:"2025-10-03", notes:"Pierwotne wykonanie", revision:1, event:eventId };
  const label = { deviceName:"Urządzenie historyczne", number:"I-99", kind:"Sprawdzenie", label:"Fe" };
  const mismatched = { ...result, device:"r98", term:randomUUID(), month:"11", date:"2025-11-20" };
  const mismatchedId = mismatched.device+":"+activity+":"+mismatched.term;
  const header = { revision:2, published:version, draft:"", last:eventId, action:"execute", slot:id };
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await Promise.all([
      setDoc(doc(db,"equipmentYears",String(year)),header),
      setDoc(doc(db,"equipmentYears",String(year),"versions",version,"rows",device+":"+activity),{device,activity,slots:{"10":term},position:1}),
      setDoc(doc(db,"equipmentYears",String(year),"results",id),result),
      setDoc(doc(db,"equipmentYears",String(year),"results",mismatchedId),mismatched),
      setDoc(doc(db,"equipmentHistory",eventId),{
        ...result, year:String(year), key:id, action:"complete", at:serverTimestamp(),
        name:label.deviceName, number:label.number, kind:label.kind, label:label.label, beforeDate:"", beforeNotes:"",
      }),
    ]);
  });
  const api = engine(op());
  const equipment = (await api.loadRegistry()).state.equipment;
  assert.equal(Object.hasOwn(equipment,device),false);
  api.setHeaders([[year,header]]);
  const expected = { id, deviceId:device, activityId:activity, month:10, doneDate:result.date, doneNotes:result.notes, ...label };
  for (const entries of [(await api.loadPlan(year,true)).state.approved.entries,(await api.loadExecution(true))[0].entries]) {
    assert.deepEqual(entries.find(row=>row.id===id),expected);
    const fallback = entries.find(row=>row.id===mismatchedId);
    assert.equal(fallback.doneDate,mismatched.date);
    assert.equal(fallback.deviceName,undefined);
  }
  assert.equal((await api.loadPlan(year)).state.approved.entries.find(row=>row.id===id).deviceName,undefined);
});

test("a staged version is private to publication, validated per row, and cannot change after sealing", async () => {
  await setMode("active");
  const db = op(), api = engine(db);
  const id = randomUUID();
  const version = doc(db,"equipmentYears","2026","versions",id);
  await setDoc(version,{author:operator,base:0,mode:"draft",sourceYear:"",sourceVersion:"",sourceRevision:0,priorPublished:"",priorDraft:"",registry:0,total:2,written:0,lastRow:"",state:"open",createdAt:serverTimestamp()});
  const row = doc(db,"equipmentYears","2026","versions",id,"rows","r1:a1");
  const token = randomUUID();
  await assertFails(setDoc(row,{...termRow(token),slots:{"13":token}}));
  await assertFails(setDoc(row,{...termRow(token),slots:{"11":token,"12":token}}));
  await assertFails(setDoc(doc(db,"equipmentYears","2026","versions",id,"rows","r1:a2"),{...termRow(token),activity:"a2"}));
  await assertFails(setDoc(row,termRow(token)));
  await assertFails(updateDoc(version,{written:1,lastRow:"r1:a1"}));
  const batch = writeBatch(db);
  batch.set(row,termRow(token));
  batch.update(version,{written:1,lastRow:"r1:a1"});
  await batch.commit();
  const premature = writeBatch(db);
  premature.update(version,{state:"sealed",sealedAt:serverTimestamp()});
  premature.set(doc(db,"equipmentYears","2026"),{revision:1,published:"",draft:id,last:id,slot:"",action:"draft"});
  await assertFails(premature.commit());
  assert.equal((await api.loadPlan(2026)).revision,0);
  await assertFails(updateDoc(version,{state:"sealed",sealedAt:serverTimestamp()}));
  await assertFails(setDoc(doc(db,"equipmentYears","2026"),{revision:1,published:id,draft:"",last:id,slot:"",action:"approve"}));
  const approved = await api.savePlan(2026,0,{action:"approve",entries:[entry(11)]},randomUUID());
  assert.equal(approved.state.approved.entries.length,1);
  const header = (await getDoc(doc(db,"equipmentYears","2026"))).data();
  const immutable = doc(db,"equipmentYears","2026","versions",header.published,"rows","r1:a1");
  await assertFails(updateDoc(immutable,{"slots.11":randomUUID()}));
  await assertFails(deleteDoc(immutable));
  await assertFails(deleteDoc(doc(db,"equipmentYears","2026")));
  await assert.rejects(api.savePlan(2026,0,{action:"approve",entries:[]},randomUUID()), /zmieniły/);
});

test("execution, correction and undo update three documents atomically and keep immutable history", async () => {
  await setMode("active");
  const db = op(), api = engine(db);
  const approved = await api.savePlan(2026,0,{action:"approve",entries:[entry(11)]},randomUUID());
  const id = approved.state.approved.entries[0].id;
  const first = randomUUID();
  const done = await api.savePlan(2026,1,{action:"complete",entryId:id,doneDate:"2026-10-03",doneNotes:"Pierwszy"},first);
  assert.equal(done.state.approved.entries[0].doneNotes,"Pierwszy");
  const result = doc(db,"equipmentYears","2026","results",id);
  const history = doc(db,"equipmentHistory",first);
  await assertFails(updateDoc(result,{date:"2026-10-05",revision:2,event:randomUUID()}));
  await assertFails(deleteDoc(result));
  await assertFails(updateDoc(history,{notes:"Nadpisano"}));
  await assertFails(deleteDoc(history));
  await assertFails(setDoc(doc(db,"equipmentHistory",randomUUID()),(await getDoc(history)).data()));
  await assert.rejects(api.savePlan(2026,1,{action:"approve",entries:[]},randomUUID()), /zmieniły/);
  await assert.rejects(api.savePlan(2026,2,{action:"approve",entries:[]},randomUUID()), /musi pozostać/);
  const corrected = await api.savePlan(2026,2,{action:"correct",entryId:id,doneDate:"2026-11-04",doneNotes:"Korekta"},randomUUID());
  const undone = await api.savePlan(2026,corrected.revision,{action:"undo",entryId:id},randomUUID());
  assert.equal(undone.state.approved.entries[0].doneDate,null);
  assert.equal(undone.state.approved.entries[0].month,11);
  const page = await api.historyPage({ year:2026 });
  assert.deepEqual(page.entries.map(row=>row.action),["undo","correct","complete"]);
  assert.equal(page.entries[0].before.notes,"Korekta");
  assert.equal((await api.historyPage({year:2027})).entries.length,0);
  await setMode("paused");
  await assertFails(updateDoc(doc(db,"wzorcowanie","old"),{doneDate:null}));
  await assert.rejects(api.savePlan(2026,undone.revision,{action:"complete",entryId:id,doneDate:"2026-11-04"},randomUUID()));
  assert.deepEqual((await api.historyPage({year:2026})).entries,page.entries);
});

test("copy and execution revisions serialize concurrent clients without overwriting a plan or carrying execution into a new year", async () => {
  await setMode("active");
  const a = engine(op()), b = engine(op());
  const approved = await a.savePlan(2026,0,{action:"approve",entries:[entry(11)]},randomUUID());
  const id = approved.state.approved.entries[0].id;
  const done = await a.savePlan(2026,1,{action:"complete",entryId:id,doneDate:"2026-11-04"},randomUUID());
  const registry = await a.loadRegistry();
  const command = {action:"copy",sourceYear:2026,sourceRevision:done.revision,registryRevision:registry.revision,selectedIds:[id]};
  const race = await Promise.allSettled([a.savePlan(2027,0,command,randomUUID()),b.savePlan(2027,0,command,randomUUID())]);
  assert.equal(race.filter(row=>row.status==="fulfilled").length,1);
  const target = await b.loadPlan(2027);
  assert.equal(target.revision,1);
  assert.equal(target.state.approved,null);
  assert.equal(target.state.draft.entries[0].doneDate,null);
  assert.notEqual(target.state.draft.entries[0].id,id);
  assert.equal((await a.loadPlan(2026)).state.approved.entries[0].doneDate,"2026-11-04");
});

test("large card edits have a fixed write set and never truncate a stable activity ID", async () => {
  await setMode("active");
  const api = engine(op()), other = engine(op());
  const registry = await api.loadRegistry();
  const source = registry.state.equipment.r1;
  const kinds = Array.from({ length: 99 }, (_, index) =>
    ({ id: "a" + (index + 2), kind: "Kontrola " + index, label: "Opis · A", active: index % 2 === 0 }));
  const plan = await api.saveDevice({ ...source, activities: [...source.activities, ...kinds] }, source);
  const full = plan.state.equipment.r1;
  assert.equal(full.activities.length, 100);
  assert.equal(full.activities.at(-1).id, "a100");
  const updated = (await api.saveDevice({...full, notes:"Pojemność karty"},full)).state.equipment.r1;
  await assert.rejects(other.saveDevice({ ...full, name: "Stare dane" }, full), /zmieniły/);
  await assert.rejects(api.saveDevice({ ...updated, activities: updated.activities.slice(0, 15) }, updated));
  assert.equal((await api.loadRegistry()).state.equipment.r1.activities.at(-1).id, "a100");
});

test("staging keeps a withdrawn planned activity when the same ID belongs to the older draft", async () => {
  await setMode("active");
  const api = engine(op());
  const approved = await api.savePlan(2026,0,{action:"approve",entries:[entry(11)]},randomUUID());
  const planned = await api.savePlan(2026,1,{action:"draft",entries:[...approved.state.approved.entries, entry(12)]},randomUUID());
  await env.withSecurityRulesDisabled(context => updateDoc(doc(context.firestore(),"equipmentDevices","r1"),{status:"withdrawn"}));
  const summarized = await api.savePlan(2026,2,{action:"approve",entries:planned.state.draft.entries},randomUUID());
  assert.deepEqual(summarized.state.approved.entries.map(row=>row.month).sort(),[11,12]);
});

test("capture of registry revision covers edits during copy and rejects an unbound revision advance", async () => {
  await setMode("active");
  const db=op(), api=engine(db);
  const original = await api.savePlan(2026,0,{action:"approve",entries:[entry(11)]},randomUUID());
  const registry = await api.loadRegistry();
  await assertFails(updateDoc(doc(db,"equipmentState","registry"),{revision:1,device:"r1"}));
  const card = registry.state.equipment.r1;
  await api.deleteDevice(card);
  await assert.rejects(api.savePlan(2027,0,{
    action:"copy",sourceYear:2026,sourceRevision:original.revision,
    registryRevision:registry.revision,selectedIds:[original.state.approved.entries[0].id],
  },randomUUID()), /zmieniły/);
  assert.equal((await api.loadPlan(2027)).revision,0);
});


test("copy cannot seal after a separate client edits the registry during staging", async () => {
  await setMode("active");
  const db = op(), api = engine(db), other = engine(op());
  const source = await api.savePlan(2026,0,{action:"approve",entries:[entry(11)]},randomUUID());
  const registration = await api.loadRegistry();
  const card = registration.state.equipment.r1;
  let changed = false;
  const copying = equipmentStore({
    db, userId: () => operator, canWrite: () => true,
    firestore: { ...firestore, writeBatch(...args) {
      const batch = firestore.writeBatch(...args);
      const commit = batch.commit.bind(batch);
      batch.commit = async () => {
        await commit();
        if (!changed) {
          changed = true;
          await other.deleteDevice(card);
        }
      };
      return batch;
    } },
  });
  await assert.rejects(copying.savePlan(2027,0,{
    action:"copy",sourceYear:2026,sourceRevision:source.revision,
    registryRevision:registration.revision,selectedIds:[source.state.approved.entries[0].id],
  },randomUUID()), /zmieniły/);
  assert.ok(changed);
  assert.equal((await other.loadPlan(2027)).revision,0);
  assert.equal((await other.loadPlan(2026)).revision,source.revision);
});

test("terms for several methods on one spectrophotometer coexist in one month and sync with distinct identities", async () => {
  await setMode("active");
  const a = engine(op()), b = engine(op());
  const original = (await a.loadRegistry()).state.equipment.r1;
  const kinds = ["Sprawdzenie", "Kalibracja", "Sprawdzenie", "Kalibracja", "Sprawdzenie"];
  const methods = ["NH4", "NH4", "Fe", "Fe", "Mn"];
  const activities = methods.map((label, index) => ({ id: "a" + (index + 1), kind: kinds[index], label, active: true }));
  const registry = await a.saveDevice({ ...original, name: "Spektrofotometr", activities }, original);
  const saved = registry.state.equipment.r1;
  assert.equal(saved.id, original.id);
  assert.equal(saved.activities[0].id, original.activities[0].id);
  assert.deepEqual((await b.loadRegistry()).state.equipment.r1.activities, activities);
  await assert.rejects(b.saveDevice({ ...original, notes: "Starszy formularz" }, original), /zmieniły/);

  const entries = activities.map(activity => ({ ...entry(11), activityId: activity.id }));
  const approved = await a.savePlan(2026,0,{action:"approve",entries},randomUUID());
  const visible = (await b.loadPlan(2026)).state.approved.entries;
  assert.equal(visible.length, 5);
  assert.equal(new Set(visible.map(row => row.id)).size, 5);
  assert.deepEqual(new Set(visible.map(row => row.activityId)), new Set(activities.map(row => row.id)));
  assert.ok(visible.every(row => row.deviceId === original.id && row.month === 11));
  await assert.rejects(a.savePlan(2026,approved.revision,{action:"draft",entries:[...visible,entry(11)]},randomUUID()),
    /jeden termin w danym miesiącu/);

  const iron = visible.find(row => row.activityId === "a3");
  await a.savePlan(2026,approved.revision,{action:"complete",entryId:iron.id,doneDate:"2026-11-10"},randomUUID());
  const history = (await b.historyPage({year:2026})).entries;
  assert.deepEqual(history.map(event => [event.kind, event.label, event.activityId]), [["Sprawdzenie", "Fe", "a3"]]);
  assert.equal((await b.loadPlan(2026)).state.approved.entries.filter(row => row.doneDate).length, 1);
  assert.deepEqual((await getDoc(doc(op(),"wzorcowanie","old"))).data(), legacy);
});
