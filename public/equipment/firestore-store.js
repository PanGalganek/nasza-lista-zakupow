import { decodeActivities, encodeActivities } from "./activity-codec.js?v=43-r2";
import { evolvePlan, executionActions, rowKey, validYear } from "./plan-model.js?v=43-r2";
import { copyDraft } from "./copy-model.js?v=43-r2";
import { executionEvent } from "./execution-model.js?v=43-r2";
import { RegistryError } from "./registry-model.js?v=43-r2";

const blank = { revision: 0, published: "", draft: "" };
const slot = value => String(value).padStart(2, "0");
const token = id => id.split(":").at(-1);
const keyFor = row => rowKey(row.deviceId, row.activityId);
const executionKey = row => keyFor(row) + ":" + token(row.id);
const stale = () => new RegistryError("Dane zmieniły się w innym oknie. Odśwież widok przed zapisem.", 409);
const occupied = () => new RegistryError("Rok docelowy ma już plan lub szkic. Wybierz inny rok albo anuluj.", 409);

function pack(entries) {
  const rows = new Map();
  for (const { id, deviceId: device, activityId: activity, month } of entries) {
    const key = rowKey(device, activity);
    if (!rows.has(key)) rows.set(key, { device, activity, slots: {} });
    rows.get(key).slots[slot(month)] = token(id);
  }
  return rows;
}

function unpack(documents) {
  return documents.flatMap(({ device, activity, slots }) => Object.entries(slots).map(([month, id]) => ({
    id: rowKey(device, activity) + ":" + id, deviceId: device, activityId: activity, month: Number(month), doneDate: null,
  })));
}

function withResults(entries, results, labels, equipment) {
  const completed = new Set(results.filter(row => row.date).map(row => rowKey(row.device, row.activity) + ":" + row.term));
  const map = new Map(entries.filter(entry => !completed.has(entry.id) && Object.hasOwn(equipment, entry.deviceId)).map(entry => [keyFor(entry) + ":" + slot(entry.month), entry]));
  for (const result of results) {
    if (!result.date) continue;
    const { device, activity, term, month, date, notes } = result;
    const id = rowKey(device, activity) + ":" + term;
    map.set(rowKey(device, activity) + ":" + month, { id,
      deviceId: device, activityId: activity, month: Number(month), doneDate: date, ...(notes ? { doneNotes: notes } : {}),
      ...labels?.get(id) });
  }
  return [...map.values()];
}

async function copiedToken(operationId, entryId) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(operationId + ":" + entryId)));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

