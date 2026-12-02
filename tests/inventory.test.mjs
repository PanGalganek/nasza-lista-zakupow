import test from "node:test";
import assert from "node:assert/strict";
import { compatibleUnits, matchesInventorySearch, quantity, scaledQuantity, stockLevel } from "../public/modules/inventory-quantity.js";
import { allocateIngredients, groupRecipesByMethod, recipeIngredients, usedPreparationLots } from "../public/modules/inventory-recipes.js";
import { movementProductOptions, outgoingAmount } from "../public/modules/inventory-history.js";
import { productStatistics, statisticsQuantity, statisticsRange } from "../public/modules/inventory-statistics-data.js";
import { calculateTheory } from "../public/modules/inventory-theory.js";
import { alertOrderStatus, classifyInventoryWarnings, expiryDaysLabel, warningGroups, warsawDate } from "../public/modules/inventory-alerts.js";
import { createOrderDocx, orderColumns } from "../public/modules/inventory-docx.js";
import { indexCatalog, indexOrderCatalog, legacyCatalogKey, lotOptions, orderStatus, readableLotNames, standardKind } from "../public/modules/inventory-items.js";
import { orderDefaults, orderRequesters, suggestedOrderLot } from "../public/modules/inventory-orders.js";

test("movement options use registration prefixes, full names and numeric order within each product category", () => {
  const inputs = [
    { id: "s54", category: "Wzorce", group: "II-54/17", name: "Wzorzec SO4" },
    { id: "r40", category: "Odczynniki", group: "VI-40", name: "Sodu salicylan cz.d.a." },
    { id: "s15", category: "Wzorce", group: "II-15/22", name: "Wzorzec SO4", producer: "OUM Łódź" },
    { id: "s2", category: "Wzorce", group: "II-2/8", name: "Wzorzec Ca 1000 mg/l", lotNumber: "XYZ" },
    { id: "r9", category: "Odczynniki", group: "II-9", name: "Odczynnik cz.d.a.", expiry: "2027-01-01" },
  ];
  assert.deepEqual(movementProductOptions(inputs.map((item) => [item.id, item])).map(({ id, category, label }) => [id, category, label]), [
    ["s2", "Wzorce", "II-2 · Wzorzec Ca 1000 mg/l"],
    ["s15", "Wzorce", "II-15 · Wzorzec SO4"],
    ["s54", "Wzorce", "II-54 · Wzorzec SO4"],
    ["r9", "Odczynniki", "II-9 · Odczynnik cz.d.a."],
    ["r40", "Odczynniki", "VI-40 · Sodu salicylan cz.d.a."],
  ]);
});

test("movement options disambiguate equal labels without merging distinct catalog identities", () => {
  const root = { id: "o", group: "II-15/22", name: "Wzorzec SO4", category: "Wzorce", usage: "Okresowy" };
  const regular = { ...root, id: "b", group: "II-15/23", usage: "Bieżący" };
  const remaining = { ...root, id: "later", group: "II-15/24", productId: "o" };
  const { products } = indexCatalog([root, regular, remaining]);
  const choices = movementProductOptions([...products].map(([id, { product }]) => [id, product]));
  assert.deepEqual(choices.map(({ id, label }) => [id, label]), [
    ["b", "II-15 · Wzorzec SO4 · Wariant 1"], ["o", "II-15 · Wzorzec SO4 · Wariant 2"],
  ]);
  assert.deepEqual(products.get("o").lots.map(({ id }) => id), ["o", "later"]);
});

test("quantities convert exactly and colours use the unrounded ratio", () => {
  assert.equal(quantity("0,5", "kg"), quantity("500", "g"));
  assert.equal(quantity("0.001", "l"), quantity("1000", "µl"));
  assert.equal(compatibleUnits("g", "ml"), false);
  assert.throws(() => quantity("0.5", "szt."), /dokładność/);
  assert.throws(() => scaledQuantity(1, 250, 100), /dokładnoś/);
  for (const [balance, color] of [[500, "green"], [251, "green"], [250, "yellow"], [126, "yellow"], [125, "red"], [0, "red"]]) {
    assert.equal(stockLevel({ initial: 500, balance }).color, color);
  }
  assert.equal(stockLevel(null), null);
});

test("inventory search supports names without Polish accents and multiple fragments", () => {
  assert.equal(matchesInventorySearch("zelaz LOT", "Żelazo", "LOT001"), true);
  assert.equal(matchesInventorySearch("hydroksylo", "chlorowodorek hydroksyloaminy"), true);
});

