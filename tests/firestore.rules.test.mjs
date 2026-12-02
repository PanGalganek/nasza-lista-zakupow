import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  collection,
  deleteDoc,
  deleteField,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  updateDoc,
  runTransaction,
  serverTimestamp,
  writeBatch,
} from "firebase/firestore";
import { createInventoryStore } from "../public/modules/inventory-store.js";
import { indexOrderCatalog } from "../public/modules/inventory-items.js";
import { orderDefaults } from "../public/modules/inventory-orders.js";
import { createOrderDocx } from "../public/modules/inventory-docx.js";
import { quantity } from "../public/modules/inventory-quantity.js";
import { createWaterStore } from "../public/modules/water-store.js";
import {
  waterAnnualId, waterCompleted, waterControlCompleted, waterPlan, waterProgramControls, waterProgramId, waterProgramSequence,
  waterProgramTargetLimit,
} from "../public/modules/water-plan.js";
import { randomUUID } from "node:crypto";

const projectId = "demo-nasza-lista-zakupow";
const allowedUid = "allowed-user";
let testEnvironment;

before(async () => {
  testEnvironment = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: await readFile(new URL("../firestore.rules", import.meta.url), "utf8"),
    },
  });
});

beforeEach(async () => {
  await testEnvironment.clearFirestore();
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "app_users", allowedUid), { active: true, role: "admin" });
  });
});

after(async () => {
  await testEnvironment.cleanup();
});

test("unauthenticated and unlisted users cannot read application data", async () => {
  const unauthenticated = testEnvironment.unauthenticatedContext().firestore();
  const unlisted = testEnvironment.authenticatedContext("unlisted-user").firestore();
  await assertFails(getDoc(doc(unauthenticated, "odczynniki", "one")));
  await assertFails(getDocs(collection(unlisted, "odczynniki")));
  for (const inventory of ["magazyn_partie", "magazyn_operacje", "magazyn_receptury", "magazyn_metody", "magazyn_zamowienia", "magazyn_obliczenia"]) {
    await assertFails(getDoc(doc(unauthenticated, inventory, "one")));
    await assertFails(getDocs(collection(unlisted, inventory)));
  }
});

test("theoretical calculations accept both count formats and cannot replace saved history", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const calculation = { methodId: "method", methodName: "Metoda", date: "2026-12-01", count: 26,
    solutions: [], commercial: [], createdAt: serverTimestamp() };
  const old = doc(db, "magazyn_obliczenia", "legacy");
  const newer = doc(db, "magazyn_obliczenia", "total");
  const legacyCounts = [20, 1, 2, 1, 2];
  const totalCounts = [26, 0, 0, 0, 0];
  await assertSucceeds(setDoc(old, { ...calculation, counts: legacyCounts }));
  await assertSucceeds(setDoc(newer, { ...calculation, counts: totalCounts }));
  await assertFails(setDoc(old, { ...calculation, counts: totalCounts }));
  await assertFails(deleteDoc(newer));
  assert.deepEqual((await getDocFromServer(old)).data().counts, legacyCounts);
  assert.deepEqual((await getDocFromServer(newer)).data().counts, totalCounts);
  for (const [id, patch] of [["invalid-length", { counts: [26] }], ["invalid-count", { count: 1_000_001 }], ["invalid-date", { date: "" }]]) {
    await assertFails(setDoc(doc(db, "magazyn_obliczenia", id), { ...calculation, counts: totalCounts, ...patch }));
  }
});

test("an active listed user can create, edit, order, and archive without deleting a chemical", async () => {
  const database = testEnvironment.authenticatedContext(allowedUid).firestore();
  const reference = doc(database, "odczynniki", "valid");
  await assertSucceeds(setDoc(reference, {
    name: "Wzorzec testowy",
    group: "II-4/31",
    usage: "Test",
    received: "2026-07-01",
    expiry: "2027-07-01",
    timestamp: 1,
    ordered: false,
    category: "Wzorce",
  }));
  await assertSucceeds(updateDoc(reference, { group: "II-4/32", expiry: "2028-07-01" }));
  await assertSucceeds(updateDoc(reference, { ordered: true }));
  const updated = await assertSucceeds(getDoc(reference));
  assert.equal(updated.data().group, "II-4/32");
  assert.equal(updated.data().expiry, "2028-07-01");
  assert.equal(updated.data().ordered, true);
  await assertFails(deleteDoc(reference));
  await assertSucceeds(createInventoryStore(database, { collection, doc, runTransaction, serverTimestamp }).close("valid", "withdrawn"));
  assert.equal((await getDoc(reference)).exists(), true);
});

test("stock transactions preserve balances, reject concurrent overspending and retain immutable history", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const legacy = { name: "Odczynnik testowy", group: "A/01", usage: "", received: "", expiry: "", timestamp: 1, ordered: false };
  await setDoc(doc(db, "odczynniki", "legacy"), legacy);
  assert.equal((await getDoc(store.ref("stock", "legacy"))).exists(), false);
  await store.establish("legacy", quantity("500", "g"), "g", "opening");
  await assert.rejects(store.establish("legacy", 100, "g", "opening-again"), /już ustalony/);
  await store.receive([{ fields: { ...legacy, productId: "legacy", packageAmount: quantity("500", "g"), packageUnit: "g", lotNumber: "LOT001" }, initial: quantity("500", "g") }], "delivery");
  const request = { lotId: "legacy", productId: "legacy", unit: "g", quantity: quantity("10", "g") };
  await Promise.all([store.withdraw([request], { id: "same" }), store.withdraw([request], { id: "same" })])
    .catch((cause) => { throw new Error("Idempotent withdrawal failed", { cause }); });
  await assert.rejects(store.withdraw([{ ...request, quantity: quantity("20", "g") }], { id: "same" }), /Wcześniejszy zapis ma inne dane/);
  assert.equal((await getDoc(store.ref("stock", "legacy"))).data().balance, quantity("490", "g"));
  await store.reverse("same").catch((cause) => { throw new Error("Reversal failed", { cause }); });
  await store.reverse("same");
  assert.equal((await getDoc(store.ref("stock", "legacy"))).data().balance, quantity("500", "g"));
  const heavy = { ...request, quantity: quantity("400", "g") };
  const concurrent = await Promise.allSettled([store.withdraw([heavy], { id: "heavy-a" }), store.withdraw([heavy], { id: "heavy-b" })]);
  assert.equal(concurrent.filter((entry) => entry.status === "fulfilled").length, 1);
  await assertFails(updateDoc(store.ref("stock", "legacy"), { balance: 1 }));
  await assertFails(deleteDoc(store.ref("events", "same")));
  await store.close("legacy", "used");
  assert.equal((await getDoc(store.ref("stock", "legacy"))).data().status, "used");
  assert.equal((await getDoc(doc(db, "odczynniki", "legacy"))).exists(), true);
});

test("an incorrect opening amount can be corrected without replacing the original operation", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const lot = doc(db, "odczynniki", "existing");
  const fields = { name: "Odczynnik testowy", group: "A/01", usage: "", received: "", expiry: "", timestamp: 1,
    ordered: false, packageAmount: quantity("100", "g"), packageUnit: "g" };
  await setDoc(lot, fields);
  const oldAmount = quantity("500", "g");
  const corrected = quantity("100", "g");
  await store.establish("existing", oldAmount, "g", "opening");
  await assertFails(updateDoc(store.ref("stock", "existing"), { initial: corrected, balance: corrected }));
  await Promise.all([
    store.correctOpening("existing", corrected, "opening", "fix"),
    store.correctOpening("existing", corrected, "opening", "fix"),
  ]);
  const read = async (kind, id) => (await getDoc(store.ref(kind, id))).data();
  assert.deepEqual(await read("stock", "existing"), { initial: corrected, balance: corrected, unit: "g", status: "active", lastEvent: "fix" });
  assert.equal((await read("events", "opening")).changes.existing.after, oldAmount);
  const adjustment = await read("events", "fix");
  assert.equal(adjustment.kind, "opening_correction");
  assert.equal(adjustment.details.sourceKind, "opening");
  assert.equal(adjustment.changes.existing.before, oldAmount);
  assert.equal(adjustment.changes.existing.after, corrected);
  assert.deepEqual((await getDoc(lot)).data(), fields);
  await assert.rejects(store.correctOpening("existing", quantity("110", "g"), "opening", "stale"), /Stan partii uległ zmianie/);
  await store.correctOpening("existing", quantity("95", "g"), "fix", "fix-again");
  const request = { lotId: "existing", productId: "existing", unit: "g", quantity: quantity("10", "g") };
  await store.withdraw([request], { id: "withdraw" });
  await store.reverse("withdraw");
  const fullStock = await read("stock", "existing");
  assert.equal(fullStock.initial, fullStock.balance);
  await assert.rejects(store.correctOpening("existing", corrected, fullStock.lastEvent, "too-late"), /przed pierwszym rozchodem/);
  await assertFails(runTransaction(db, async (tx) => {
    const target = store.ref("stock", "existing");
    tx.set(store.ref("events", "invalid"), {
      kind: "opening_correction", anchor: "existing", createdAt: serverTimestamp(),
      details: { intent: "a".repeat(64), previousId: fullStock.lastEvent, sourceKind: "opening" },
      changes: { existing: { ...adjustment.changes.existing, before: fullStock.balance } },
    });
    tx.set(target, { ...fullStock, initial: corrected, balance: corrected, lastEvent: "invalid" });
  }));
  assert.deepEqual(await read("stock", "existing"), fullStock);
});

