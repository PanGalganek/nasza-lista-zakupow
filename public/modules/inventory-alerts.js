import { calculateCalendarDays, formatPolishDate, parseLocalDate } from "../utils.js?v=50";
import { createButton, createElement } from "./ui.js?v=50";
import { compatibleUnits, formatQuantity, stockLevel, units } from "./inventory-quantity.js?v=50";
import { indexOrderCatalog, legacyCatalogKey, orderStatus, standardKind } from "./inventory-items.js?v=50";
import { batchLabel, button, details, orderBadge } from "./inventory-ui.js?v=50";

const categories = [
  ["expired", "Przekroczony termin ważności"],
  ["expiring", "Kończący się termin ważności"],
  ["low", "Niski stan magazynowy"],
  ["warning", "Ostrzegawczy stan magazynowy"],
];
const tabs = [
  ["review", "Do rozpatrzenia"],
  ["orders", "Wygenerowane zamówienia"],
  ["spare", "Posiadają zapas"],
];

const warsawCalendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit" });
export const warsawDate = (now = new Date()) => warsawCalendar.format(now);
const backupLabel = (part) => [part.group, part.lotNumber && part.lotNumber !== part.group && part.lotNumber]
  .filter(Boolean).join(" · ") || "bez numeru";

function sameSpareVariant(lot, other) {
  const identity = legacyCatalogKey(lot);
  const otherIdentity = legacyCatalogKey(other);
  const unit = lot.stock?.unit || lot.packageUnit;
  const otherUnit = other.stock?.unit || other.packageUnit;
  return (!identity || !otherIdentity || identity === otherIdentity)
    && (!units[unit] || !units[otherUnit] || compatibleUnits(unit, otherUnit))
    && ["name", "producer", "formula", "cas"].every((field) => {
      const read = (part) => String(part[field] ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("pl");
      const first = read(lot);
      const second = read(other);
      return !first || !second || first === second;
    });
}

function confirmedSpare({ stock }) {
  return stock?.status === "active" && Number.isSafeInteger(stock.initial) && stock.initial > 0
    && Number.isSafeInteger(stock.balance) && stock.balance > 0 && Boolean(units[stock.unit]);
}

export function expiryDaysLabel(days) {
  const amount = Math.abs(days);
  const duration = `${amount} ${amount === 1 ? "dzień" : "dni"}`;
  if (days === 0) return "Termin upływa dzisiaj";
  return days < 0 ? `Po terminie o ${duration}` : `Pozostało ${duration}`;
}

export function warningGroups(lots, threshold, today = new Date(), variantFor) {
  const result = Object.fromEntries(categories.map(([key]) => [key, []]));
  const byVariant = new Map();
  if (!variantFor) {
    const { byLot } = indexOrderCatalog(lots);
    variantFor = (lot) => byLot.get(lot.id);
  }
  const daysLeft = new Map();
  const current = warsawDate(today);
  const calendarDay = parseLocalDate(current);
  for (const lot of lots) {
    const id = variantFor(lot)?.key ?? lot.id;
    if (!byVariant.has(id)) byVariant.set(id, []);
    byVariant.get(id).push(lot);
    daysLeft.set(lot.id, calculateCalendarDays(calendarDay, parseLocalDate(lot.expiry)));
  }
  for (const lot of lots) {
    const cutoff = typeof threshold === "function" ? threshold(lot) : threshold;
    const days = daysLeft.get(lot.id);
    const level = stockLevel(lot.stock);
    const candidates = byVariant.get(variantFor(lot)?.key ?? lot.id);
    const validAlternatives = candidates.filter((other) => other.id !== lot.id
      && daysLeft.get(other.id) !== null && daysLeft.get(other.id) >= 0 && sameSpareVariant(lot, other));
    const later = validAlternatives.filter((other) => daysLeft.get(other.id) > cutoff);
    const expiryBackup = later.find(confirmedSpare);
    const stockBackup = validAlternatives.find(confirmedSpare);
    const unknown = (other) => !other.stock || (other.stock.status === "active" && other.stock.initial == null);
    const possibleBackup = later.find(unknown);
    const possibleStockBackup = validAlternatives.find(unknown);
    if (days !== null && days < 0) result.expired.push({ lot, days, backup: expiryBackup, possibleBackup, otherBackup: stockBackup, retire: true });
    else if (days !== null && days <= cutoff) result.expiring.push({ lot, days, backup: expiryBackup, possibleBackup, otherBackup: stockBackup });
    if (level?.color === "red") result.low.push({ lot, backup: stockBackup, possibleBackup: possibleStockBackup, retire: lot.stock.balance === 0 });
    if (level?.color === "yellow") result.warning.push({ lot, backup: stockBackup, possibleBackup: possibleStockBackup });
  }
  for (const group of [result.expired, result.expiring]) group.sort((a, b) => a.days - b.days);
  for (const group of [result.low, result.warning]) group.sort((a, b) =>
    stockLevel(a.lot.stock).percent - stockLevel(b.lot.stock).percent);
  return result;
}

export function alertOrderStatus(entries, lot, variantId = lot.productId || lot.id) {
  const kind = standardKind(lot);
  return orderStatus(entries.filter(({ line }) => line.lotId === lot.id
    && (!line.productId || [variantId, lot.productId || lot.id].includes(line.productId))
    && (!line.standardKind || line.standardKind === kind)
    && (!line.expiry || line.expiry === lot.expiry)), lot);
}

export function classifyInventoryWarnings(groups, statusFor) {
  const result = { review: [], orders: [], spare: [] };
  const statuses = new Map();
  for (const [category] of categories) {
    for (const warning of groups[category]) {
      const { lot, retire, backup } = warning;
      if (!statuses.has(lot.id)) statuses.set(lot.id, statusFor(lot));
      const status = statuses.get(lot.id);
      const ordered = status.state === "generated" || status.state === "ordered";
      const tab = retire ? "review" : ordered ? "orders" : backup ? "spare" : "review";
      result[tab].push({ ...warning, category, status, selectable: !ordered && !backup });
    }
  }
  return result;
}

export function createInventoryAlerts(container, inventory, { newLot, openPosition, toggleOrder }) {
  const alertSelections = new Map();
  const expanded = new Map();
  let selected = "review";
  let lpByItem;
  let warnings;

  const capture = () => ({
    tab: selected,
    categories: new Map([...container.querySelectorAll("details[data-warning]")]
      .map((element) => [element.dataset.warning, element.open])),
  });

  function removeSelections(keep = () => false) {
    for (const [key, id] of alertSelections) {
      if (keep(key, id)) continue;
      if (inventory.orderSelections.get(key) === id) inventory.orderSelections.delete(key);
      alertSelections.delete(key);
    }
  }

  function paint() {
    if (!warnings) return;
    const focusedTab = document.activeElement?.dataset.alertTab;
    const tabsBar = createElement("div", "lab-alert-tabs");
    tabsBar.setAttribute("role", "group");
    tabsBar.setAttribute("aria-label", "Zakładki Centrum ostrzeżeń");
    for (const [key, label] of tabs) {
      const tab = button(label, () => {
        if (key === selected) return;
        expanded.set(selected, capture().categories);
        removeSelections();
        selected = key;
        paint();
        container.querySelector(`[data-alert-tab="${key}"]`).focus({ preventScroll: true });
      });
      tab.dataset.alertTab = key;
      tab.setAttribute("aria-pressed", String(key === selected));
      const count = createElement("span", "lab-count", String(warnings[key].length));
      count.dataset.alertCount = key;
      tab.append(count);
      tabsBar.append(tab);
    }
    const panel = createElement("div", "lab-alert-items");
    panel.dataset.alertPanel = selected;
    container.replaceChildren(tabsBar, panel);
    if (focusedTab) container.querySelector(`[data-alert-tab="${focusedTab}"]`)?.focus({ preventScroll: true });
    const displayed = warnings[selected];
    if (!displayed.length) panel.append(createElement("p", "lab-empty", "Brak ostrzeżeń w tej zakładce."));
    const checked = [];
    const sync = () => {
      for (const [input, key, id] of checked) input.checked = inventory.orderSelections.get(key) === id;
    };
    const select = (key, id) => {
      inventory.orderSelections.set(key, id);
      alertSelections.set(key, id);
    };
    if (selected === "review" && displayed.some(({ selectable }) => selectable)) {
      const visible = () => checked.filter(([input]) => input.closest("details").open);
      const selectAll = button("Zaznacz wszystkie", () => {
        const selectedVariants = new Set();
        for (const [, key, id] of visible()) {
          if (selectedVariants.has(key)) continue;
          select(key, id);
          selectedVariants.add(key);
        }
        sync();
      });
      const update = () => { selectAll.disabled = !visible().length; };
      panel.addEventListener("toggle", update, true);
      panel.append(selectAll);
      queueMicrotask(update);
    }

    for (const [category, label] of categories) {
      const items = displayed.filter((item) => item.category === category);
      if (!items.length) continue;
      const section = details(`${label} (${items.length})`);
      section.classList.add("lab-alert-category");
      section.dataset.warning = category;
      section.open = expanded.get(selected)?.get(category) ?? container.parentElement?.id === "warningScreen";
      for (const { lot, days, backup, possibleBackup, otherBackup, retire, status, selectable } of items) {
        const variant = inventory.orderVariant(lot);
        const row = createElement("div", "lab-alert-row");
        row.dataset.alertLot = lot.id;
        if (selectable && selected === "review") {
          const checkbox = createElement("input");
          checkbox.type = "checkbox";
          checkbox.setAttribute("aria-label", `Dodaj do zamówienia: ${batchLabel(lot)}`);
          checkbox.addEventListener("change", () => {
            if (checkbox.checked) select(variant.key, lot.id);
            else if (inventory.orderSelections.get(variant.key) === lot.id) {
              inventory.orderSelections.delete(variant.key);
              alertSelections.delete(variant.key);
            }
            sync();
          });
          checked.push([checkbox, variant.key, lot.id]);
          row.append(checkbox);
        }

        const body = createElement("div", "lab-alert-info");
        const lp = lpByItem.get(lot.id);
        body.append(createElement("strong", "", [lp && `LP ${lp}`, batchLabel(lot)].filter(Boolean).join(" · ")));
        if (days !== undefined) body.append(createElement("span", "", `Ważność do ${formatPolishDate(lot.expiry)} · ${expiryDaysLabel(days)}`));
        if (days === undefined && lot.stock) body.append(createElement("span", "", `Dostępne ${formatQuantity(lot.stock.balance, lot.stock.unit)}`));
        if (retire) body.append(createElement("span", "lab-muted", "Zamknij lub wycofaj partię"));
        if (backup) {
          body.append(createElement("span", "lab-muted", `Partia zapasowa ${backupLabel(backup)} · ważna do ${formatPolishDate(backup.expiry)} · dostępne ${formatQuantity(backup.stock.balance, backup.stock.unit)}`));
        } else if (possibleBackup) {
          body.append(createElement("span", "lab-muted", "Możliwa partia zapasowa. Ustal jej stan i sprawdź potrzebę zakupu."));
        } else if (status.state === "idle") {
          body.append(createElement("span", "lab-muted", "Sprawdź potrzebę zakupu"));
        }
        if (variant.conflicts.length) body.append(createElement("span", "lab-muted", "Sprawdź sprzeczne dane zamówieniowe."));
        if (otherBackup && !backup) body.append(createElement("span", "lab-muted", `Dostępna inna partia ${backupLabel(otherBackup)} · ważna do ${formatPolishDate(otherBackup.expiry)}`));
        body.append(orderBadge(status, lot.ordered && status.state === "ordered" && !status.order ? () => toggleOrder(lot) : null,
          { showStatusText: true }));
        const actions = createElement("div", "lab-alert-actions");
        actions.append(
          createButton("Nowa partia", `Nowa partia: ${lot.group || lot.name}`, () => newLot(lot, lp), "lab-button"),
          createButton("Otwórz pozycję", `Otwórz pozycję: ${batchLabel(lot)}`, () => openPosition(lot), "lab-button"),
        );
        if (selectable) actions.append(button("Oznacz jako zamówione", () => toggleOrder(lot)));
        if (retire) actions.append(...inventory.archiveActions(lot));
        row.append(body, actions);
        section.append(row);
      }
      panel.append(section);
    }
    sync();
    if (displayed.length) {
      const orders = createElement("button", "lab-button", "Przejdź do zamówień");
      orders.type = "button";
      orders.dataset.route = "inventory/orders";
      panel.append(orders);
    }
    container.classList.remove("hidden");
  }

  return {
    capture,
    show(position) {
      selected = position?.tab || "review";
      expanded.clear();
      if (position) expanded.set(selected, position.categories);
      paint();
    },
    render(lots, threshold, numbers) {
      expanded.set(selected, capture().categories);
      lpByItem = numbers;
      warnings = classifyInventoryWarnings(warningGroups(lots, threshold, undefined, inventory.orderVariant),
        (lot) => alertOrderStatus(inventory.orderEntriesForLot(lot.id), lot, inventory.orderVariant(lot).product.id));
      const eligible = new Map();
      for (const { lot, selectable } of warnings.review) {
        if (selectable) eligible.set(lot.id, inventory.orderVariant(lot).key);
      }
      removeSelections((key, id) => eligible.get(id) === key);
      for (const number of document.querySelectorAll("[data-warning-number]")) number.textContent = String(warnings.review.length);
      paint();
    },
  };
}
