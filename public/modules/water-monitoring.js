import { formatPolishDate } from "../utils.js?v=48";
import { warsawDate } from "./inventory-alerts.js?v=48";
import { matchesInventorySearch } from "./inventory-quantity.js?v=48";
import { button, details, field, input, select } from "./inventory-ui.js?v=48";
import { byId, createElement, notify, setPositionOptions } from "./ui.js?v=48";
import { createWaterStore } from "./water-store.js?v=48";
import {
  firstWaterYear, waterAnnualId, waterCategory, waterControlCompleted, waterMeasurementTarget, waterMonitoringTypes,
  waterPlan, waterProgramControls, waterProgramExecutions, waterProgramTargetLimit, waterSamplingLabel, waterUsesMeasurements,
} from "./water-plan.js?v=48";

const currentYear = () => Number(warsawDate().slice(0, 4));
const dateLabel = (date) => formatPolishDate(date);
const percent = (done, total) => total ? Math.round(100 * done / total) : 0;
const measured = (control) => control.mode === "repeat" || waterUsesMeasurements(control.key);

function controlLabel({ title, category, boundary, limit, matrix }) {
  if (title) return title;
  if (category === "Probkobranie") return waterSamplingLabel(matrix);
  if (!boundary) return waterMonitoringTypes[category];
  const label = boundary === "gor" ? "Górna granica" : limit.includes("LOQ") ? "Granica oznaczalności" : "Dolna granica";
  return label + " · " + limit.replace(" (LOQ)", "");
}