test("correcting a new receipt keeps it within its package amount", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const packageAmount = quantity("500", "g");
  const fields = { name: "Odczynnik testowy", group: "A/01", usage: "", received: "", expiry: "", timestamp: 1,
    ordered: false, lotNumber: "TEST01", packageAmount, packageUnit: "g" };
  await store.receive([{ fields, initial: packageAmount }], "receipt");
  const receipt = (await getDoc(store.ref("events", "receipt"))).data();
  await assert.rejects(store.correctOpening(receipt.anchor, quantity("600", "g"), "receipt", "above-package"), /wielkości opakowania/);
  await store.correctOpening(receipt.anchor, quantity("100", "g"), "receipt", "smaller");
  const correction = (await getDoc(store.ref("events", "smaller"))).data();
  assert.equal(correction.details.sourceKind, "receipt");
  assert.equal(correction.changes[receipt.anchor].after, quantity("100", "g"));
});

test("editing recipe contents and managing its methods preserve each other's fields", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const recipe = doc(db, "magazyn_receptury", "shared");
  const ingredients = [{ name: "Woda", productId: "", unit: "ml", quantity: quantity("100", "ml") }];
  await assertSucceeds(setDoc(recipe, {
    name: "Roztwór demonstracyjny", baseVolume: 100, defaultVolume: 100, scalable: true,
    methods: ["a", "b"], ingredients, instruction: "", version: 1,
  }));
  await assertSucceeds(updateDoc(recipe, { instruction: "Zmieniona instrukcja", version: 2 }));
  assert.deepEqual((await getDoc(recipe)).data().methods, ["a", "b"]);
  await assertSucceeds(updateDoc(recipe, { methods: ["a", "c"], version: 3 }));
  await assertFails(updateDoc(recipe, { instruction: "Konkurencyjna zmiana", version: 3 }));
  await assertFails(updateDoc(recipe, { methods: [], version: 4 }));
  const record = (await getDoc(recipe)).data();
  assert.equal(record.instruction, "Zmieniona instrukcja");
  assert.deepEqual(record.ingredients, ingredients);
  assert.deepEqual(record.methods, ["a", "c"]);
});

test("multi-ingredient preparation is atomic and retains its recipe snapshot", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const chemicals = Array.from({ length: 8 }, (_, index) => `lot-${index}`);
  for (const chemical of chemicals) {
    await setDoc(doc(db, "odczynniki", chemical), { name: chemical, group: "", usage: "", expiry: "", received: "", timestamp: 1, ordered: false });
    await store.establish(chemical, quantity("500", "g"), "g");
  }
  const prep = { recipeId: "recipe", recipeName: "Przygotowanie testowe", recipeVersion: 1, volume: 250, methodId: "method",
    methodName: "Metoda testowa", baseVolume: 100, ingredients: [{ name: "Składnik testowy", unit: "g", quantity: quantity("25", "g") }], instruction: "" };
  const recipeReference = store.ref("recipes", "recipe");
  await setDoc(recipeReference, { name: prep.recipeName, baseVolume: 100, defaultVolume: 100, scalable: true, methods: ["method"],
    ingredients: [{ productId: chemicals[0], name: "Składnik testowy", unit: "g", quantity: quantity("10", "g") }], instruction: "", version: 1 });
  const plan = chemicals.map((id) => ({ productId: id, lotId: id, unit: "g", quantity: quantity("25", "g") }));
  await assert.rejects(store.withdraw([...plan.slice(0, 7), { ...plan[7], quantity: quantity("501", "g") }], { id: "blocked", preparation: prep }), /dostępność/);
  assert.equal((await getDoc(store.ref("stock", chemicals[0]))).data().balance, quantity("500", "g"));
  assert.equal((await getDoc(store.ref("events", "blocked"))).exists(), false);
  await store.withdraw(plan, { id: "prepare", preparation: prep });
  for (const chemical of chemicals) assert.equal((await getDoc(store.ref("stock", chemical))).data().balance, quantity("475", "g"));
  await updateDoc(recipeReference, { name: "Zmieniona receptura", version: 2 });
  assert.equal((await getDoc(store.ref("events", "prepare"))).data().details.recipeVersion, 1);
  assert.equal((await getDoc(store.ref("events", "prepare"))).data().details.recipeName, prep.recipeName);
  await store.reverse("prepare");
  assert.equal((await getDoc(store.ref("stock", chemicals[7]))).data().balance, quantity("500", "g"));
  await store.withdraw([], { id: "untracked-preparation", preparation: { ...prep, ingredients: [{ name: "Woda", productId: "", unit: "ml", quantity: quantity("50", "ml") }] } });
  await store.reverse("untracked-preparation");
  assert.equal((await getDoc(store.ref("events", "reverse_untracked-preparation"))).exists(), true);
});

test("an existing linked product remains a root while legacy lots can be attached", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const fields = { name: "Partia testowa", group: "", usage: "", expiry: "", received: "", timestamp: 1, ordered: false };
  const chemical = (id) => doc(db, "odczynniki", id);
  await Promise.all(["root", "lot", "other"].map((id) => setDoc(chemical(id), fields)));
  await store.linkLot("lot", { productId: "root" });
  assert.equal((await getDoc(chemical("root"))).data().productId, "root");
  await assertFails(updateDoc(chemical("root"), { productId: "lot" }));
  await assert.rejects(store.linkLot("other", { productId: "lot" }), /główną pozycję/);
});

test("expired inventory can be withdrawn without recording analytical consumption", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  await setDoc(doc(db, "odczynniki", "expired"), { name: "Partia testowa", group: "", usage: "", expiry: "2020-01-01", received: "", timestamp: 1, ordered: false });
  await store.establish("expired", quantity("5", "g"), "g");
  await assert.rejects(store.close("expired", "used"), /wycofaj/);
  await store.close("expired", "withdrawn", "retired");
  const event = (await getDoc(store.ref("events", "retired"))).data();
  assert.equal(event.kind, "withdrawn");
  assert.equal(event.changes.expired.before, quantity("5", "g"));
  assert.equal(event.changes.expired.after, 0);
});

test("bulk receipts record all eight new parties and their own opening amounts", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const fields = { name: "Przyjęcie testowe", group: "", usage: "", expiry: "", received: "", timestamp: 1, ordered: false,
    packageUnit: "g", packageAmount: quantity("500", "g") };
  await store.receive(Array.from({ length: 8 }, (_, index) => ({
    fields: { ...fields, lotNumber: `LOT-${index}` }, initial: quantity(index === 0 ? "400" : "500", "g"),
  })), "bulk");
  const events = (await getDoc(store.ref("events", "bulk"))).data();
  assert.equal(Object.keys(events.changes).length, 8);
  assert.equal(Object.values(events.changes).find(({ number }) => number === "LOT-0").after, quantity("400", "g"));
});

test("schema validation rejects unexpected fields and invalid categories", async () => {
  const database = testEnvironment.authenticatedContext(allowedUid).firestore();
  const base = {
    name: "Wzorzec testowy",
    group: "II-4/31",
    usage: "Test",
    received: "2026-07-01",
    expiry: "2027-07-01",
    timestamp: 1,
    ordered: false,
  };
  await assertFails(setDoc(doc(database, "odczynniki", "extra"), { ...base, injected: "field" }));
  await assertFails(setDoc(doc(database, "odczynniki", "category"), { ...base, category: "Nieznana" }));
  await assertFails(setDoc(doc(database, "odczynniki", "invalid-date"), { ...base, received: "2026-99-99" }));
  await assertFails(setDoc(doc(database, "odczynniki", "february"), { ...base, expiry: "2026-02-30" }));
  await assertFails(setDoc(doc(database, "odczynniki", "april"), { ...base, expiry: "2026-04-31" }));
});