test("legacy bottles are grouped by register and commercial identity without overwriting IDs", () => {
  const root = { id: "first", group: "VI-84", name: "Odczynnik A cz.d.a.", category: "Odczynniki", timestamp: 1 };
  const sibling = { ...root, id: "second", timestamp: 2, packageAmount: 25000000, packageUnit: "g" };
  const other = { ...root, id: "other", group: "VI-53" };
  const differentGrade = { ...root, id: "grade", name: "Odczynnik A 99%" };
  const initial = indexCatalog([root, sibling, other, differentGrade]);
  assert.equal(initial.products.size, 3);
  assert.equal(initial.aliases.get(sibling.id), root.id);
  const received = { ...sibling, id: "recent", productId: root.id, group: "VI-84/2" };
  const later = indexCatalog([{ ...root, productId: root.id }, sibling, received]);
  assert.deepEqual(later.products.get(root.id).lots.map(({ id }) => id), ["first", "recent", "second"]);
  assert.equal(indexCatalog([{ ...root, producer: "A" }, { ...sibling, producer: "B" }]).products.size, 2);
  assert.equal(indexCatalog([{ ...root, productId: root.id }, { ...sibling, productId: sibling.id }]).products.size, 2);
  assert.equal(indexCatalog([{ ...root, category: "Wzorce", usage: "Okresowy" }, { ...sibling, category: "Wzorce", usage: "Bieżący" }]).products.size, 2);
  const names = readableLotNames([root, sibling]);
  assert.match(names.get("first"), /Partia bez numeru.*Opakowanie 1/);
  assert.match(names.get("second"), /Partia bez numeru.*Opakowanie 2/);
});

test("preparation prefers bottles with valid withdrawals, followed by expiry and receipt date", () => {
  const stock = { status: "active", balance: quantity("25", "g"), unit: "g" };
  const lots = [
    { id: "early", stock, expiry: "2027-01-02", received: "2026-02-01" },
    { id: "older", stock, expiry: "2027-01-02", received: "2026-01-01" },
    { id: "used", stock, expiry: "2027-05-02", received: "2026-01-01" },
    { id: "expired", stock, expiry: "2025-01-02" },
    { id: "unknown", expiry: "2027-01-01" },
  ];
  const ingredients = [{ name: "A", unit: "g", quantity: quantity("1", "g"), productId: "older" }];
  const used = usedPreparationLots([
    { id: "a", kind: "withdrawal", changes: { early: {} } },
    { id: "b", kind: "preparation", changes: { used: {}, expired: {} } },
    { kind: "reversal", details: { originalId: "a" } },
  ]);
  const choose = (manual, history) => allocateIngredients(ingredients, () => lots, manual, "2026-11-26", history).requests[0];
  assert.equal(choose({}, used).lotId, "used");
  assert.equal(choose({ 0: "early" }, used).lotId, "early");
  assert.equal(choose({}).lotId, "older");
  assert.equal(choose({}, used).productId, "used");
});

test("order badges distinguish generated documents, pending partial delivery and fulfilled lines", () => {
  const order = { status: "generated", date: "2026-11-26" };
  const entries = [{ order, index: 0 }];
  assert.equal(orderStatus(entries, {}).state, "generated");
  order.status = "ordered";
  order.deliveries = { 0: { received: 1, complete: false } };
  assert.equal(orderStatus(entries, {}).state, "ordered");
  order.deliveries[0].complete = true;
  assert.equal(orderStatus(entries, { ordered: true }).state, "idle");
  assert.equal(orderStatus([], { ordered: true }).state, "ordered");
});

test("withdrawal aggregates only the remaining balance at retirement and accounts for reversals", () => {
  const operations = [["receipt", 0, 500], ["preparation", 500, 490], ["preparation", 490, 465],
    ["reversal", 465, 490], ["withdrawal", 490, 465], ["withdrawn", 465, 0]];
  const outgoing = operations.map(([kind, before, after]) => outgoingAmount({ kind }, { before, after }));
  assert.deepEqual(outgoing, [null, 10, 25, -25, 25, 465]);
  assert.equal(outgoing.reduce((sum, value) => sum + (value || 0), 0), 500);
  assert.equal(outgoingAmount({ kind: "withdrawn" }, { before: null, after: null }), null);
});

test("recipe groups share the original records and show empty methods and unassigned recipes", () => {
  const methods = [["a", "Metoda A"], ["b", "Metoda B"], ["empty", "Pusta metoda"]];
  const shared = { id: "shared", methods: ["a", "b", "a"] };
  const unassigned = { id: "unassigned", methods: [] };
  const legacy = { id: "legacy", methods: ["missing"] };
  const groups = groupRecipesByMethod(methods, [shared, unassigned, legacy]);
  assert.deepEqual(groups.map(({ id, name, recipes }) => [id, name, recipes.map((recipe) => recipe.id)]), [
    ["a", "Metoda A", ["shared"]],
    ["b", "Metoda B", ["shared"]],
    ["empty", "Pusta metoda", []],
    [null, "Nieprzypisane", ["unassigned", "legacy"]],
  ]);
  assert.equal(groups[0].recipes[0], groups[1].recipes[0]);
  assert.deepEqual(groupRecipesByMethod(methods, [shared]).map(({ id }) => id), ["a", "b", "empty"]);
});