export function createWaterMonitoring({ db, firestore, navigation }) {
  const store = createWaterStore(db, firestore);
  const methods = byId("waterMethods");
  const yearField = byId("waterYear");
  const searchField = byId("waterSearch");
  const position = byId("waterPosition");
  const categoryFilter = byId("waterFilter");
  const outstanding = byId("waterOutstanding");
  const addControl = byId("addWaterControl");
  let year;
  let records = [];
  let loaded = false;
  let catalogue;
  let displayedYear;
  let programShape = "";
  let cards = [];
  let selectedMethod = "";
  let focusControl = "";

  function reset() {
    year = currentYear();
    records = [];
    loaded = false;
    catalogue = undefined;
    displayedYear = undefined;
    programShape = focusControl = "";
    cards = [];
    selectedMethod = "";
    methods.replaceChildren();
    searchField.value = "";
    categoryFilter.value = "";
    outstanding.checked = false;
    yearField.onchange = () => {
      year = Number(yearField.value);
      focusControl = "";
      render();
    };
    searchField.oninput = applyFilters;
    categoryFilter.onchange = applyFilters;
    outstanding.onchange = applyFilters;
    position.onchange = () => selectMethod(position.value);
    addControl.onclick = chooseControlMethod;
    byId("clearWaterPosition").onclick = () => {
      selectMethod("");
      position.focus();
    };
    render();
  }

  function update(data) {
    records = data.filter((record) => record.lab === "woda" && record.category === waterCategory
      && ["plan", "program"].includes(record.origin));
    loaded = true;
    const scrollPosition = window.scrollY;
    render();
    if (!byId("tabContentWoda").hidden && window.scrollY !== scrollPosition) {
      window.scrollTo({ top: scrollPosition, behavior: "instant" });
    }
  }

  function saveDialog(form, title, save, { clear, onDismiss, destructive = false, management = false } = {}) {
    const feedback = createElement("p", "text-sm lab-muted");
    feedback.setAttribute("role", "status");
    const footer = createElement("div", "lab-dialog-actions");
    const submit = createElement("button", destructive ? "lab-button lab-button-danger" : "lab-button lab-button-primary",
      destructive ? "Usuń" : "Zapisz");
    submit.type = "submit";
    let pending = false;
    const cancel = button("Anuluj", () => navigation.close());
    async function commit(operation) {
      if (pending) return;
      pending = true;
      for (const control of form.querySelectorAll("button")) control.disabled = true;
      feedback.textContent = "Zapisywanie…";
      try {
        await operation();
        navigation.close(true);
        notify(destructive ? "Usunięto kontrolę." : "Zapisano kontrolę.");
      } catch (error) {
        if (management && error.code === "permission-denied") {
          feedback.textContent = "Zarządzanie kontrolami jest niedostępne lub dane planu się zmieniły. Otwórz formularz ponownie.";
        } else feedback.textContent = error.code && globalThis.navigator.onLine
          ? "Zapis nie został potwierdzony. Sprawdź połączenie lub odśwież dane i spróbuj ponownie." : error.message;
      } finally {
        pending = false;
        for (const control of form.querySelectorAll("button")) control.disabled = false;
      }
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (form.reportValidity()) commit(save);
    });
    if (clear) footer.append(button(clear.label, () => commit(clear.save)));
    footer.append(cancel, submit);
    form.append(feedback, footer);
    navigation.show(form, title, { busy: () => pending, onDismiss });
  }

  function edit(title, selection, action, { withNote = false, clear } = {}) {
    const form = createElement("form", "lab-stack");
    const now = warsawDate();
    const date = input("Data", action.date || (selection.year === currentYear() ? now : ""), "date");
    date.required = true;
    date.min = selection.year + "-01-01";
    date.max = selection.year === currentYear() ? now : selection.year + "-12-31";
    form.append(field("Data wykonania", date));
    const note = createElement("textarea");
    note.value = action.note ?? "";
    note.maxLength = 300;
    if (withNote) form.append(field("Uwagi (opcjonalnie)", note));
    const save = (next) => selection.id ? store.changeControl(selection, next) : store.save(selection, next);
    saveDialog(form, title, () => save({ ...action, date: date.value, note: note.value.trim() }),
      { clear: clear && { label: clear.label, save: () => save(clear.action) } });
  }

  function chooseControlMethod() {
    const planYear = year;
    const plan = waterPlan(planYear);
    if (!loaded || !plan) return;
    const form = createElement("form", "lab-stack");
    const choices = select([["", "Wybierz oznaczenie"], ...[...plan.methods].sort((a, b) => a.name.localeCompare(b.name, "pl"))
      .map(({ key, name }) => [key, name])], selectedMethod);
    choices.required = true;
    choices.setAttribute("data-form-focus", "");
    const footer = createElement("div", "lab-dialog-actions");
    const next = createElement("button", "lab-button lab-button-primary", "Dalej");
    next.type = "submit";
    footer.append(button("Anuluj", () => navigation.close()), next);
    form.append(field("Oznaczenie", choices), footer);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const method = plan.methods.find(({ key }) => key === choices.value);
      if (method) defineControl(method, planYear);
    });
    navigation.show(form, "Dodaj kontrolę");
  }

  function defineControl(method, planYear, state) {
    const form = createElement("form", "lab-stack");
    form.append(createElement("p", "lab-muted", method.name + " · Plan " + planYear));
    const title = createElement("textarea");
    title.rows = 2;
    title.required = true;
    title.maxLength = 200;
    title.value = state?.title ?? "";
    title.setAttribute("data-form-focus", "");
    form.append(field("Nazwa lub opis kontroli", title));
    const monitoring = select([["", "Wybierz rodzaj monitorowania"], ...Object.entries(waterMonitoringTypes)], state?.monitoring);
    monitoring.required = true;
    monitoring.disabled = Boolean(state);
    form.append(field("Rodzaj monitorowania", monitoring));
    const mode = select([["once", "Jednorazowe odhaczenie"], ["repeat", "Wielokrotne wykonanie z licznikiem"]], state?.mode);
    form.append(field("Sposób realizacji", mode));
    const count = state ? waterProgramExecutions(state) : 0;
    mode.disabled = count > 0;
    if (count) form.append(createElement("p", "lab-muted", "Cofnij zapisane wykonania, aby zmienić sposób realizacji."));
    const target = input("Liczba wykonań", state?.mode === "repeat" ? state.target : "", "number");
    target.required = true;
    target.min = Math.max(2, count);
    target.max = waterProgramTargetLimit;
    target.step = 1;
    const targetField = field("Wymagana liczba wykonań", target);
    const toggleTarget = () => { targetField.hidden = target.disabled = mode.value !== "repeat"; };
    mode.onchange = toggleTarget;
    toggleTarget();
    form.append(targetField);
    const attempt = { operationId: crypto.randomUUID() };
    let created = "";
    saveDialog(form, state ? "Edytuj kontrolę" : "Dodaj kontrolę", async () => {
      const definition = { title: title.value, mode: mode.value, target: mode.value === "repeat" ? Number(target.value) : 1 };
      if (state) await store.changeControl({ id: state.id, year: planYear, revision: state.revision }, { kind: "definition", ...definition });
      else created = await store.createControl(planYear, { ...definition, method: method.key, monitoring: monitoring.value }, attempt);
    }, {
      management: true,
      onDismiss: () => {
        if (!created) return;
        searchField.value = "";
        categoryFilter.value = "";
        outstanding.checked = false;
        focusControl = created;
        selectMethod(method.key);
        render();
      },
    });
  }

  function deleteControl(selection, state) {
    const form = createElement("form", "lab-stack");
    form.append(createElement("p", "font-semibold whitespace-pre-wrap", state.title),
      createElement("p", "", "Liczba zapisanych wykonań: " + waterProgramExecutions(state) + "."),
      createElement("p", "lab-muted", "Kontrola i wszystkie jej wykonania zostaną trwale usunięte."));
    saveDialog(form, "Usuń kontrolę", () => store.changeControl(selection, { kind: "delete" }),
      { destructive: true, management: true });
  }

  function finishButton(name, selection, state, annual = false) {
    const expectedDate = state?.doneDate ?? null;
    const expectedNote = state?.note || "";
    const action = { kind: "finish", expectedDate, expectedNote, date: expectedDate, note: expectedNote };
    const label = expectedDate ? (annual ? "Edytuj kontrolę roczną" : "Zmień datę")
      : annual ? "Potwierdź kontrolę roczną" : "Oznacz wykonanie";
    return button(label, () => edit(name, selection, action, {
      withNote: true,
      clear: expectedDate ? { label: "Cofnij wykonanie", action: { ...action, date: null } } : null,
    }));
  }

  function measurementHistory(rows, selection, title, open) {
    const history = details((selection.id ? "Historia wykonań (" : "Historia oznaczeń (") + rows.length + ")");
    history.open = open;
    if (!rows.length) history.append(createElement("p", "lab-muted", selection.id ? "Brak zapisanych wykonań." : "Brak zapisanych oznaczeń."));
    for (const [index, entry] of rows.entries()) {
      const row = createElement("div", "lab-data-row");
      const action = { kind: "edit", id: entry.id, date: entry.date, expectedDate: entry.date };
      row.append(createElement("span", "", (index + 1) + ". " + dateLabel(entry.date)),
        button("Koryguj", () => edit("Korekta · " + title, selection, action,
          { clear: { label: selection.id ? "Cofnij wykonanie" : "Cofnij oznaczenie", action: { ...action, kind: "remove" } } })));
      history.append(row);
    }
    return history;
  }

  function styleStatus(element, done) {
    const finishedYear = year < currentYear();
    element.textContent = done ? "Wykonano" : finishedYear ? "Niezrealizowane" : "Do wykonania";
    element.className = "lab-water-status lab-notice-" + (done ? "ok" : finishedYear ? "danger" : "warning");
  }

  function paintRow(row, control, methodName, selection, state, completed, openHistory) {
    const label = controlLabel(control);
    const title = methodName + " · " + label;
    const caption = createElement("div", "lab-stack");
    const hasCounter = measured(control);
    caption.append(createElement("strong", "whitespace-pre-wrap", label));
    if (state?.doneDate) {
      caption.append(createElement("span", "lab-muted", (hasCounter ? "Kontrola roczna · " : "") + dateLabel(state.doneDate)));
    }
    if (state?.note) caption.append(createElement("span", "lab-muted whitespace-pre-wrap", state.note));
    const status = createElement("span");
    styleStatus(status, completed);
    const management = selection.id ? [
      button("Edytuj", () => defineControl({ key: control.method, name: methodName }, selection.year, state)),
      button("Usuń", () => deleteControl(selection, state), "lab-button-danger"),
    ] : [];
    const actions = createElement("div", "lab-actions");
    if (!hasCounter) {
      actions.append(finishButton(title, selection, state), ...management);
      row.replaceChildren(caption, status, actions);
      return;
    }

    const rows = Object.entries(state?.measurements || {}).map(([id, date]) => ({ id, date }))
      .sort((first, second) => first.date.localeCompare(second.date) || first.id.localeCompare(second.id));
    const target = control.target ?? waterMeasurementTarget;
    const measurementTitle = selection.id ? title : "Oznaczenie wzorca " + control.limit.replace(" (LOQ)", "");
    const heading = createElement("div", "lab-actions");
    heading.append(caption, status);
    const counter = createElement("span", "lab-water-method-count",
      (selection.id ? "Wykonania · " : "Oznaczenia wzorca · ") + rows.length + "/" + target);
    const progress = createElement("progress", "lab-water-progress");
    progress.max = target;
    progress.value = rows.length;
    progress.dataset.tone = rows.length === target ? "complete" : year < currentYear() ? "past" : "current";
    progress.setAttribute("aria-label", measurementTitle);
    if (rows.length < target) {
      actions.append(button(selection.id ? "Odhacz" : "Dodaj oznaczenie",
        () => edit(measurementTitle, selection, { kind: "add", id: crypto.randomUUID() })));
    }
    // The source programme explicitly allows the annual alternative at 10 mg/l.
    // Existing confirmations for the upper limit remain editable.
    if (selection.itemKey === "siar-g-dol" || state?.doneDate) {
      actions.append(finishButton(title, selection, state, true));
    }
    actions.append(...management);
    row.replaceChildren(heading, counter, progress);
    if (actions.childElementCount) row.append(actions);
    row.append(measurementHistory(rows, selection, measurementTitle, openHistory));
  }

  function buildMethod(method, controls) {
    const box = details("");
    box.classList.add("lab-water-method");
    box.dataset.waterMethod = method.key;
    const summary = box.firstElementChild;
    const info = createElement("span", "lab-water-method-info");
    const header = createElement("span", "lab-water-method-heading");
    const count = createElement("span", "lab-water-method-count");
    const status = createElement("span");
    header.append(createElement("strong", "", method.name), count, status);
    const sourceDate = createElement("time", "lab-muted", dateLabel(method.approvedOn));
    sourceDate.dateTime = method.approvedOn;
    const source = createElement("span", "lab-water-source lab-muted", "Data zatwierdzenia programu źródłowego ");
    source.append(sourceDate);
    const progress = createElement("progress", "lab-water-progress");
    progress.max = 100;
    progress.value = 0;
    progress.setAttribute("aria-label", "Realizacja: " + method.name);
    info.append(header, source, progress);
    summary.append(info);
    const body = createElement("div", "lab-stack lab-water-method-body");
    const groups = [];
    for (const [category, label] of Object.entries(waterMonitoringTypes)) {
      const entries = controls.filter((item) => item.category === category);
      if (!entries.length) continue;
      const section = createElement("section", "lab-stack lab-water-group");
      section.dataset.waterCategory = category;
      if (category === "Granice" || category === "Probkobranie") section.append(createElement("h3", "", label));
      const rows = entries.map((control) => {
        const row = createElement("div", "lab-data-row lab-water-control");
        row.classList.toggle("lab-water-measured", measured(control));
        row.dataset.waterControl = control.key;
        section.append(row);
        return { control, row };
      });
      groups.push({ category, rows, section });
      body.append(section);
    }
    box.append(body);
    const empty = createElement("p", "lab-empty", "Brak kontroli pasujących do filtrów.");
    empty.hidden = true;
    body.append(empty);
    return { box, key: method.key, name: method.name, count, status, progress, groups, empty, total: controls.length };
  }

  function selectMethod(key) {
    selectedMethod = key;
    const selected = cards.find((card) => card.key === key);
    if (selected) selected.box.open = true;
    applyFilters();
  }

  function applyFilters() {
    const selected = cards.find(({ key }) => key === selectedMethod);
    const matches = (card, category, { control, done }) => (!categoryFilter.value || categoryFilter.value === category)
      && (!outstanding.checked || !done) && matchesInventorySearch(searchField.value, card.name, controlLabel(control));
    const available = cards.filter((card) => card.groups.some(({ category, rows }) => rows.some((entry) => matches(card, category, entry))));
    if (selected) {
      for (const { category, rows, section } of selected.groups) {
        for (const entry of rows) entry.row.hidden = !matches(selected, category, entry);
        section.hidden = rows.every(({ row }) => row.hidden);
      }
      selected.empty.hidden = available.includes(selected);
    }
    const option = ({ key, name }) => ({ value: key, label: name });
    setPositionOptions(position, available.map(option), selected ? option(selected) : null, "Wybierz oznaczenie");
    if (methods.firstElementChild !== (selected?.box || null)) {
      methods.replaceChildren(...(selected ? [selected.box] : []));
    }
    byId("clearWaterPosition").disabled = !selected;
    byId("waterNoMatches").hidden = !loaded || Boolean(selected) || available.length > 0;
    byId("waterNoSelection").hidden = !loaded || Boolean(selected) || available.length === 0;
  }

  function updateControl(entry, name, yearRows, latestYear) {
    const { control, row } = entry;
    const state = yearRows.get(control.mode ? control.key : waterAnnualId(year, "plan", control.key));
    entry.done = waterControlCompleted(control, state);
    const revision = state?.revision ?? 0;
    if (entry.year !== year || entry.revision !== revision || entry.latestYear !== latestYear) {
      const openHistory = entry.keepHistory || (entry.year === year && Boolean(row.querySelector("details")?.open));
      entry.keepHistory = false;
      entry.year = year;
      entry.revision = revision;
      entry.latestYear = latestYear;
      const selection = control.mode ? { year, id: control.key, revision } : { year, origin: "plan", itemKey: control.key, planVersion: control.planVersion };
      paintRow(row, control, name, selection, state, entry.done, openHistory);
    }
    return Number(entry.done);
  }

  function render() {
    const latestYear = currentYear();
    if (yearField.options.length !== latestYear - firstWaterYear + 1) {
      yearField.replaceChildren();
      for (let value = latestYear; value >= firstWaterYear; value--) {
        const option = createElement("option", "", value);
        option.value = value;
        yearField.append(option);
      }
    }
    yearField.value = year;
    addControl.disabled = !loaded;
    if (!loaded) {
      byId("waterTotal").textContent = "Wczytywanie harmonogramu…";
      byId("waterProgress").value = 0;
      applyFilters();
      return;
    }
    const plan = waterPlan(year);
    const extensions = waterProgramControls(year, records);
    const shape = JSON.stringify(extensions);
    if (catalogue !== plan || displayedYear !== year || programShape !== shape) {
      const previous = cards.find(({ key }) => key === selectedMethod);
      const openHistory = new Set(displayedYear === year ? previous?.groups.flatMap(({ rows }) => rows
        .filter(({ row }) => row.querySelector("details")?.open).map(({ control }) => control.key)) : []);
      const controls = [...plan.controls, ...extensions];
      catalogue = plan;
      displayedYear = year;
      programShape = shape;
      cards = [...plan.methods].sort((a, b) => a.name.localeCompare(b.name, "pl"))
        .map((method) => buildMethod(method, controls.filter((control) => control.method === method.key)));
      const selected = cards.find(({ key }) => key === selectedMethod);
      if (selected) {
        selected.box.open = !previous || previous.box.open;
        for (const { rows } of selected.groups) for (const entry of rows) entry.keepHistory = openHistory.has(entry.control.key);
      }
    }
    const yearRows = new Map(records.filter((record) => Number(record.year) === year)
      .map((record) => [record.id, record]));
    let done = 0;
    for (const card of cards) {
      let completed = 0;
      for (const { rows } of card.groups) {
        for (const entry of rows) completed += updateControl(entry, card.name, yearRows, latestYear);
      }
      done += completed;
      const progress = percent(completed, card.total);
      card.count.textContent = completed + "/" + card.total + " · " + progress + "%";
      styleStatus(card.status, completed === card.total);
      card.progress.value = progress;
      card.progress.dataset.tone = completed === card.total ? "complete" : year < latestYear ? "past" : "current";
    }
    const total = plan.controls.length + extensions.length;
    byId("waterTotal").textContent = "Wykonano " + done + " z " + total + " kontroli · " + percent(done, total) + "%";
    byId("waterProgress").value = percent(done, total);
    applyFilters();
    if (focusControl) {
      const row = methods.querySelector(`[data-water-control="${focusControl}"]`);
      if (row) {
        focusControl = "";
        row.tabIndex = -1;
        requestAnimationFrame(() => {
          row.focus({ preventScroll: true });
          row.scrollIntoView({ block: "nearest" });
        });
      }
    }
  }

  return { reset, update };
}