test("optional purchasing data is validated and stays on the root when receiving new lots", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const packageAmount = quantity("500", "g");
  const fields = { name: "Wzorzec testowy", group: "VI-08", usage: "", received: "", expiry: "2028-03-01",
    timestamp: 1, ordered: false, packageAmount, packageUnit: "g" };
  const root = doc(db, "odczynniki", "catalog");
  await assertSucceeds(setDoc(root, fields));
  const order = { orderDescription: "Wzorzec SO₄²⁻\nCertyfikat jakości",
    orderPackages: 3, orderPackaging: { amount: quantity("250", "ml"), unit: "ml" } };
  await assertSucceeds(updateDoc(root, order));
  await assertFails(updateDoc(root, { orderDescription: "A".repeat(4001) }));
  await assertFails(updateDoc(root, { orderPackaging: { amount: -1, unit: "g" } }));
  await assertFails(updateDoc(root, { orderPackaging: { amount: 1, unit: "xyz" } }));
  await assertFails(updateDoc(root, { orderPackaging: { amount: 1 } }));
  await assertFails(setDoc(doc(db, "odczynniki", "wrong"), { ...fields, ...order, productId: "catalog" }));
  await assertSucceeds(store.receive([{ fields: { ...fields, productId: "catalog", lotNumber: "TEST" }, initial: packageAmount }], "catalog-receipt"));
  const saved = (await getDoc(root)).data();
  assert.deepEqual(Object.fromEntries(Object.keys(order).map((key) => [key, saved[key]])), order);
  assert.equal(saved.name, fields.name);
  assert.equal(saved.expiry, fields.expiry);
  assert.equal(saved.packageAmount, packageAmount);
  const { anchor } = (await getDoc(store.ref("events", "catalog-receipt"))).data();
  const lot = doc(db, "odczynniki", anchor);
  await assertFails(updateDoc(lot, { orderDescription: "Niedozwolona kopia" }));
  await assertSucceeds(updateDoc(lot, { expiry: "2028-03-02", orderPackages: 2 }));
  assert.equal((await getDoc(lot)).data().orderDescription, undefined);
  await assertSucceeds(updateDoc(root, { orderDescription: "", orderPackaging: null }));
});

test("shared purchasing data is validated, preserved on receipts and protected from concurrent edits", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const other = testEnvironment.authenticatedContext(allowedUid).firestore();
  const firestore = { collection, doc, getDocFromServer, runTransaction, serverTimestamp };
  const store = createInventoryStore(db, firestore), second = createInventoryStore(other, firestore);
  const root = doc(db, "odczynniki", "a");
  const sibling = doc(db, "odczynniki", "b");
  const fields = { name: "Wzorzec testowy", group: "II-2/1", usage: "", received: "", expiry: "2028-03-01",
    category: "Wzorce", timestamp: 1, ordered: false, packageAmount: quantity("100", "ml"), packageUnit: "ml" };
  const legacy = { ...fields, group: "II-2/2", timestamp: 2, orderDescription: "Opis zachowany" };
  await setDoc(root, fields);
  await setDoc(sibling, legacy);
  const catalog = async () => indexOrderCatalog((await getDocs(collection(db, "odczynniki"))).docs.map((row) => ({ id: row.id, ...row.data() })));
  const entry = (await catalog()).byLot.get("b");
  assert.equal(entry.profile.description, legacy.orderDescription);
  const profile = { description: "Nowy opis SO₄²⁻", packaging: { amount: quantity("120", "ml"), unit: "ml" }, packages: 2 };
  const result = await Promise.allSettled([
    store.saveOrderProfile(entry, profile),
    second.saveOrderProfile(entry, { ...profile, description: "Opis z drugiego klienta" }),
  ]);
  assert.equal(result.filter((row) => row.status === "fulfilled").length, 1);
  assert.ok(result.some((row) => row.status === "rejected" && /innym oknie/.test(row.reason.message)));
  const shared = (await getDoc(root)).data().orderProfiles.common;
  assert.equal(shared.revision,1);
  assert.equal((await catalog()).byLot.get("b").profile.description, shared.description);
  assert.deepEqual((await getDoc(sibling)).data(), legacy);
  const advance = { ...shared, revision: 2 };
  await assertFails(updateDoc(root, { "orderProfiles.common": { ...advance, packages: 0 } }));
  await assertFails(updateDoc(root, { "orderProfiles.extra": advance }));
  await assertFails(updateDoc(root, { "orderProfiles.common": { ...advance, packaging: { amount: 1, unit: "gal" } } }));
  await assertFails(updateDoc(root, { "orderProfiles.common": { ...advance, description: "x".repeat(4001) } }));
  const unapproved = testEnvironment.unauthenticatedContext().firestore();
  await assertFails(updateDoc(doc(unapproved, "odczynniki", "a"), { "orderProfiles.common": advance }));
  const received = { ...fields, group: "II-2/3", lotNumber: "NOWA", productId: "a", timestamp: 3 };
  await store.receive([{ fields: received, initial: fields.packageAmount }], "shared-order-receipt");
  const { anchor } = (await getDoc(store.ref("events", "shared-order-receipt"))).data();
  const fresh = doc(db, "odczynniki", anchor);
  assert.deepEqual((await getDoc(fresh)).data(), received);
  await assertFails(updateDoc(fresh, { "orderProfiles.common": { ...profile, revision: 1 } }));
  const inherited = (await catalog()).byLot.get(anchor);
  assert.equal(inherited.key, entry.key);
  assert.deepEqual(inherited.profile, shared);
  await assertFails(setDoc(doc(other, "odczynniki", "a"), fields));
  await assertFails(updateDoc(root, { orderProfiles: deleteField() }));
  await assertFails(updateDoc(root, { orderProfiles: {} }));
  await assertFails(updateDoc(root, { "orderProfiles.common": deleteField() }));
  await assertFails(updateDoc(root, { "orderProfiles.common.description": "Zapis bez nowej rewizji" }));
  await assertFails(updateDoc(root, { "orderProfiles.common": { ...shared, revision: 3 } }));
  await assertFails(updateDoc(root, { "orderProfiles.common": advance, expiry: "2028-11-01" }));
  await assertFails(updateDoc(root, { "orderProfiles.common": { revision: 2, separate: true } }));
  const beforeClear = (await catalog()).byLot.get("a");
  await store.saveOrderProfile(beforeClear, { description: "", packaging: null, packages: 1 });
  const cleared = { description: "", packaging: null, packages: 1, revision: 2 };
  assert.deepEqual((await getDoc(root)).data().orderProfiles.common,cleared);
  await assertFails(setDoc(root, { ...fields, productId: "a", orderProfiles: { common: shared } }));
  await assertFails(setDoc(root, { ...fields, productId: "a", orderProfiles: { common: { ...shared, revision: 2 } } }));
  await assertSucceeds(updateDoc(doc(other, "odczynniki", "a"), { expiry: "2028-03-02", lotNumber: "POPRAWIONA",
    orderDescription: "Stare pole edytowane przez v42", orderPackages: 5 }));
  assert.deepEqual((await getDoc(root)).data().orderProfiles.common,cleared);
});

test("an existing unversioned profile survives old writes and can start its first revision", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const root = doc(db, "odczynniki", "existing-purchase");
  const fields = { name: "Wzorzec", group: "II-2/1", usage: "Okresowy", received: "", expiry: "", timestamp: 1, ordered: false };
  const profile = { description: "Poprzednio zapisany opis", packaging: null, packages: 3, separate: true };
  await testEnvironment.withSecurityRulesDisabled((context) =>
    setDoc(doc(context.firestore(), "odczynniki", root.id), { ...fields, orderProfiles: { periodic: profile } }));
  await assertSucceeds(updateDoc(root, { expiry: "2028-01-10" }));
  await assertFails(updateDoc(root, { "orderProfiles.periodic": { revision: 1, description: "", packaging: null, packages: 1 } }));
  const data = (await getDoc(root)).data();
  const entry = indexOrderCatalog([{ ...data, id: root.id }]).byLot.get(root.id);
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  await store.saveOrderProfile(entry, { ...profile, description: "Korekta opisu" });
  const periodic = { ...profile, description: "Korekta opisu", revision: 1 };
  const regular = { description: "B".repeat(4000), packaging: { amount: quantity("100","ml"),unit: "ml" }, packages: 6, revision: 1 };
  const common = { description: "C".repeat(4000), packaging: null, packages: 1, revision: 1 };
  await assertSucceeds(updateDoc(root, { "orderProfiles.regular": regular }));
  await assertSucceeds(updateDoc(root, { "orderProfiles.common": common }));
  await assertFails(updateDoc(root, { orderProfiles: { periodic } }));
  await assertFails(updateDoc(root, { "orderProfiles.common": { ...common, revision: 2 }, "orderProfiles.regular": { ...regular, revision: 2 } }));
  await assertSucceeds(updateDoc(root, { "orderProfiles.periodic": { ...periodic, description: "O".repeat(4000), revision: 2 } }));
  await assertSucceeds(updateDoc(root, { lotNumber: "NUMER", expiry: "2028-01-11" }));
  assert.deepEqual((await getDoc(root)).data().orderProfiles, { common, regular, periodic: { ...periodic, description: "O".repeat(4000), revision: 2 } });
});