test("preparation scales each ingredient and allocates the earliest usable batches", () => {
  const recipe = { baseVolume: 100, scalable: true, ingredients: [
    { name: "A", productId: "a", unit: "g", quantity: quantity("10", "g") },
    { name: "B", productId: "b", unit: "ml", quantity: quantity("1", "ml") },
    { name: "Woda", productId: "", unit: "ml", quantity: quantity("20", "ml") },
  ] };
  const makeLot = (id, expiry, unit, amount) => ({ id, expiry, stock: { status: "active", unit, balance: quantity(amount, unit) } });
  const lots = {
    a: [makeLot("later", "2029-01-02", "g", "30"), makeLot("first", "2029-01-01", "g", "15"), makeLot("expired", "2026-01-01", "g", "100")],
    b: [makeLot("b", "", "ml", "5")],
  };
  const ingredients = recipeIngredients(recipe, 250);
  for (const [index, volume] of [50, 100, 250, 500, 1000].entries()) {
    const scaled = recipeIngredients(recipe, volume);
    assert.equal(scaled[0].quantity, quantity([5, 10, 25, 50, 100][index], "g"));
    assert.equal(scaled[1].quantity, quantity([0.5, 1, 2.5, 5, 10][index], "ml"));
  }
  assert.throws(() => recipeIngredients({ ...recipe, scalable: false }, 250), /objętości/);
  const plan = allocateIngredients(ingredients, (id) => lots[id], {}, "2027-01-01");
  assert.deepEqual(plan.requests.map(({ lotId }) => lotId), ["first", "later", "b"]);
  assert.equal(plan.requests[1].quantity, quantity("10", "g"));
  assert.throws(() => allocateIngredients(ingredients, (id) => lots[id].filter((lot) => lot.id !== "b"), {}, "2027-01-01"), /Za mało/);
});

test("125 determinations calculates 12.5 g without changing inventory", () => {
  const recipe = { id: "one", name: "Roztwór testowy", baseVolume: 100, version: 1,
    ingredients: [{ productId: "a", name: "Składnik A", unit: "g", quantity: quantity("10", "g") }] };
  const result = calculateTheory([{ target: "recipe", key: "one", unit: "ml", quantity: quantity("1", "ml") }], new Map([["one", recipe]]), 125);
  assert.equal(result.solutions[0].quantity, quantity("125", "ml"));
  assert.equal(result.commercial[0].quantity, quantity("12.5", "g"));
  assert.equal(result.solutions[0].recipeVersion, 1);
});

test("the total determination count keeps the legacy quantities and rounding for every ingredient", () => {
  const recipe = { id: "solution", name: "Roztwór", version: 2, baseVolume: 100,
    ingredients: [{ productId: "trace", name: "Ślad", unit: "mg", quantity: 150 }] };
  const usage = [
    { target: "product", key: "solid", name: "Składnik stały", unit: "g", quantity: quantity("0.1", "g") },
    { target: "product", key: "liquid", name: "Składnik ciekły", unit: "ml", quantity: quantity("2.5", "ml") },
    { target: "recipe", key: recipe.id, unit: "µl", quantity: quantity("1000", "µl") },
  ];
  const calculate = (count) => calculateTheory(usage, new Map([[recipe.id, recipe]]), count);
  const result = calculate(26);
  assert.deepEqual(result, calculate([20, 1, 2, 1, 2].reduce((sum, value) => sum + value, 0)));
  assert.deepEqual(result.commercial.map(({ quantity }) => quantity), [2_600_000, 65_000_000, 39]);
  assert.equal(result.solutions[0].quantity, quantity("26", "ml"));
  assert.deepEqual(calculate(1).commercial.map(({ quantity }) => quantity), [100_000, 2_500_000, 2]);
  assert.deepEqual(calculate(125).commercial.map(({ quantity }) => quantity), [12_500_000, 312_500_000, 188]);
  assert.equal(calculateTheory([usage[0]], new Map(), 1_000_000).commercial[0].quantity, 100_000_000_000);
  for (const invalid of [NaN, 0, -1, 2.5, 1_000_001]) assert.throws(() => calculate(invalid), /od 1 do miliona/);
});