export function equipmentStore({ db, firestore, userId, canWrite, canDelete = () => false }) {
  const { collection, doc, getDoc, getDocFromServer, getDocs, getDocsFromServer, limit, onSnapshot, orderBy, query, runTransaction, serverTimestamp, setDoc, startAfter, where, writeBatch } = firestore;
  const ref = (...path) => doc(db, ...path.map(String));
  const col = (...path) => collection(db, ...path.map(String));
  const yearRef = year => ref("equipmentYears", year);
  const planRef = (year, version) => ref("equipmentYears", year, "versions", version);
  const rows = (year, version) => col("equipmentYears", year, "versions", version, "rows");
  const results = year => col("equipmentYears", year, "results");
  const clock = ref("equipmentState", "registry");
  const devicesRef = col("equipmentDevices");
  const linksRef = col("equipmentLinks");
  const versions = new Map();
  const realizations = new Map();
  const historicalEvents = new Map();
  let registryCache;
  let registryRead;
  let registrySession = 0;
  let legacyCache;
  let headers = [];

  function clear() {
    versions.clear();
    realizations.clear();
    historicalEvents.clear();
    registryCache = legacyCache = undefined;
    registryRead = undefined;
    registrySession++;
    headers = [];
  }

  function registryFrom(devices, links, revision) {
    const equipment = Object.fromEntries(devices.docs.map(document => {
      const value = document.data();
      return [document.id, { ...value, id: document.id, activities: decodeActivities(value.activities) }];
    }));
    const assignments = Object.fromEntries(links.docs.flatMap(doc => {
      const { device, activity, revision } = doc.data();
      let current = equipment[device];
      const original = current?.activities.find(row => row.id === activity);
      const seen = new Set();
      while (current?.mergedInto && !seen.has(current.id)) {
        seen.add(current.id);
        current = equipment[current.mergedInto];
      }
      const effective = current?.activities.find(row => original && row.kind === original.kind && row.label === original.label);
      return current ? [[doc.id, { groupId: current.id, activityId: effective?.id ?? activity, revision }]] : [];
    }));
    registryCache = { revision, state: { equipment, mapping: { assignments } } };
    return registryCache;
  }

  const fromServer = snapshot => !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;

  function registryRevision(snapshot) {
    const revision = snapshot.data()?.revision;
    if (!fromServer(snapshot) || !Number.isSafeInteger(revision) || revision < 0) throw stale();
    return revision;
  }

  async function registry(initialClock) {
    const session = registrySession;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = registryRevision(initialClock ?? await getDocFromServer(clock));
      initialClock = undefined;
      const [devices, links] = await Promise.all([getDocsFromServer(devicesRef), getDocsFromServer(linksRef)]);
      const after = registryRevision(await getDocFromServer(clock));
      if (session !== registrySession) throw stale();
      if (before === after && fromServer(devices) && fromServer(links)) {
        if (registryCache?.revision > after) return registryCache;
        return registryFrom(devices, links, after);
      }
    }
    throw stale();
  }

  async function currentRegistry(snapshot) {
    const session = registrySession;
    const checked = snapshot ?? await getDocFromServer(clock);
    const revision = registryRevision(checked);
    if (session !== registrySession) throw stale();
    if (registryCache?.revision >= revision) return registryCache;
    if (registryRead?.revision === revision) return registryRead.promise;
    const pending = { revision, promise: registry(checked) };
    registryRead = pending;
    try { return await pending.promise; }
    finally { if (registryRead === pending) registryRead = undefined; }
  }

  function watchRegistry(draw, error) {
    let active = true, request = 0, delivered, linksLoaded = false, reconnecting = false;
    async function refresh(read) {
      const id = ++request;
      try {
        const value = await read();
        if (active && request === id && (value !== delivered || reconnecting)) {
          delivered = value;
          reconnecting = false;
          draw(value);
        }
      } catch (cause) {
        if (active && request === id) error(cause);
      }
    }
    const stopClock = onSnapshot(clock, { includeMetadataChanges: true }, snapshot => {
      // Card changes advance this clock atomically. Cached snapshots never establish absence.
      if (fromServer(snapshot)) refresh(() => currentRegistry(snapshot));
      else if (snapshot.metadata.fromCache) reconnecting = true;
    }, error);
    const stopLinks = onSnapshot(linksRef, { includeMetadataChanges: true }, snapshot => {
      if (!fromServer(snapshot)) return;
      // The initial directory read includes links; later link-only edits can leave the clock unchanged.
      if (linksLoaded && snapshot.docChanges().length) refresh(registry);
      linksLoaded = true;
    }, error);
    return () => { active = false; stopClock(); stopLinks(); };
  }

  function assertWritable() {
    if (!canWrite()) throw new RegistryError("Moduł sprzętu jest dostępny w trybie odczytu.");
  }

  async function legacy() {
    legacyCache ??= getDocs(col("wzorcowanie")).then(result => ({
      sources: result.docs.map(item => {
        const { name, month, type, doneDate } = item.data();
        return { id: item.id, name, month, type, doneDate };
      }),
    })).catch(error => { legacyCache = undefined; throw error; });
    return legacyCache;
  }

  function setHeaders(next) { headers = next; }

  async function readRows(year, version) {
    if (!version) return [];
    const key = year + ":" + version;
    if (!versions.has(key)) {
      versions.set(key, getDocsFromServer(rows(year, version)).then(result => unpack(result.docs.map(doc => doc.data())))
        .catch(error => { versions.delete(key); throw error; }));
    }
    return versions.get(key);
  }

  async function resultLabels(year, results, equipment) {
    const missing = results.filter(row => row.date && row.event && !Object.hasOwn(equipment, row.device));
    const pairs = await Promise.all(missing.map(async row => {
      if (!historicalEvents.has(row.event)) {
        // Fetch only the immutable event referenced by a completed term with a missing card.
        historicalEvents.set(row.event, getDocFromServer(ref("equipmentHistory", row.event)).then(doc => doc.data())
          .catch(() => { historicalEvents.delete(row.event); }));
      }
      const event = await historicalEvents.get(row.event);
      if (event?.year !== String(year) || !["device", "activity", "term", "month", "date"].every(key => event[key] === row[key])) return null;
      const id = rowKey(row.device, row.activity) + ":" + row.term;
      return [id, { deviceName: event.name, number: event.number, kind: event.kind, label: event.label }];
    }));
    return new Map(pairs.filter(Boolean));
  }

  async function stateFor(year, header, includeLabels, equipment) {
    const [approved, draft, completed] = await Promise.all([readRows(year, header.published), readRows(year, header.draft), readResults(year, header)]);
    const labels = includeLabels ? await resultLabels(year, completed, equipment) : undefined;
    return { approved: header.published ? { entries: withResults(approved, completed, labels, equipment) } : null,
      draft: header.draft ? { entries: withResults(draft, completed, labels, equipment) } : null };
  }

  function readResults(year, header) {
    if (!header.published) return [];
    const cached = realizations.get(year);
    if (cached?.revision === header.revision) return cached.rows;
    const result = getDocsFromServer(results(year)).then(snapshot => snapshot.docs.map(doc => doc.data())).catch(error => {
      if (realizations.get(year)?.rows === result) realizations.delete(year);
      throw error;
    });
    realizations.set(year, { revision: header.revision, rows: result });
    return result;
  }

  async function loadPlan(year, includeLabels) {
    const header = (await getDocFromServer(yearRef(year))).data() ?? blank;
    const { revision, state: { equipment } } = await currentRegistry();
    return { revision: header.revision, registryRevision: revision, state: await stateFor(year, header, includeLabels, equipment) };
  }

  async function loadExecution(includeLabels) {
    const published = headers.filter(([, header]) => header.published);
    const { state: { equipment } } = await currentRegistry();
    return Promise.all(published.map(async ([year, header]) => {
      const [entries, completed] = await Promise.all([readRows(year, header.published), readResults(year, header)]);
      const labels = includeLabels ? await resultLabels(year, completed, equipment) : undefined;
      return { year, revision: header.revision, entries: withResults(entries, completed, labels, equipment) };
    }));
  }

  async function hasPendingTerms(deviceId) {
    const years = await getDocsFromServer(col("equipmentYears"));
    const { state: { equipment } } = await currentRegistry();
    const plans = await Promise.all(years.docs.map(record => stateFor(Number(record.id), record.data(), false, equipment)));
    return plans.some(({ approved, draft }) => [approved, draft].some(plan =>
      plan?.entries.some(entry => entry.deviceId === deviceId && !entry.doneDate)));
  }

  async function historyPage({ year, deviceId, cursor }) {
    const constraints = [where(deviceId ? "device" : "year", "==", deviceId || String(year)), orderBy("at", "desc"), limit(40)];
    if (cursor) constraints.push(startAfter(cursor));
    const snapshot = await getDocs(query(col("equipmentHistory"), ...constraints));
    return { cursor: snapshot.size === 40 ? snapshot.docs.at(-1) : null, entries: snapshot.docs.map(doc => {
      const event = doc.data();
      return {
        year: Number(event.year), entryId: event.key, deviceId: event.device, activityId: event.activity, month: Number(event.month),
        action: event.action, revision: event.revision, savedAt: event.at.toDate().toISOString(),
        deviceName: event.name, number: event.number, kind: event.kind, label: event.label,
        before: event.beforeDate ? { date: event.beforeDate, notes: event.beforeNotes } : null,
        after: event.date ? { date: event.date, notes: event.notes } : null,
      };
    }) };
  }

  async function stage(year, version, record, packed) {
    const versionRef = planRef(year, version);
    const docState = await getDoc(versionRef);
    const planned = [...packed].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const metadata = { ...record, total: planned.length };
    let written = 0;
    if (!docState.exists()) {
      await setDoc(versionRef, { ...metadata, written, lastRow: "", state: "open", createdAt: serverTimestamp() });
    } else {
      const found = docState.data();
      if (found.state !== "open" || Object.keys(metadata).some(key => found[key] !== metadata[key])) throw stale();
      written = found.written;
      const existing = await getDocs(rows(year, version));
      if (existing.size !== written || found.lastRow !== (planned[written - 1]?.[0] ?? "")) throw stale();
      for (const document of existing.docs) {
        const value = document.data();
        const expected = planned[value.position - 1];
        if (!expected || value.position > written || document.id !== expected[0]
            || value.device !== expected[1].device || value.activity !== expected[1].activity
            || JSON.stringify(Object.entries(value.slots).sort()) !== JSON.stringify(Object.entries(expected[1].slots).sort())) throw stale();
      }
    }
    for (const [rowKey, row] of planned.slice(written)) {
      written++;
      const batch = writeBatch(db);
      batch.set(ref("equipmentYears", year, "versions", version, "rows", rowKey), { ...row, position: written });
      batch.update(versionRef, { written, lastRow: rowKey });
      await batch.commit();
    }
  }

  async function savePlan(year, revision, command, id) {
    assertWritable();
    if (!validYear(year)) throw new RegistryError("Nieprawidłowy rok planu.");
    if (executionActions.has(command.action)) return saveExecution(year, revision, command, id);
    const header = (await getDoc(yearRef(year))).data() ?? blank;
    if (header.last === id) return loadPlan(year);
    if ((await getDoc(planRef(year, id))).data()?.state === "sealed") return loadPlan(year);
    if (command.action === "copy" && header.revision !== 0) throw occupied();
    if (header.revision !== revision) throw stale();
    const activeRegistry = await registry();
    const { equipment } = activeRegistry.state;
    const record = { author: userId(), base: revision, mode: command.action, sourceYear: "", sourceVersion: "", sourceRevision: 0,
      priorPublished: header.published, priorDraft: header.draft, registry: activeRegistry.revision };
    let pending;
    if (command.action === "copy") {
      if (!validYear(command.sourceYear) || command.sourceYear === year) throw new RegistryError("Wybierz dwa różne lata.");
      const source = (await getDoc(yearRef(command.sourceYear))).data() ?? blank;
      if (!source.published || source.revision !== command.sourceRevision || activeRegistry.revision !== command.registryRevision) throw stale();
      const ids = await Promise.all(command.selectedIds.map(entryId => copiedToken(id, entryId)));
      let i = 0;
      const approved = { entries: await readRows(command.sourceYear, source.published) };
      pending = copyDraft(approved, equipment, command.selectedIds, () => ids[i++]).draft;
      Object.assign(record, { sourceYear: String(command.sourceYear), sourceVersion: source.published, sourceRevision: source.revision });
    } else {
      const evolved = evolvePlan(await stateFor(year, header, false, equipment), command, equipment);
      pending = evolved.approved && command.action === "approve" ? evolved.approved : evolved.draft;
    }
    // The result documents retain completed terms after their card is removed.
    const packed = pack(pending.entries.filter(entry => Object.hasOwn(equipment, entry.deviceId)));
    try {
      await stage(year, id, record, packed);
      await runTransaction(db, async transaction => {
        const present = (await transaction.get(yearRef(year))).data() ?? blank;
        if (present.last === id) return;
        if (command.action === "copy" && present.revision !== 0) throw occupied();
        if (present.revision !== revision) throw stale();
        const staged = await transaction.get(planRef(year, id));
        if (staged.data()?.state !== "open" || staged.data().written !== packed.size) throw stale();
        if ((await transaction.get(clock)).data()?.revision !== record.registry) throw stale();
        if (record.sourceYear) {
          const current = (await transaction.get(yearRef(record.sourceYear))).data();
          if (current?.published !== record.sourceVersion || current.revision !== record.sourceRevision) throw stale();
        }
        transaction.update(planRef(year, id), { state: "sealed", sealedAt: serverTimestamp() });
        transaction.set(yearRef(year), { revision: revision + 1, published: command.action === "approve" ? id : header.published,
          draft: command.action === "approve" ? "" : id, last: id, slot: "", action: command.action });
      });
    } catch (error) {
      if ((await getDoc(yearRef(year))).data()?.last === id) return loadPlan(year);
      if (command.action === "copy" && (await getDoc(yearRef(year))).exists()) throw occupied();
      if (error.code === "permission-denied" || error.code === "aborted") throw stale();
      throw error;
    }
    return loadPlan(year);
  }

  async function saveExecution(year, revision, command, id) {
    const header = (await getDoc(yearRef(year))).data() ?? blank;
    if (await getDoc(ref("equipmentHistory", id)).then(doc => doc.exists())) return loadPlan(year);
    if (header.revision !== revision) throw stale();
    const activeRegistry = await currentRegistry();
    const data = await stateFor(year, header, false, activeRegistry.state.equipment);
    const current = data.approved?.entries.find(row => row.id === command.entryId);
    const after = evolvePlan(data, command, activeRegistry.state.equipment).approved.entries.find(row => row.id === command.entryId);
    const key = executionKey(current);
    const device = (await getDocFromServer(ref("equipmentDevices", current.deviceId))).data();
    if (!device) throw stale();
    const activity = decodeActivities(device.activities).find(row => row.id === current.activityId);
    await runTransaction(db, async transaction => {
      const eventRef = ref("equipmentHistory", id);
      const resultRef = ref("equipmentYears", year, "results", key);
      const [annual, event, result] = await Promise.all([
        transaction.get(yearRef(year)), transaction.get(eventRef), transaction.get(resultRef),
      ]);
      if (event.exists()) return;
      if (annual.data()?.revision !== revision) throw stale();
      const next = (result.data()?.revision ?? 0) + 1;
      const execution = executionEvent(command.action, current, after);
      const location = { device: current.deviceId, activity: current.activityId, term: token(current.id), month: slot(current.month) };
      transaction.set(resultRef, { ...location, date: after.doneDate ?? "", notes: after.doneNotes ?? "", revision: next, event: id });
      transaction.set(eventRef, { ...location, year: String(year), key, action: execution.action, revision: next, at: serverTimestamp(),
        beforeDate: execution.before?.date ?? "", beforeNotes: execution.before?.notes ?? "",
        date: execution.after?.date ?? "", notes: execution.after?.notes ?? "",
        name: device.name, number: device.number, kind: activity.kind, label: activity.label });
      transaction.set(yearRef(year), { ...annual.data(), revision: revision + 1, last: id, slot: key, action: "execute" });
    });
    return loadPlan(year);
  }

  function cardFields({ name, number, notes, status, verified, mergedInto, activities }, revision, registry) {
    return { name, number, notes, status, verified, mergedInto: mergedInto ?? "", activities: encodeActivities(activities),
      revision, registry, nextActivity: activities.length + 1 };
  }

  async function createDevice(value) {
    assertWritable();
    for (let attempt = 0; attempt < 3; attempt++) {
      let observedRevision;
      try {
        const id = await runTransaction(db, async transaction => {
          const version = await transaction.get(clock);
          observedRevision = version.data()?.revision;
          const next = observedRevision + 1;
          if (!Number.isSafeInteger(next)) throw new RegistryError("Rewizja rejestru jest niedostępna.");
          const id = "eqr-" + next;
          const card = ref("equipmentDevices", id);
          if ((await transaction.get(card)).exists()) throw stale();
          transaction.set(card, cardFields(value, 1, next));
          transaction.update(clock, { revision: next, device: id });
          return id;
        });
        registryCache = undefined;
        return id;
      } catch (error) {
        // Rules may reject the losing write before the SDK retries its transaction.
        if (error.code !== "permission-denied" && error.status !== 409) throw error;
        const latest = (await getDocFromServer(clock)).data()?.revision;
        if (!(latest > observedRevision)) throw error;
      }
    }
    throw stale();
  }

  async function saveDevice(value, previous) {
    assertWritable();
    if (!previous || value.id !== previous.id) throw stale();
    await runTransaction(db, async transaction => {
      const deviceRef = ref("equipmentDevices", value.id);
      const [card, version] = await Promise.all([transaction.get(deviceRef), transaction.get(clock)]);
      if (!card.exists() || card.data().revision !== previous.revision) throw stale();
      const next = version.data().revision + 1;
      transaction.update(deviceRef, cardFields(value, previous.revision + 1, next));
      transaction.update(clock, { revision: next, device: value.id });
    });
    return registry();
  }

  async function deleteDevice(device) {
    assertWritable();
    if (!canDelete()) throw new RegistryError("Trwałe usuwanie sprzętu jest wyłączone.");
    const card = ref("equipmentDevices", device.id);
    await runTransaction(db, async transaction => {
      const [current, version] = await Promise.all([transaction.get(card), transaction.get(clock)]);
      if (current.data()?.status !== "active" || current.data()?.revision !== device.revision) throw stale();
      transaction.delete(card);
      transaction.update(clock, { revision: version.data().revision + 1, device: device.id });
    });
    registryCache = undefined;
  }

  async function linkSource(id, device, activity, revision) {
    assertWritable();
    const reference = ref("equipmentLinks", id);
    await runTransaction(db, async transaction => {
      const current = await transaction.get(reference);
      if ((current.data()?.revision ?? 0) !== revision) throw stale();
      transaction.set(reference, { device, activity, revision: revision + 1 });
    });
    return registry();
  }

  async function splitSource(source, revision) {
    assertWritable();
    const link = ref("equipmentLinks", source.id);
    await runTransaction(db, async transaction => {
      const [current, version] = await Promise.all([transaction.get(link), transaction.get(clock)]);
      if ((current.data()?.revision ?? 0) !== revision) throw stale();
      const next = version.data().revision + 1;
      const id = "eqr-" + next;
      const value = { name: source.name, number: "", notes: "", status: "active", verified: false,
        activities: [{ id: "a1", kind: source.type ?? "Wzorcowanie", label: "", active: true }] };
      transaction.set(ref("equipmentDevices", id), cardFields(value, 1, next));
      transaction.update(clock, { revision: next, device: id });
      transaction.set(link, { device: id, activity: "a1", revision: revision + 1 });
    });
    return registry();
  }

  async function mergeDevices(source, target) {
    assertWritable();
    if (source.id === target.id || source.status !== "active" || target.status !== "active") throw stale();
    const matches = (a, b) => a.kind === b.kind && a.label === b.label;
    const missing = source.activities.filter(row => !target.activities.some(candidate => matches(row, candidate)));
    if (target.nextActivity + missing.length > 101) throw new RegistryError("Karta docelowa osiągnęła limit 100 czynności.");
    await runTransaction(db, async transaction => {
      const a = ref("equipmentDevices", source.id);
      const b = ref("equipmentDevices", target.id);
      const [before, after, version] = await Promise.all([transaction.get(a), transaction.get(b), transaction.get(clock)]);
      if (before.data()?.revision !== source.revision || after.data()?.revision !== target.revision) throw stale();
      const next = version.data().revision + 1;
      const activities = [...target.activities, ...missing.map((row, index) => ({ ...row, id: "a" + (target.nextActivity + index) }))];
      transaction.set(a, cardFields({ ...source, status: "withdrawn", mergedInto: target.id }, source.revision + 1, next));
      transaction.set(b, cardFields({ ...target, activities }, target.revision + 1, next));
      transaction.update(clock, { revision: next, device: source.id });
    });
    return registry();
  }

  return { clear, setHeaders, watchRegistry, loadRegistry: registry, loadSource: legacy, loadPlan, loadExecution, hasPendingTerms, historyPage,
    savePlan, createDevice, saveDevice, deleteDevice, linkSource, splitSource, mergeDevices };
}