test("emergency rules freeze shared profiles while orders and stock continue, and normal edits can resume", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, getDocFromServer, runTransaction, serverTimestamp });
  const root = doc(db, "odczynniki", "emergency");
  const amount = quantity("100", "ml");
  const fields = { name: "Wzorzec", group: "II-9/1", usage: "", received: "", expiry: "2028-11-01", timestamp: 1, ordered: false,
    packageAmount: amount, packageUnit: "ml", orderDescription: "Starsza specyfikacja" };
  await setDoc(root,fields);
  const entry = async () => indexOrderCatalog([{ ...(await getDoc(root)).data(), id: root.id }]).byLot.get(root.id);
  const profile = { description: "Aktualna specyfikacja SO₄²⁻", packaging: { amount, unit: "ml" }, packages: 2 };
  await store.saveOrderProfile(await entry(),profile);
  const switchLine = "return true; // order-profile-emergency-switch";
  const rules = await readFile(new URL("../firestore.rules", import.meta.url),"utf8");
  assert.equal(rules.split(switchLine).length,2);
  const emergency = await initializeTestEnvironment({ projectId, firestore: {
    rules: rules.replace(switchLine,"return false; // order-profile-emergency-switch"),
  } });
  try {
    await assert.rejects(store.saveOrderProfile(await entry(), { ...profile, packages: 3 }), /niedostępny/);
    await assertFails(updateDoc(root, { "orderProfiles.common.revision": 2 }));
    await assertFails(setDoc(root,fields));
    await assertFails(setDoc(doc(db,"odczynniki","new-with-profile"),{ ...fields, orderProfiles: { common: { ...profile, revision: 1 } } }));
    await assertSucceeds(updateDoc(root,{ lotNumber: "KOREKTA", expiry: "2028-12-01" }));
    const { orderDescription, ...lotFields } = fields;
    await store.receive([{ fields: { ...lotFields, productId: root.id, group: "II-9/2",
      lotNumber: "DOSTAWA", timestamp: 2 }, initial: amount }], "emergency-receipt");
    const { anchor } = (await getDoc(store.ref("events","emergency-receipt"))).data();
    await store.withdraw([{ lotId: anchor, productId: root.id, quantity: quantity("10","ml"), unit: "ml" }],{ id: "emergency-withdrawal" });
    assert.equal((await getDoc(store.ref("stock",anchor))).data().balance,quantity("90","ml"));
    const { description, size, unit, count } = orderDefaults(await entry());
    assert.equal(description,profile.description);
    const line = { productId: root.id, lotId: root.id, name: description, expiry: "2028-12-01", standardKind: "",
      amount: `${count} × ${size} ${unit}`, notes: "" };
    const word = Buffer.from(await createOrderDocx([line], "30.11.2026", "B. Joachim").arrayBuffer()).toString("utf8");
    assert.match(word,/Aktualna specyfikacja SO₄²⁻/);
    assert.ok(!word.includes(orderDescription));
    await assertSucceeds(setDoc(store.ref("orders","emergency-order"),{ date: "2026-11-30", requester: "B. Joachim",
      lines: [line], status: "generated", createdAt: serverTimestamp() }));
  } finally {
    const normal = await initializeTestEnvironment({ projectId, firestore: { rules } });
    await normal.cleanup();
    await emergency.cleanup();
  }
  assert.deepEqual((await entry()).profile,{ ...profile, revision: 1 });
  await store.saveOrderProfile(await entry(),{ ...profile, packages: 3 });
  assert.deepEqual((await entry()).profile,{ ...profile, packages: 3, revision: 2 });
});

test("invalid edits are rejected without corrupting an existing chemical", async () => {
  const database = testEnvironment.authenticatedContext(allowedUid).firestore();
  const reference = doc(database, "odczynniki", "protected");
  await assertSucceeds(setDoc(reference, {
    name: "Wzorzec testowy",
    group: "II-4/31",
    usage: "Test",
    received: "2026-07-01",
    expiry: "2027-07-01",
    timestamp: 1,
    ordered: false,
    category: "Wzorce",
  }));
  await assertFails(updateDoc(reference, { name: "" }));
  await assertFails(updateDoc(reference, { ordered: "tak" }));
  await assertFails(updateDoc(reference, { expiry: "2026-11-31" }));
  const unchanged = await assertSucceeds(getDoc(reference));
  assert.equal(unchanged.data().name, "Wzorzec testowy");
  assert.equal(unchanged.data().ordered, false);
  assert.equal(unchanged.data().expiry, "2027-07-01");
});

test("only active admin and operator access records authorize application data", async () => {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "app_users", "operator-user"), { active: true, role: "operator" });
    await setDoc(doc(context.firestore(), "app_users", "inactive-user"), { active: false, role: "admin" });
    await setDoc(doc(context.firestore(), "app_users", "unknown-role"), { active: true, role: "viewer" });
  });
  const operator = testEnvironment.authenticatedContext("operator-user").firestore();
  const inactive = testEnvironment.authenticatedContext("inactive-user").firestore();
  const unknownRole = testEnvironment.authenticatedContext("unknown-role").firestore();
  const data = {
    name: "Odczynnik",
    group: "VI-1/01",
    usage: "Test",
    received: "2026-08-28",
    expiry: "2027-08-28",
    timestamp: 1,
    ordered: false,
    category: "Odczynniki",
  };
  await assertSucceeds(setDoc(doc(operator, "odczynniki", "operator-write"), data));
  await assertFails(setDoc(doc(inactive, "odczynniki", "inactive-write"), data));
  await assertFails(setDoc(doc(unknownRole, "odczynniki", "unknown-write"), data));
});

test("legacy task shape remains updatable", async () => {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "harmonogram", "legacy"), {
      name: "Chrom",
      lab: "scieki",
      doneDate: "2025-12-26",
      lastDoneYear: null,
      timestamp: 1,
    });
  });
  const database = testEnvironment.authenticatedContext(allowedUid).firestore();
  await assertSucceeds(updateDoc(doc(database, "harmonogram", "legacy"), { doneDate: "2026-07-01" }));
});

test("order history accepts an approved requester alongside earlier history records", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const order = { date: "2026-11-26", status: "generated", createdAt: serverTimestamp(),
    lines: [{ productId: "catalog", lotId: "batch", name: "Wzorzec", amount: "50 ml", expiry: "2027-01-05", standardKind: "O" }] };
  await assertSucceeds(setDoc(doc(db, "magazyn_zamowienia", "legacy-order"), order));
  const current = doc(db, "magazyn_zamowienia", "requester-order");
  await assertSucceeds(setDoc(current, { ...order, requester: "K. Łoboda" }));
  await assertFails(setDoc(doc(db, "magazyn_zamowienia", "outside-list"), { ...order, requester: "Inna osoba" }));
  await assertFails(updateDoc(current, { requester: "M. Piasecka" }));
  await assertSucceeds(updateDoc(current, { status: "ordered", orderedAt: serverTimestamp() }));
  assert.equal((await getDoc(current)).data().requester, "K. Łoboda");
});

test("linked receipts advance only one order line and cannot be counted twice", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const root = { name: "Odczynnik", group: "VI-1", usage: "", received: "", expiry: "", timestamp: 1, ordered: true,
    category: "Odczynniki", packageUnit: "g", packageAmount: quantity("25", "g") };
  const rootRef = doc(db, "odczynniki", "root");
  await setDoc(rootRef, root);
  const order = store.ref("orders", "linked");
  const other = store.ref("orders", "other");
  const original = { name: root.name, productId: "root", lotId: "root", amount: "2 × 25 g", packages: 2 };
  for (const target of [order, other]) {
    await setDoc(target, { lines: [original], date: "2026-11-26", status: "generated", requester: "B. Joachim", createdAt: serverTimestamp() });
    await updateDoc(target, { status: "ordered", orderedAt: serverTimestamp() });
  }
  await assertFails(updateDoc(order, { deliveries: { 0: { received: 1, complete: false } }, lastReceipt: "invented" }));
  const receive = (id, orderId = "linked") => store.receive([{ fields: { ...root, ordered: false, lotNumber: id,
    productId: "root" }, initial: root.packageAmount }], id, { orderId, lineIndex: 0, kind: "", complete: false });
  await assertSucceeds(receive("partial"));
  await assertSucceeds(receive("partial"));
  assert.deepEqual((await getDoc(order)).data().deliveries[0], { received: 1, complete: false });
  assert.equal((await getDoc(other)).data().deliveries, undefined);
  await assertSucceeds(receive("final"));
  assert.deepEqual((await getDoc(order)).data().deliveries[0], { received: 2, complete: true });
  assert.deepEqual((await getDoc(order)).data().lines, [original]);
  assert.deepEqual((await getDoc(store.ref("events", "final"))).data().details.delivery, { orderId: "linked", lineIndex: 0, complete: true });
  assert.equal((await getDoc(rootRef)).data().ordered, true);
  await assert.rejects(receive("extra"), /już rozliczona/);
  assert.equal((await getDoc(store.ref("events", "extra"))).exists(), false);
});