test("expiry and quantity warnings retain linked backup information", () => {
  const a = { id: "a", productId: "p", name: "A", expiry: "2026-11-23", stock: { initial: 500, balance: 125, status: "active", unit: "g" } };
  const b = { id: "b", productId: "p", name: "A", expiry: "2027-10-01", stock: { initial: 500, balance: 500, status: "active", unit: "g" } };
  const signals = warningGroups([a, b], 40, new Date(2026, 10, 25));
  assert.equal(signals.expired[0].backup.id, "b");
  assert.equal(signals.low[0].lot.id, "a");
  assert.equal(signals.warning.length, 0);
  const unknown = warningGroups([{ ...a, stock: undefined }, { ...b, stock: undefined }], 40, new Date(2026, 10, 25));
  assert.equal(unknown.expired[0].possibleBackup.id, "b");
  assert.equal(unknown.expired[0].backup, undefined);
  assert.deepEqual([unknown.low.length, unknown.warning.length], [0, 0]);
});

test("alert tabs partition each cause once and keep retirement visible with orders and spare stock", () => {
  const stock = (balance) => ({ initial: 100, balance, status: "active", unit: "ml" });
  const date = new Date("2026-11-25T10:00:00Z");
  const old = { id: "old", productId: "root", name: "Wzorzec", group: "II-1/1", expiry: "2026-11-24", stock: stock(20) };
  const fresh = { ...old, id: "fresh", group: "II-1/2", expiry: "2027-04-01", stock: stock(100) };
  const empty = { ...old, id: "empty", group: "II-1/3", expiry: "2027-04-01", stock: stock(0) };
  const line = { lotId: old.id, productId: old.productId, expiry: old.expiry };
  const groups = warningGroups([old, fresh, empty], 40, date);
  const order = { status: "generated", date: "2026-11-22" };
  const status = (lot) => alertOrderStatus([{ line, order, index: 0 }], lot);
  const partition = classifyInventoryWarnings(groups, status);
  const keys = (rows) => rows.map(({ category, lot }) => `${category}:${lot.id}`);
  assert.deepEqual(keys(partition.review), ["expired:old", "low:empty"]);
  assert.deepEqual(keys(partition.orders), ["low:old"]);
  assert.deepEqual(keys(partition.spare), []);
  assert.equal(new Set(Object.values(partition).flatMap(keys)).size, Object.values(groups).flat().length);
  order.status = "ordered";
  order.deliveries = { 0: { received: 1, complete: false } };
  assert.equal(status(old).state, "ordered");
  order.deliveries[0] = { received: 2, complete: true };
  assert.equal(status(old).state, "idle");
  assert.deepEqual(keys(classifyInventoryWarnings(groups, status).spare), ["low:old"]);
  assert.deepEqual(keys(classifyInventoryWarnings(warningGroups([old, fresh], 40, date), status).review), ["expired:old"]);
});

test("orders suppress procurement alerts only for their current lot and distinguish O and B", () => {
  const lot = { id: "a", name: "Wzorzec", category: "Wzorce", usage: "okresowy", expiry: "2027-01-15" };
  const order = { status: "generated", date: "2026-11-22" };
  const status = (fields, part = lot) => alertOrderStatus([{ line: { lotId: "a", standardKind: "O", expiry: lot.expiry, ...fields }, order, index: 0 }], part).state;
  assert.equal(status({}), "generated");
  assert.equal(status({ lotId: "b" }), "idle");
  assert.equal(status({ lotId: undefined }), "idle");
  assert.equal(status({ standardKind: "B" }), "idle");
  assert.equal(status({ productId: "different-product" }), "idle");
  assert.equal(status({ expiry: "2026-11-02" }), "idle");
  assert.equal(alertOrderStatus([], { ...lot, ordered: true }).state, "ordered");
  assert.equal(alertOrderStatus([], { ...lot, ordered: false }).state, "idle");
});

test("the dashboard review count can be four of nineteen or zero", () => {
  const expiring = Array.from({ length: 19 }, (_, id) => ({ lot: { id }, ...(id >= 12 && id < 15 && { backup: {} }) }));
  const classify = (statusFor) => classifyInventoryWarnings({ expired: [], expiring, low: [], warning: [] }, statusFor);
  const tabs = classify(({ id }) => ({ state: id < 12 ? "generated" : "idle" }));
  assert.deepEqual(Object.values(tabs).map((rows) => rows.length), [4, 12, 3]);
  assert.equal(classify(() => ({ state: "ordered" })).review.length, 0);
});

test("only known positive stock in a valid matching spare moves procurement alerts", () => {
  const date = new Date("2026-11-25T10:00:00Z");
  const stock = { initial: 100, balance: 100, status: "active", unit: "ml" };
  const lot = { id: "a", productId: "product", name: "Wzorzec 1 mg/l", group: "II-1/1", usage: "okresowy", producer: "A", expiry: "2026-12-01", stock };
  const backup = { ...lot, id: "b", group: "II-1/2", expiry: "2027-04-01" };
  const group = (other) => classifyInventoryWarnings(warningGroups([lot, other], 40, date), () => ({ state: "idle" }));
  assert.equal(group(backup).spare[0].backup.id, "b");
  for (const invalid of [{ expiry: "" }, { expiry: "2026-11-20" }, { expiry: "2026-12-03" }, { id: "different", productId: "other", group: "II-2/1" },
    { producer: "B" }, { name: "Wzorzec 10 mg/l" }, { usage: "bieżący" }, { stock: { ...stock, balance: 0 } },
    { stock: { ...stock, status: "withdrawn" } }, { stock: { ...stock, unit: "g" } }, { stock: undefined }]) {
    assert.ok(group({ ...backup, ...invalid }).review.some(({ lot: item }) => item.id === lot.id));
  }
  const unknown = group({ ...backup, stock: { ...stock, initial: null, balance: null } });
  assert.equal(unknown.review.find(({ lot: item }) => item.id === lot.id).possibleBackup.id, "b");
  assert.equal(group({ ...backup, stock: { ...stock, balance: 0 } }).spare.length, 0);
});

test("expiry alerts use Warsaw midnight and rank deadlines by urgency", () => {
  const now = new Date("2026-03-28T23:05:00Z");
  const lots = Object.entries({ next: "2026-03-30", near: "2026-03-28", later: "2026-04-03", today: "2026-03-29",
    overdue: "2026-03-19", distant: "2026-05-10", invalid: "2026-02-30" }).map(([id, expiry]) => ({ id, name: id, expiry }));
  const { expired, expiring } = warningGroups(lots, 40, now);
  assert.equal(warsawDate(new Date("2026-03-28T22:59:59Z")), "2026-03-28");
  assert.equal(warsawDate(now), "2026-03-29");
  assert.equal(warsawDate(new Date("2026-06-05T22:00:00Z")), "2026-06-06");
  assert.deepEqual(expired.map(({ lot, days }) => [lot.id, days]), [["overdue", -10], ["near", -1]]);
  assert.deepEqual(expiring.map(({ lot, days }) => [lot.id, days]), [["today", 0], ["next", 1], ["later", 5]]);
  assert.deepEqual([0, 1, 5, -1, -10].map(expiryDaysLabel),
    ["Termin upływa dzisiaj", "Pozostało 1 dzień", "Pozostało 5 dni", "Po terminie o 1 dzień", "Po terminie o 10 dni"]);
});

test("orders use the product purchasing profile and fall back to available legacy data", () => {
  const legacy = { name: "Wzorzec żelaza", producer: "Przykładowy producent" };
  const lots = [{ timestamp: 2, packageAmount: quantity("500", "g"), packageUnit: "g", orderPackages: 2 }];
  assert.deepEqual(orderDefaults({ product: legacy, lots: [], profile: {} }), { description: "Wzorzec żelaza Przykładowy producent", size: "", unit: "", count: 1 });
  assert.deepEqual(orderDefaults({ product: legacy, lots, profile: { packages: 2 } }), { description: "Wzorzec żelaza Przykładowy producent", size: "500", unit: "g", count: 2 });
  const description = "Wzorzec SO₄²⁻\nCertyfikat jakości";
  const profile = { description, packaging: { amount: quantity("125", "ml"), unit: "ml" }, packages: 4 };
  assert.deepEqual(orderDefaults({ product: legacy, lots, profile }), { description, size: "125", unit: "ml", count: 4 });
});

test("orders group matching lots and retain separate O and B variants", () => {
  const base = { name: "Wzorzec z certyfikatem", orderDescription: "Wzorzec Mn²⁺", category: "Wzorce", group: "II-4/1", usage: "Oznaczenia okresowe" };
  const a = { ...base, id: "a", expiry: "2027-01-05" };
  const b = { ...base, id: "b", group: "II-4/2", expiry: "2027-01-01" };
  const c = { ...base, id: "c", usage: "Kontrole bieżące", expiry: "2027-02-05" };
  const unknown = { ...base, id: "d", usage: "Oznaczenia okresowe i bieżące" };
  assert.equal(standardKind(unknown), "");
  assert.equal(standardKind({ ...c, category: "Odczynniki" }), "");
  assert.equal(legacyCatalogKey(a), legacyCatalogKey({ ...a, orderDescription: "Wzorzec Mn²⁺ 10 µg/L" }));
  const { items: groups, byLot } = indexOrderCatalog([a, b, c, unknown]);
  assert.equal(byLot.get(a.id).key, byLot.get(b.id).key);
  assert.notEqual(byLot.get(a.id).key, byLot.get(c.id).key);
  assert.deepEqual([...groups.values()].map(({ kind, lots }) => [kind, lots.map(({ id }) => id)]),
    [["O", ["a", "b"]], ["B", ["c"]], ["", ["d"]]]);
  assert.equal(suggestedOrderLot([a, b]).id, "b");
  assert.equal(suggestedOrderLot([a, { ...b, stock: { status: "used" } }]).id, "a");
  const linked = indexOrderCatalog([{ ...a, productId: "a", orderProfiles: {
    periodic: { description: "Specyfikacja O", packaging: null, packages: 1 },
    regular: { description: "Specyfikacja B", packaging: null, packages: 2 },
  } }, { ...c, productId: "a" }]);
  assert.equal(linked.items.size, 2);
  assert.equal(orderDefaults(linked.byLot.get(a.id)).description, "Specyfikacja O");
  assert.equal(orderDefaults(linked.byLot.get(c.id)).description, "Specyfikacja B");
});