test("legacy order progress can be linked to the same register product without changing the source bottle ID", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createInventoryStore(db, { collection, doc, runTransaction, serverTimestamp });
  const product = { name: "Odczynnik", group: "VI-2", usage: "", received: "", expiry: "", timestamp: 1, ordered: false,
    category: "Odczynniki", packageUnit: "g", packageAmount: quantity("25", "g") };
  for (const id of ["catalog", "old"]) await setDoc(doc(db, "odczynniki", id), product);
  const order = store.ref("orders", "legacy");
  await setDoc(order, { date: "2026-11-26", createdAt: serverTimestamp(), status: "generated",
    lines: [{ name: product.name, productId: "old", lotId: "old", amount: "2 × 25 g" }] });
  await updateDoc(order, { status: "ordered", orderedAt: serverTimestamp() });
  await assertSucceeds(store.receive([{ fields: { ...product, productId: "catalog", lotNumber: "Lot" }, initial: product.packageAmount }],
    "old-receipt", { orderId: "legacy", lineIndex: 0, kind: "", complete: true }));
  assert.deepEqual((await getDoc(order)).data().deliveries[0], { received: 1, complete: false });
  assert.deepEqual((await getDoc(doc(db, "odczynniki", "old"))).data(), product);
});

test("two clients competing for the final delivery create only one receipt and one lot", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const secondDb = testEnvironment.authenticatedContext(allowedUid).firestore();
  const firestore = { collection, doc, runTransaction, serverTimestamp };
  const first = createInventoryStore(db, firestore);
  const second = createInventoryStore(secondDb, firestore);
  const root = { name: "Odczynnik", group: "VI-3", usage: "", received: "", expiry: "", timestamp: 1, ordered: false,
    category: "Odczynniki", productId: "root", packageUnit: "g", packageAmount: quantity("25", "g") };
  await setDoc(doc(db, "odczynniki", "root"), root);
  const order = first.ref("orders", "delivery");
  await setDoc(order, { date: "2026-11-26", createdAt: serverTimestamp(), status: "generated",
    lines: [{ name: root.name, productId: "root", lotId: "root", amount: "25 g", packages: 1 }] });
  await updateDoc(order, { status: "ordered", orderedAt: serverTimestamp() });
  const receive = (store, id) => store.receive([{ fields: { ...root, lotNumber: id, timestamp: 2 }, initial: root.packageAmount }],
    id, { orderId: "delivery", lineIndex: 0, kind: "", complete: false });
  const results = await Promise.allSettled([receive(first, "client-a"), receive(second, "client-b")]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const failure = results.find(({ status }) => status === "rejected").reason;
  assert.ok(["permission-denied", "aborted"].includes(failure.code) || /już rozliczona/.test(failure.message));
  assert.deepEqual((await getDoc(order)).data().deliveries[0], { received: 1, complete: true });
  assert.equal((await getDocs(collection(db, "odczynniki"))).size, 2);
  assert.equal((await getDocs(collection(db, "magazyn_partie"))).size, 1);
  assert.equal((await getDocs(collection(db, "magazyn_operacje"))).size, 1);
});

test("unknown collections and other access records are denied", async () => {
  const database = testEnvironment.authenticatedContext(allowedUid).firestore();
  await assertFails(setDoc(doc(database, "unknown", "one"), { value: true }));
  await assertFails(getDoc(doc(database, "app_users", "another-user")));
});


const waterFirestore = { doc, runTransaction };
const waterSelection = (key, year = 2026, extra = {}) => ({
  year, itemKey: key, origin: "plan", planVersion: waterPlan(year).controls.find((control) => control.key === key)?.planVersion, ...extra,
});
const waterDoc = (db, { year, origin, itemKey }) => doc(db, "harmonogram", waterAnnualId(year, origin, itemKey));
const finishWater = (date, expectedDate = null, note = "", expectedNote = "") =>
  ({ kind: "finish", date, expectedDate, note, expectedNote });

test("all 101 water controls are writable under their own catalogue version", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createWaterStore(db, waterFirestore, () => true);
  const controls = waterPlan(2026).controls;
  assert.equal(controls.length, 101);
  for (const { key } of controls) await assertSucceeds(store.save(waterSelection(key), finishWater("2026-09-16")));
  assert.equal((await getDocs(collection(db, "harmonogram"))).size, 101);
});

test("conductivity in wastewater uses the new version while v33 edits remain compatible", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createWaterStore(db, waterFirestore, () => true);
  const old = waterSelection("przewod-stud");
  await store.save(old, finishWater("2026-09-16", null, "Zapis v33"));
  const original = (await getDoc(waterDoc(db, old))).data();
  const newControl = waterSelection("przewod-sc");
  const target = waterDoc(db, newControl);
  await assertFails(setDoc(target, { ...original, itemKey: newControl.itemKey }));
  await assertSucceeds(store.save(newControl, finishWater("2026-09-20")));
  const saved = (await getDoc(target)).data();
  assert.equal(saved.planVersion, "woda-2026.2");
  await assertFails(deleteDoc(target));
  await assertFails(setDoc(target, { ...original, itemKey: newControl.itemKey, revision: 2 }));
  await assertFails(updateDoc(target, { doneDate: "2026-09-21" }));
  await assertFails(updateDoc(waterDoc(db, old), { planVersion: "woda-2026.2", revision: 2 }));
  await assertSucceeds(store.save(old, finishWater("2026-09-17", "2026-09-16", "Korekta", "Zapis v33")));
  assert.deepEqual((await getDoc(target)).data(), saved);
  assert.equal((await getDoc(waterDoc(db, old))).data().planVersion, "woda-2026.1");
});

test("two clients cannot silently overwrite a conductivity correction", async () => {
  const firstDb = testEnvironment.authenticatedContext(allowedUid).firestore();
  const secondDb = testEnvironment.authenticatedContext(allowedUid).firestore();
  const first = createWaterStore(firstDb, waterFirestore, () => true);
  const second = createWaterStore(secondDb, waterFirestore, () => true);
  const selection = waterSelection("przewod-sc");
  await first.save(selection, finishWater("2026-09-20", null, "Zapis pierwotny"));
  const results = await Promise.allSettled([
    first.save(selection, finishWater("2026-10-01", "2026-09-20", "Pierwsza korekta", "Zapis pierwotny")),
    second.save(selection, finishWater("2026-10-02", "2026-09-20", "Druga korekta", "Zapis pierwotny")),
  ]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const committed = (await getDoc(waterDoc(firstDb, selection))).data();
  assert.equal(committed.revision, 2);
  assert.equal(committed.note, results[0].status === "fulfilled" ? "Pierwsza korekta" : "Druga korekta");
  await assert.rejects(second.save(selection, finishWater("2026-10-03", "2026-09-20", "Nieaktualny formularz", "Zapis pierwotny")),
    /na innym urządzeniu/);
  assert.deepEqual((await getDoc(waterDoc(firstDb, selection))).data(), committed);
});

test("water annual rules protect against v31 partial writes, replacement and deletion", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const selection = waterSelection("barwa-spo");
  const target = waterDoc(db, selection);
  const store = createWaterStore(db, waterFirestore, () => true);
  await assertSucceeds(store.save(selection, finishWater("2026-05-03")));
  const today = (await getDoc(target)).data();
  assert.equal(today.revision, 1);
  await assertFails(updateDoc(target, { doneDate: null }));
  await assertFails(updateDoc(target, { doneDate: "2026-06-01" }));
  await assertFails(deleteDoc(target));
  await assertFails(setDoc(target, { name: "Starszy formularz", lab: "woda", doneDate: null, timestamp: 1 }));
  await assertFails(updateDoc(target, { year: "2027", revision: 2 }));
  await assertFails(updateDoc(target, { doneDate: "2026-02-29", revision: 2 }));
  await assertFails(updateDoc(target, { doneDate: "2027-03-03", revision: 2 }));
  await assertFails(updateDoc(target, { revision: 2, measurements: { [randomUUID()]: "2026-03-03" } }));
  const anonymous = testEnvironment.authenticatedContext("outsider").firestore();
  await assertFails(getDoc(waterDoc(anonymous, selection)));
  await assertSucceeds(store.save(selection, finishWater("2026-06-01", "2026-05-03")));
  await assertSucceeds(store.save(selection, finishWater(null, "2026-06-01")));
  assert.equal((await getDoc(target)).data().doneDate, null);
});