test("older lots provide shared order fields without guessing disputed values", () => {
  const root = { id: "a", timestamp: 1, name: "Wzorzec testowy", category: "Wzorce", group: "II-24/17",
    orderDescription: "Próbka stężenia 1", orderPackaging: { amount: quantity("100", "ml"), unit: "ml" } };
  const peer = { id: "b", timestamp: 2, name: root.name, category: root.category, group: "II-24/18", orderPackages: 2 };
  const original = indexOrderCatalog([peer, root]);
  const entry = original.byLot.get(peer.id);
  assert.equal(entry, original.byLot.get(root.id));
  assert.deepEqual(orderDefaults(entry), { description: root.orderDescription, size: "100", unit: "ml", count: 2 });
  const different = { ...peer, orderDescription: "Próbka stężenia 2",
    orderPackaging: { amount: quantity("150", "ml"), unit: "ml" } };
  const disputed = indexOrderCatalog([different, root]).byLot.get(root.id);
  assert.equal(disputed.key, entry.key);
  assert.deepEqual(disputed.conflicts, ["description", "packaging"]);
  assert.deepEqual(disputed.profile, { packages: 2 });
  assert.equal(disputed.canSeparate, true);
  const resolved = { ...root, orderProfiles: { common: { description: root.orderDescription, packaging: null, packages: 3 } } };
  const fresh = { ...peer, id: "c", productId: root.id, group: "II-24/19", orderPackages: undefined };
  const after = indexOrderCatalog([resolved, different, fresh]);
  assert.equal(after.byLot.get(fresh.id).key, entry.key);
  assert.deepEqual(after.byLot.get(peer.id).conflicts, []);
  assert.equal(orderDefaults(after.byLot.get(peer.id)).count, 3);
  assert.equal(different.orderDescription, "Próbka stężenia 2");
  const separated = indexOrderCatalog([{ ...root, orderProfiles: { common: { separate: true } } }, different]);
  assert.equal(separated.items.size, 2);
  assert.equal(separated.byLot.get(peer.id).profile.description, different.orderDescription);
  assert.equal(indexOrderCatalog([{ ...root, cas: "A" }, { ...peer, cas: "B" }]).items.size, 2);
  assert.equal(indexOrderCatalog([{ ...root, productId: "a" }, { ...peer, productId: "b" }]).items.size, 2);
});

test("batch choices identify duplicate or unnamed lots and distinguish O from B", () => {
  const lot = { lotNumber: "", group: "II-4", expiry: "2027-01-05", category: "Wzorce", usage: "Wzorzec okresowy" };
  const entries = lotOptions([{ ...lot, id: "duplicate-a" }, { ...lot, id: "duplicate-b" }, { ...lot, id: "regular", usage: "Wzorzec bieżący" }]);
  assert.match(entries[0][1], /bez numeru.*\(O\).*05\.01\.2027.*ID duplicate-a/);
  assert.match(entries[1][1], /ID duplicate-b$/);
  assert.match(entries[2][1], /\(B\)/);
});

test("Word columns contain the requester, date, and only the known expiry and standard type", async () => {
  const separate = [
    { name: "Odczynnik", expiry: "2027-01-01", standardKind: "" },
    { name: "Wzorzec", expiry: "2027-01-05", standardKind: "O" },
    { name: "Wzorzec", expiry: "2027-02-05", standardKind: "B" },
    { name: "Wzorzec bez terminu", expiry: "", standardKind: "B" },
    { name: "Wzorzec bez informacji", expiry: "", standardKind: "" },
  ];
  const date = "26.11.2026";
  for (const requester of orderRequesters) {
    const columns = separate.map((line) => orderColumns(line, date, requester));
    assert.ok(columns.every((cells) => cells.length === 11 && cells[1] === `${requester}\n${date}`
      && cells[0] === "" && cells.slice(4, 10).every((text) => text === "")));
    assert.deepEqual(columns.map((cells) => cells[10]),
      ["Do\n01.01.2027", "Do\n05.01.2027\n(O)", "Do\n05.02.2027\n(B)", "(B)", ""]);
    const xml = new TextDecoder().decode(await createOrderDocx(separate, date, requester).arrayBuffer());
    assert.ok(xml.includes(`${requester}</w:t><w:br/><w:t xml:space="preserve">${date}`));
    assert.match(xml, /05\.01\.2027<\/w:t><w:br\/><w:t xml:space="preserve">\(O\)/);
    assert.match(xml, /05\.02\.2027<\/w:t><w:br\/><w:t xml:space="preserve">\(B\)/);
  }
  assert.equal(orderColumns({ name: "Archiwum", notes: "zapisane uwagi" }, date)[10], "zapisane uwagi");
});

test("Word order is an editable table with eleven cells and blank supplier and order number", async () => {
  const row = { name: "Pozycja & wzorzec", amount: "2 × 500 g", notes: "test" };
  const values = orderColumns(row, "25.11.2026");
  assert.equal(values.length, 11);
  assert.deepEqual(values.slice(4, 6), ["", ""]);
  const zip = new Uint8Array(await createOrderDocx([row], "25.11.2026").arrayBuffer());
  assert.deepEqual([...zip.slice(0, 4)], [80, 75, 3, 4]);
  const content = new TextDecoder().decode(zip);
  assert.equal([...content.matchAll(/<w:tc>/g)].length, 11);
  assert.match(content, /landscape/);
  assert.match(content, /Arial/);
  assert.match(content, /C00000/);
  assert.match(content, /Pozycja &amp; wzorzec/);
  assert.doesNotMatch(content, /w:documentProtection|w:headerReference|w:footerReference/);
});

test("Word description preserves lines, Unicode and the accepted table grid", async () => {
  const row = { name: "Zażółć gęślą jaźń · H₂SO₄\r\nCertyfikat & kontrola\n" + "Wymagania 10 µg/L. ".repeat(120), amount: "3 × 125 ml" };
  const content = new TextDecoder().decode(await createOrderDocx([row], "26.11.2026").arrayBuffer());
  assert.match(content, /H₂SO₄<\/w:t><w:br\/><w:t xml:space="preserve">Certyfikat &amp; kontrola<\/w:t><w:br\/>/);
  assert.doesNotMatch(content, /<w:cantSplit\/>/);
  assert.match(content, /Wymagania 10 µg\/L/);
  assert.deepEqual([...content.matchAll(/<w:gridCol w:w="(\d+)"/g)].map((match) => Number(match[1])),
    [454, 1417, 3855, 1247, 1106, 1389, 1247, 1049, 1219, 1162, 1191]);
  assert.equal([...content.matchAll(/<w:tc>/g)].length, 11);
});

function statisticsEvent(id, date, kind, lotId, before, after, unit = "g", details = {}, productId = "product") {
  return { id, kind, createdAt: { toDate: () => new Date(date) }, details, changes: {
    [lotId]: { productId, unit, before, after },
  } };
}

test("statistics use Polish calendar days and skip months before the first recorded operation", () => {
  const today = "2026-04-15";
  assert.deepEqual(statisticsRange("3", today), { from: "2026-02-01", to: today });
  assert.deepEqual(statisticsRange("6", today), { from: "2025-11-01", to: today });
  assert.deepEqual(statisticsRange("12", today), { from: "2025-05-01", to: today });
  assert.equal(statisticsRange("custom", today, "2026-04-01", "2026-04-16"), null);
  assert.equal(statisticsRange("custom", today, "2026-02-30", today), null);
  const range = statisticsRange("custom", today, "2025-11-01", "2026-03-31");
  const events = [
    statisticsEvent("start", "2026-01-31T23:20Z", "receipt", "lot", 0, 200_000_000),
    statisticsEvent("use", "2026-02-26T12:00Z", "withdrawal", "lot", 200_000_000, 140_000_000),
    statisticsEvent("other", "2026-02-26T12:00Z", "withdrawal", "different", 60_000_000, 0, "g", {}, "other-product"),
  ];
  const { groups } = productStatistics({ lots: [], events, calculations: [], matches: (id) => id === "product", range, today });
  assert.equal(groups[0].first, "2026-02-01");
  assert.deepEqual(groups[0].months.map(({ month, outgoing }) => [month, outgoing]), [["2026-02", 60_000_000n], ["2026-03", 0n]]);
  assert.equal(groups[0].average, 30_000_000);
  assert.equal(groups[0].horizons, undefined);
});