test("water records retain dates and history while separating years, matrix and method", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const store = createWaterStore(db, waterFirestore, () => true);
  const legacyTask = { lab: "woda", name: "Azot Amonowy woda podziemna", category: "Probkobranie", timestamp: 1, doneDate: "2026-01-05" };
  await setDoc(doc(db, "harmonogram", "old-source"), legacyTask);
  const plan = waterSelection("amon-stud");
  const manual = { year: 2026, origin: "manual", itemKey: "old-source" };
  await assertSucceeds(store.save(manual, finishWater("2026-04-05")));
  await assertSucceeds(store.save(plan, finishWater("2026-04-05")));
  assert.equal((await getDoc(waterDoc(db, plan))).data().doneDate, "2026-04-05");
  assert.deepEqual((await getDoc(doc(db, "harmonogram", "old-source"))).data(), legacyTask);
  const next = waterSelection("amon-stud", 2027, { legacyTaskId: "old-source" });
  const other = waterSelection("amon-spo", 2027);
  await assertSucceeds(store.save(next, finishWater("2027-01-02")));
  await assertSucceeds(store.save(other, finishWater("2027-01-03")));
  assert.equal((await getDoc(waterDoc(db, plan))).data().doneDate, "2026-04-05");
  assert.equal((await getDoc(waterDoc(db, next))).data().doneDate, "2027-01-02");
  assert.equal((await getDoc(waterDoc(db, next))).data().legacyTaskId, "");
  assert.equal((await getDoc(waterDoc(db, other))).data().doneDate, "2027-01-03");
  await assertFails(setDoc(waterDoc(db, waterSelection("unknown")), { ...(await getDoc(waterDoc(db, other))).data(),
    year: "2026", itemKey: "unknown", revision: 1, doneDate: null }));
});

for (const key of ["siar-g-dol", "siar-g-gor"]) {
  test("two operators safely share the sixth measurement and corrections for " + key, async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "app_users", "second"), { active: true, role: "operator" });
    });
    const a = testEnvironment.authenticatedContext(allowedUid).firestore();
    const b = testEnvironment.authenticatedContext("second").firestore();
    const first = createWaterStore(a, waterFirestore, () => true);
    const second = createWaterStore(b, waterFirestore, () => true);
    const selection = waterSelection(key);
    const add = () => ({ kind: "add", id: randomUUID(), date: "2026-04-06" });
    const repeated = add();
    await Promise.all([first.save(selection, repeated), second.save(selection, repeated)]);
    assert.equal(Object.keys((await getDoc(waterDoc(a, selection))).data().measurements).length, 1);
    for (let index = 1; index < 5; index++) await first.save(selection, add());
    const competing = await Promise.allSettled([first.save(selection, add()), second.save(selection, add())]);
    assert.equal(competing.filter(({ status }) => status === "fulfilled").length, 1);
    const before = (await getDoc(waterDoc(a, selection))).data();
    assert.equal(Object.keys(before.measurements).length, 6);
    await assertFails(updateDoc(waterDoc(a, selection), { revision: before.revision + 1, measurements: { ...before.measurements, [randomUUID()]: repeated.date } }));
    assert.equal(waterCompleted(key, before), true);
    await second.save(selection, { kind: "remove", id: repeated.id, expectedDate: repeated.date });
    const corrected = (await getDoc(waterDoc(a, selection))).data();
    assert.equal(Object.keys(corrected.measurements).length, 5);
    assert.equal(corrected.doneDate, null);
    assert.equal(waterCompleted(key, corrected), false);
    await first.save(selection, finishWater("2026-04-07"));
    assert.equal(waterCompleted(key, (await getDoc(waterDoc(a, selection))).data()), true);
    await assert.rejects(first.save(selection, { kind: "remove", id: repeated.id, expectedDate: repeated.date }));
    assert.equal((await getDoc(waterDoc(a, waterSelection(key === "siar-g-dol" ? "siar-g-gor" : "siar-g-dol")))).exists(), false);
  });
}

test("sulphate measurement records are independent across both controls and all three years", async () => {
  const db = testEnvironment.authenticatedContext(allowedUid).firestore();
  const first = createWaterStore(db, waterFirestore, () => true);
  const secondDb = testEnvironment.authenticatedContext(allowedUid).firestore();
  const second = createWaterStore(secondDb, waterFirestore, () => true);
  const lower = waterSelection("siar-g-dol");
  const upper = waterSelection("siar-g-gor");
  const existingId = randomUUID();
  const add = (year, id = randomUUID()) => ({ kind: "add", id, date: year + "-04-06" });
  await first.save(lower, add(2026, existingId));
  const original = (await getDoc(waterDoc(db, lower))).data();
  await Promise.all([first.save(upper, add(2026)), second.save(upper, add(2026))]);
  const upperBase = (await getDoc(waterDoc(db, upper))).data();
  assert.equal(Object.keys(upperBase.measurements).length, 2);
  assert.deepEqual((await getDoc(waterDoc(db, lower))).data(), original);
  for (const year of [2027, 2028]) {
    for (const key of ["siar-g-dol", "siar-g-gor"]) {
      const selection = waterSelection(key, year);
      assert.equal((await getDoc(waterDoc(db, selection))).exists(), false);
      await first.save(selection, add(year));
      assert.deepEqual(Object.values((await getDoc(waterDoc(db, selection))).data().measurements), [year + "-04-06"]);
    }
  }
  await assertFails(updateDoc(waterDoc(db, upper), { revision: upperBase.revision + 1, measurements: { [randomUUID()]: "2027-04-06" } }));
  const edit = { kind: "edit", id: existingId, expectedDate: "2026-04-06", date: "2026-04-07" };
  await second.save(lower, edit);
  await assert.rejects(first.save(lower, edit), /na innym urządzeniu/);
  assert.deepEqual((await getDoc(waterDoc(db, lower))).data().measurements, { [existingId]: "2026-04-07" });
  assert.deepEqual((await getDoc(waterDoc(db, upper))).data(), upperBase);
});

test("losing the connection does not enqueue a water change or clear a saved date", async () => {
  const a = testEnvironment.authenticatedContext(allowedUid).firestore();
  const b = testEnvironment.authenticatedContext(allowedUid).firestore();
  const selection = waterSelection("chlorki-dol");
  const store = createWaterStore(a, waterFirestore, () => true);
  await store.save(selection, finishWater("2026-04-15"));
  let checks = 0;
  const interrupted = createWaterStore(a, waterFirestore, () => ++checks === 1);
  await assert.rejects(interrupted.save(selection, finishWater(null, "2026-04-15")), /Brak połączenia/);
  assert.equal((await getDoc(waterDoc(b, selection))).data().doneDate, "2026-04-15");
  await store.save(selection, finishWater("2026-04-17", "2026-04-15"));
  assert.equal((await getDoc(waterDoc(b, selection))).data().doneDate, "2026-04-17");
});


test("one measurement key has exactly one identifier and one calendar date", async () => {
  const database = testEnvironment.authenticatedContext(allowedUid).firestore();
  const selection = waterSelection("siar-g-dol");
  const target = waterDoc(database, selection);
  const store = createWaterStore(database, waterFirestore, () => true);
  const first = randomUUID();
  const second = randomUUID();
  const firstDate = "2026-03-04";
  const secondDate = "2026-03-05";
  await store.save(selection, { kind: "add", id: first, date: firstDate });
  await assertFails(updateDoc(target, { revision: 2, measurements: { [first]: firstDate + "_" + secondDate } }));
  await assertFails(updateDoc(target, { revision: 2, measurements: { [first + "_" + second]: firstDate } }));
  await assertFails(updateDoc(target, { revision: 2, measurements: { [first]: "2026-02-29" } }));
  await assertFails(updateDoc(target, { revision: 2, measurements: { [first]: "2027-03-04" } }));
  await store.save(selection, { kind: "add", id: second, date: firstDate });
  assert.deepEqual((await getDoc(target)).data().measurements, { [first]: firstDate, [second]: firstDate });
});