test("statistics reconcile net withdrawals and project only stock usable before expiry", () => {
  const today = "2026-04-01";
  const range = statisticsRange("custom", today, "2025-12-01", "2026-03-31");
  const events = [
    statisticsEvent("start", "2026-01-01T12:00Z", "receipt", "lot", 0, 300_000_000),
    statisticsEvent("use", "2026-01-07T12:00Z", "preparation", "lot", 300_000_000, 200_000_000, "g", { methodId: "method" }),
    statisticsEvent("correction", "2026-02-02T12:00Z", "reversal", "lot", 200_000_000, 300_000_000, "mg", { originalId: "use" }),
    statisticsEvent("writeoff", "2026-02-07T12:00Z", "withdrawn", "lot", 300_000_000, 0, "kg"),
  ];
  const lots = [
    { id: "lot", stock: { unit: "g", initial: 300_000_000, balance: 0, status: "withdrawn" } },
    { id: "old", expiry: "2026-03-31", stock: { unit: "g", initial: 50_000_000, balance: 50_000_000, status: "active" } },
    { id: "short", expiry: "2026-04-15", stock: { unit: "mg", initial: 100_000_000, balance: 100_000_000, status: "active" } },
    { id: "fresh", expiry: "2027-04-01", stock: { unit: "kg", initial: 200_000_000, balance: 200_000_000, status: "active" } },
    { id: "unknown" },
  ];
  const calculations = [{ date: "2026-01-20", methodId: "method", commercial: [{ productId: "product", unit: "mg", quantity: 25_000_000 }] }];
  const { groups: [mass], unknownStock } = productStatistics({ lots, events, calculations, matches: (id) => id === "product",
    range, today, method: "method" });
  assert.equal(mass.outgoing, 300_000_000n);
  assert.equal(mass.stock, 300_000_000n);
  assert.equal(mass.average, 100_000_000);
  assert.equal(mass.runway, 2.5);
  assert.deepEqual(mass.horizons, [3, 6, 12].map((months) => ({ months, demand: months * 100_000_000, usable: 250_000_000 })));
  assert.equal(mass.theoretical, 25_000_000n);
  assert.equal(mass.comparisonActual, 0n);
  assert.equal(unknownStock, true);
});

test("statistics separate dimensions and distinguish unknown stock, missing theory and a recorded zero", () => {
  const today = "2026-04-01";
  const range = statisticsRange("3", today);
  const events = [
    statisticsEvent("use", "2026-04-01T08:00Z", "withdrawal", "formerly-linked", 24_500_000, 24_000_000, "g", {}, "legacy-key"),
    statisticsEvent("liquid", "2026-04-01T08:00Z", "withdrawal", "formerly-linked", 990_000_000, 980_000_000, "ml", {}, "legacy-key"),
  ];
  const calculations = [{ date: today, commercial: [{ productId: "product", unit: "g", quantity: 0 }] }];
  const model = productStatistics({ lots: [{ id: "formerly-linked" }], events, calculations, matches: (id) => id === "product", range, today });
  assert.equal(model.unknownStock, true);
  assert.deepEqual(model.groups.map(({ dimension, outgoing, knownStock, theoretical }) => [dimension, outgoing, knownStock, theoretical]),
    [["masa", 500_000n, false, 0n], ["objętość", 10_000_000n, false, null]]);
  assert.equal(statisticsQuantity(24_500_000n, "masa"), "24,5 g");
  assert.equal(statisticsQuantity(450n, "masa"), "0,45 mg");
  assert.equal(statisticsQuantity(990_000_000n, "objętość"), "990 ml");
});

test("statistics aggregate legacy and total-only records without affecting actual stock or withdrawals", () => {
  const today = "2026-04-15";
  const events = [
    statisticsEvent("start", "2026-04-01T10:00Z", "receipt", "lot", 0, 100_000_000),
    statisticsEvent("use", "2026-04-02T10:00Z", "withdrawal", "lot", 100_000_000, 90_000_000),
  ];
  const old = { date: "2026-04-02", methodId: "method", count: 26, counts: [20, 1, 2, 1, 2],
    commercial: [{ productId: "product", unit: "g", quantity: 2_600_000 }] };
  const newer = { ...old, date: "2026-04-03", counts: [26, 0, 0, 0, 0] };
  const { groups: [mass] } = productStatistics({ lots: [
    { id: "lot", stock: { status: "active", initial: 100_000_000, balance: 90_000_000, unit: "g" } },
  ], events, calculations: [old, newer], matches: (id) => id === "product", range: statisticsRange("3", today), today });
  assert.equal(mass.theoretical, 5_200_000n);
  assert.equal(mass.stock, 90_000_000n);
  assert.equal(mass.outgoing, 10_000_000n);
  assert.deepEqual(old.counts, [20, 1, 2, 1, 2]);
});