test("annual corrections and identity survive a v31 client deleting the legacy source", async () => {
  const database = testEnvironment.authenticatedContext(allowedUid).firestore();
  const legacy = doc(database, "harmonogram", "example-legacy-water");
  const name = "Azot amonowy woda podziemna";
  await setDoc(legacy, { name, lab: "woda", category: "Probkobranie", timestamp: 22, doneDate: "2026-01-05" });
  const store = createWaterStore(database, waterFirestore, () => true);
  const manual = { year: 2026, origin: "manual", itemKey: legacy.id };
  const plan = waterSelection("amon-stud");
  await store.save(manual, finishWater("2026-01-07", null, "Uwaga laboratoryjna"));
  await store.save(plan, finishWater("2026-01-07", null, "Uwaga laboratoryjna"));
  // A v32 client could associate the old task with this saved plan entry.
  await assertSucceeds(updateDoc(waterDoc(database, plan), { legacyTaskId: legacy.id, revision: 2 }));
  assert.equal((await getDoc(waterDoc(database, plan))).data().doneDate, "2026-01-07");
  await assertSucceeds(deleteDoc(legacy));
  await assertSucceeds(store.save(plan, finishWater("2026-01-09", "2026-01-07", "Korekta planu", "Uwaga laboratoryjna")));
  await assertSucceeds(store.save(manual, finishWater("2026-01-11", "2026-01-07", "Korekta ręczna", "Uwaga laboratoryjna")));
  const remembered = (await getDoc(waterDoc(database, manual))).data();
  assert.equal(remembered.taskName, name);
  assert.equal(remembered.taskCategory, "Probkobranie");
  assert.equal(remembered.doneDate, "2026-01-11");
  assert.equal((await getDoc(waterDoc(database, plan))).data().legacyTaskId, legacy.id);
  await assertFails(updateDoc(waterDoc(database, manual), { revision: remembered.revision + 1, taskName: "Inne zadanie" }));
  const unlinked = waterSelection("amon-spo");
  await store.save(unlinked, finishWater("2026-01-09"));
  await assertFails(updateDoc(waterDoc(database, unlinked), { legacyTaskId: legacy.id, revision: 2 }));
  await assert.rejects(store.save({ ...manual, year: 2027 }, finishWater("2027-01-02")), /Źródłowe zadanie Wody/);
});

const programDb = () => testEnvironment.authenticatedContext(allowedUid).firestore();
const programStore = (db, online = () => true) => createWaterStore(db, waterFirestore, online);
const programDoc = (db, id) => doc(db, "harmonogram", id);
const attemptControl = () => ({ operationId: randomUUID() });
const programDefinition = (fields) => ({ method: "chlorki", monitoring: "Porownania", title: "Kontrola między seriami", mode: "once", target: 1, ...fields });
const programSelection = (id, revision = 1, year = 2026) => ({ id, year, revision });
const executeWater = (date) => ({ kind: "add", id: randomUUID(), date });
const programRecords = async (db) => (await getDocs(collection(db, "harmonogram"))).docs.map((row) => ({ ...row.data(), id: row.id }));

test("each of the seventeen methods can receive controls with unique IDs isolated by year", async () => {
  const db = programDb(), store = programStore(db), plan = waterPlan(2026);
  const ids = [];
  for (const { key } of plan.methods) ids.push(await store.createControl(2026, programDefinition({ method: key }), attemptControl()));
  assert.deepEqual(ids, plan.methods.map((_, index) => waterProgramId(index + 1)));
  const next = attemptControl();
  const nextYear = await store.createControl(2027, programDefinition(), next);
  assert.equal(await store.createControl(2027, programDefinition(), next), nextYear);
  await store.createControl(2028, programDefinition({ method: "amon" }), attemptControl());
  const records = await programRecords(db);
  assert.deepEqual(waterProgramControls(2026, records).map(({ method }) => method), plan.methods.map(({ key }) => key));
  assert.deepEqual([2026, 2027, 2028].map((year) => waterPlan(year).controls.length + waterProgramControls(year, records).length), [118, 102, 102]);
  assert.equal((await getDoc(programDoc(db, waterProgramSequence))).data().sequence, 19);
});

test("a single annual control moves the same programme counter from 18/101 to 19/102 and back", async () => {
  const db = programDb(), store = programStore(db), source = waterPlan(2026).controls;
  for (const { key } of source.filter(({ key }) => !key.startsWith("siar-g")).slice(0, 18)) {
    await store.save(waterSelection(key), finishWater("2026-06-14"));
  }
  async function progress() {
    const records = await programRecords(db);
    const extra = waterProgramControls(2026, records);
    const states = new Map(records.map((row) => [row.id, row]));
    const controls = [...source, ...extra];
    return [controls.filter((control) => waterControlCompleted(control,
      states.get(control.mode ? control.key : waterAnnualId(2026, "plan", control.key)))).length, controls.length];
  }
  assert.deepEqual(await progress(), [18, 101]);
  const id = await store.createControl(2026, programDefinition(), attemptControl());
  assert.deepEqual(await progress(), [18, 102]);
  await store.changeControl(programSelection(id), { kind: "finish", date: "2026-05-11", note: "Sprawdzono" });
  assert.deepEqual(await progress(), [19, 102]);
  await store.changeControl(programSelection(id, 2), { kind: "finish", date: "2026-05-12", note: "Korekta" });
  assert.equal((await getDoc(programDoc(db, id))).data().doneDate, "2026-05-12");
  await store.changeControl(programSelection(id, 3), { kind: "finish", date: null });
  assert.deepEqual(await progress(), [18, 102]);
  await store.changeControl(programSelection(id, 4), { kind: "delete" });
  assert.deepEqual(await progress(), [18, 101]);
  assert.equal((await getDoc(programDoc(db, id))).exists(), false);
});

test("simultaneous allocations by two operators never reuse a number or create a second copy on retry", async () => {
  const db = programDb(), second = programDb(), a = programStore(db), b = programStore(second);
  const tokens = [attemptControl(), attemptControl()];
  const stores = [a, b];
  const definitions = [programDefinition(), programDefinition({ title: "Kontrola na drugim kliencie" })];
  const competing = await Promise.allSettled(stores.map((store, index) => store.createControl(2026, definitions[index], tokens[index])));
  assert.ok(competing.some(({ status }) => status === "fulfilled"));
  const ids = [];
  for (const [index, outcome] of competing.entries()) {
    const id = await stores[index].createControl(2026, definitions[index], tokens[index]);
    if (outcome.status === "fulfilled") assert.equal(id, outcome.value);
    ids.push(id);
    await assert.rejects(stores[index].createControl(2026, { ...definitions[index], title: "Zmieniony szkic" }, tokens[index]), /zmieniła się/);
  }
  assert.deepEqual(ids.sort(), [waterProgramId(1), waterProgramId(2)]);
  assert.equal((await getDocFromServer(programDoc(db, waterProgramSequence))).data().sequence, 2);
});

test("multi-run controls support counts 3, 6, 10, 20, 50 and the technical limit without carrying results across years", async () => {
  const db = programDb(), store = programStore(db);
  for (const count of [3, 6, 10, 20, 50, waterProgramTargetLimit]) {
    const id = await store.createControl(2028, programDefinition({ mode: "repeat", target: count }), attemptControl());
    const target = programDoc(db, id);
    let revision = 1;
    for (let n = 0; n < count; n++) await store.changeControl(programSelection(id, revision++, 2028), executeWater("2028-02-29"));
    const complete = (await getDoc(target)).data();
    assert.equal(Object.keys(complete.measurements).length, count);
    assert.ok(Buffer.byteLength(JSON.stringify(complete)) < 8192);
    assert.equal(waterControlCompleted(complete, complete), true);
    await assert.rejects(store.changeControl(programSelection(id, revision, 2028), executeWater("2028-02-29")), /wymagany cel/);
    if (count === 3) {
      await assert.rejects(store.changeControl(programSelection(id, revision, 2028), {
        kind: "definition", title: complete.title, mode: "repeat", target: 2,
      }), /przed zmniejszeniem/);
      await assert.rejects(store.changeControl(programSelection(id, revision, 2028), {
        kind: "definition", title: complete.title, mode: "once", target: 1,
      }), /przed zmianą sposobu/);
      await store.changeControl(programSelection(id, revision++, 2028), {
        kind: "definition", title: "Korekta nazwy", mode: "repeat", target: 4,
      });
      const increased = (await getDoc(target)).data();
      assert.equal(waterControlCompleted(increased, increased), false);
      assert.deepEqual(increased.measurements, complete.measurements);
      await store.changeControl(programSelection(id, revision++, 2028), executeWater("2028-03-01"));
      const measurementId = Object.keys(complete.measurements)[0];
      await store.changeControl(programSelection(id, revision++, 2028), {
        kind: "edit", id: measurementId, expectedDate: "2028-02-29", date: "2028-02-28",
      });
      await store.changeControl(programSelection(id, revision++, 2028), {
        kind: "remove", id: measurementId, expectedDate: "2028-02-28",
      });
      const corrected = (await getDoc(target)).data();
      assert.equal(waterControlCompleted(corrected, corrected), false);
      assert.equal(corrected.measurements[measurementId], undefined);
    }
    await store.changeControl(programSelection(id, revision, 2028), { kind: "delete" });
    assert.equal((await getDoc(target)).exists(), false);
  }
  assert.deepEqual(waterProgramControls(2027, await programRecords(db)), []);
});

test("rules bind creation to the advancing sequence, protect old IDs and validate types, count and dates", async () => {
  const db = programDb(), store = programStore(db);
  const token = attemptControl();
  const id = await store.createControl(2026, programDefinition({ mode: "repeat", target: 3 }), token);
  const target = programDoc(db, id), sequence = programDoc(db, waterProgramSequence);
  const saved = (await getDoc(target)).data();
  const nextId = programDoc(db, waterProgramId(2));
  const validNext = { ...saved, serial: 2, creationId: randomUUID() };
  await assertFails(setDoc(nextId, validNext));
  await assertFails(updateDoc(sequence, { sequence: 2 }));
  await assertFails(updateDoc(sequence, { sequence: 0 }));
  await assertFails(deleteDoc(sequence));
  await assertFails(setDoc(target, { name: "Poprzedni klient", category: "Probkobranie", lab: "woda", timestamp: 1, doneDate: null }));
  for (const fields of [{ method: "unknown" }, { year: "2025" }, { year: "2026", monitoring: "Manual" }, { target: 101 },
    { title: " \n " }, { title: "x".repeat(201) }, { creationId: "old" }, { serial: 1 }, { revision: 2 },
    { measurements: { [randomUUID()]: "2026-01-01" } }, { doneDate: "2026-01-01" }, { actualResult: 1 }]) {
    const batch = writeBatch(db);
    batch.update(sequence, { sequence: 2 });
    batch.set(nextId, { ...validNext, ...fields });
    await assertFails(batch.commit());
  }
  assert.equal((await getDoc(sequence)).data().sequence, 1);
  assert.equal((await getDoc(nextId)).exists(), false);
  const a = randomUUID(), b = randomUUID();
  for (const fields of [{ method: "amon" }, { year: "2027" }, { creationId: randomUUID() }, { target: 0 },
    { measurements: { [a]: "2026-02-29" } }, { measurements: { [a]: "2027-01-01" } },
    { measurements: { [a]: 20260604 } }, { measurements: { [a + "_" + b]: "2026-06-04" } },
    { measurements: { [a]: "2026-06-04", [b]: "2026-06-05" } }, { doneDate: "2026-06-04" }]) {
    await assertFails(updateDoc(target, { revision: 2, ...fields }));
  }
  const anonymous = testEnvironment.unauthenticatedContext().firestore();
  await assertFails(getDoc(programDoc(anonymous, id)));
  await assertFails(updateDoc(programDoc(anonymous, id), { revision: 2, title: "Zmiana" }));
  await store.changeControl(programSelection(id), { kind: "delete" });
  await assertFails(setDoc(target, saved));
  await assert.rejects(store.createControl(2026, programDefinition({ mode: "repeat", target: 3 }), token), /zmieniła się/);
  await assert.rejects(store.changeControl(programSelection(id), executeWater("2026-06-04")), /zmieniła się/);
  assert.equal(await store.createControl(2026, programDefinition(), attemptControl()), waterProgramId(2));
  assert.equal((await getDoc(target)).exists(), false);
});

test("two clients cannot overwrite a completion or repeat a command after it was undone", async () => {
  const db = programDb(), secondDb = programDb(), a = programStore(db), b = programStore(secondDb);
  const id = await a.createControl(2026, programDefinition({ mode: "repeat", target: 3 }), attemptControl());
  const target = programDoc(secondDb, id);
  const one = executeWater("2026-08-04"), two = executeWater("2026-08-05");
  const operations = await Promise.allSettled([a.changeControl(programSelection(id), one), b.changeControl(programSelection(id), two)]);
  assert.equal(operations.filter(({ status }) => status === "fulfilled").length, 1);
  const accepted = operations[0].status === "fulfilled" ? one : two;
  const other = accepted === one ? two : one;
  await b.changeControl(programSelection(id), accepted);
  assert.deepEqual((await getDocFromServer(target)).data().measurements, { [accepted.id]: accepted.date });
  await b.changeControl(programSelection(id, 2), other);
  await a.changeControl(programSelection(id, 3), { kind: "remove", id: accepted.id, expectedDate: accepted.date });
  await assert.rejects(b.changeControl(programSelection(id), accepted), /zmieniła się/);
  assert.deepEqual((await getDocFromServer(target)).data().measurements, { [other.id]: other.date });

  const competing = await Promise.allSettled([
    a.changeControl(programSelection(id, 4), { kind: "delete" }),
    b.changeControl(programSelection(id, 4), { kind: "definition", title: "Zmieniono", mode: "repeat", target: 10 }),
  ]);
  assert.equal(competing.filter(({ status }) => status === "fulfilled").length, 1);
  if (competing[1].status === "fulfilled") {
    assert.deepEqual((await getDocFromServer(target)).data().measurements, { [other.id]: other.date });
    await a.changeControl(programSelection(id, 5), { kind: "delete" });
  }
  assert.equal((await getDocFromServer(target)).exists(), false);
});

test("an interrupted water write leaves the allocation and executions intact and succeeds with the same attempt after reconnect", async () => {
  const db = programDb(), second = programDb(), a = programStore(db);
  let checks = 0;
  const interrupted = programStore(db, () => ++checks === 1);
  const attempt = attemptControl();
  await assert.rejects(interrupted.createControl(2026, programDefinition(), attempt), /Brak połączenia/);
  assert.equal((await getDocFromServer(programDoc(second, waterProgramSequence))).exists(), false);
  const id = await a.createControl(2026, programDefinition(), attempt);
  const target = programDoc(second, id);
  checks = 0;
  await assert.rejects(interrupted.changeControl(programSelection(id), { kind: "finish", date: "2026-05-04" }), /Brak połączenia/);
  await disableNetwork(db);
  try {
    await assert.rejects(programStore(db, () => false).changeControl(programSelection(id), { kind: "finish", date: "2026-05-04" }), /Brak połączenia/);
    assert.equal((await getDocFromServer(target)).data().doneDate, null);
  } finally {
    await enableNetwork(db);
  }
  await a.changeControl(programSelection(id), { kind: "finish", date: "2026-05-04" });
  assert.equal((await getDocFromServer(target)).data().doneDate, "2026-05-04");
});

test("emergency rules keep existing controls readable and executable while suspending management", async () => {
  const source = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");
  const emergencyRules = source.replace("return true; // water-program-emergency-switch", "return false; // water-program-emergency-switch");
  assert.notEqual(source, emergencyRules);
  const db = programDb(), store = programStore(db);
  const id = await store.createControl(2026, programDefinition(), attemptControl());
  const control = (await getDoc(programDoc(db, id))).data();
  const emergency = await initializeTestEnvironment({ projectId: "demo-elab-water-v45-fallback", firestore: { rules: emergencyRules } });
  try {
    await emergency.clearFirestore();
    await emergency.withSecurityRulesDisabled(async (context) => {
      const target = context.firestore();
      await setDoc(doc(target, "app_users", allowedUid), { active: true, role: "operator" });
      await setDoc(programDoc(target, id), control);
      await setDoc(programDoc(target, waterProgramSequence), { sequence: 1 });
    });
    const target = emergency.authenticatedContext(allowedUid).firestore(), fallback = programStore(target);
    assert.equal(waterProgramControls(2026, await programRecords(target)).length, 1);
    await assertFails(fallback.createControl(2026, programDefinition(), attemptControl()));
    await assertFails(fallback.changeControl(programSelection(id), { kind: "definition", title: "Nie zapisuj", mode: "once", target: 1 }));
    await assertFails(fallback.changeControl(programSelection(id), { kind: "delete" }));
    await fallback.changeControl(programSelection(id), { kind: "finish", date: "2026-03-05" });
    assert.equal((await getDoc(programDoc(target, id))).data().doneDate, "2026-03-05");
    await fallback.save(waterSelection("barwa-spo"), finishWater("2026-03-05"));
  } finally {
    await emergency.cleanup();
  }
});
