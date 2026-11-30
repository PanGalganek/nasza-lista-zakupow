import { activityLabel, searchText } from "./model.js?v=43-r2";
import { copyDialog } from "./plan-copy.js?v=43-r2";
import { calendarDate, initialYear, monthlyNames, planCounts, validYear } from "./plan-model.js?v=43-r2";

const get = id => document.getElementById("plan-" + id);
const collator = new Intl.Collator("pl", { numeric: true });
const dateLabel = value => value.split("-").reverse().join(".");
const equipmentLabel = device => device.name + (device.number ? " · " + device.number : "");
const matchesQuery = (value, query) => searchText(query).trim().split(/\s+/).every(word => searchText(value).includes(word));

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text, action, title) {
  const element = node("button", text);
  element.type = "button";
  if (title) element.setAttribute("aria-label", title);
  element.onclick = action;
  return element;
}

function options(select, items, defaultValue = select.value) {
  select.replaceChildren(...items.map(([value, label]) => new Option(label, value)));
  if (items.some(([value]) => String(value) === String(defaultValue))) select.value = defaultValue;
}

export function annualPlanner(api) {
  const { loadPlan, savePlan } = api;
  let year = initialYear();
  let month = Number(calendarDate().slice(5, 7));
  let equipment = {};
  let equipmentReady = false;
  let equipmentRevision;
  let snapshot, entries, operation, dialogState, pickerDevice;
  let dirty = false;
  let busy = false;
  let conflict = false;
  let refreshFailed = false;
  let sourceLoaded = false;
  let epoch = 0;
  const dialog = get("dialog");
  const picker = get("picker");
  const monthTiles = monthlyNames.map((name, index) => {
    const control = button(name, () => {
      if (month !== index + 1) resetFilters();
      month = index + 1;
      render();
    });
    control.dataset.month = index + 1;
    control.setAttribute("aria-controls", "plan-month-view");
    const value = node("strong");
    control.append(value);
    return { control, value };
  });
  const copy = copyDialog(api, (target, saved) => {
    year = target;
    get("year").value = target;
    snapshot = saved;
    entries = saved.state.draft?.entries;
    dirty = conflict = refreshFailed = false;
    resetFilters();
    message("Skopiowano harmonogram na " + target + ". Szkic jest gotowy do edycji.");
    render();
    monthTiles[month - 1].control.focus({ preventScroll: true });
  });
  get("year").value = year;

  function message(text, error = false) {
    get("feedback").textContent = text;
    get("feedback").dataset.tone = error ? "error" : "";
  }

  function visibleEntries() {
    const terms = entries ?? snapshot?.state.approved?.entries ?? snapshot?.state.draft?.entries ?? [];
    const confirmed = equipmentReady && (snapshot?.registryRevision == null || equipmentRevision >= snapshot.registryRevision);
    return confirmed ? terms.filter(term => term.doneDate || Object.hasOwn(equipment, term.deviceId)) : terms;
  }

  function renderButtons() {
    const { approved, draft } = snapshot?.state ?? {};
    const editing = Boolean(entries);
    get("status").textContent = !snapshot ? "Wczytywanie planu na " + year + "…"
      : (approved ? "Plan zatwierdzony" : draft ? "Szkic harmonogramu" : "Brak planu") + " · " + year
      + (approved && draft ? " · Są zapisane zmiany w szkicu" : "") + (dirty ? " · Niezapisane zmiany" : "");
    get("start").hidden = !snapshot || editing || Boolean(approved || draft);
    get("edit").hidden = !snapshot || editing || !(approved || draft);
    get("copy").hidden = !snapshot;
    get("copy").disabled = busy || editing;
    get("copy").title = editing ? "Zakończ edycję, aby skopiować harmonogram" : "";
    get("save").hidden = get("approve").hidden = get("close").hidden = !editing;
    get("reload").hidden = !conflict && !refreshFailed;
    for (const id of ["start", "edit", "save", "approve", "close", "reload"]) get(id).disabled = busy;
    get("save").disabled ||= conflict;
    get("approve").disabled ||= conflict;
    get("add").disabled = busy || conflict;
    get("year").disabled = busy;
    get("year-form").querySelector("button").disabled = busy;
  }

  get("months").append(...monthTiles.map(({ control }) => {
    const item = node("li");
    item.append(control);
    return item;
  }));

  function render() {
    renderButtons();
    get("content").hidden = !snapshot;
    if (!snapshot) return;
    const current = visibleEntries();
    const counts = planCounts(current);
    get("total").textContent = "Rok " + year + " · " + counts.total + " zaplanowanych · " + counts.completed + " wykonanych";
    for (const [index, { control, value }] of monthTiles.entries()) {
      control.setAttribute("aria-pressed", String(index + 1 === month));
      value.textContent = counts.months[index];
      control.setAttribute("aria-label", monthlyNames[index] + " · liczba terminów: " + counts.months[index]);
    }
    get("month-title").textContent = monthlyNames[month - 1] + " " + year;
    get("month-total").textContent = "Zaplanowane czynności: " + counts.months[month - 1];
    const terms = current.filter(term => term.month === month).map(term => {
      const device = equipment[term.deviceId];
      const activity = device?.activities.find(item => item.id === term.activityId)
        ?? (term.kind ? { kind: term.kind, label: term.label ?? "" } : undefined);
      const label = device ? equipmentLabel(device) : equipmentLabel({ name: term.deviceName ?? "Urządzenie niedostępne", number: term.number });
      return { term, device, activity, label,
        kind: activity ? activityLabel(activity) : "Czynność niedostępna" };
    }).sort((a, b) => collator.compare(a.label, b.label) || collator.compare(a.kind, b.kind));
    const kinds = [...new Set(terms.map(row => row.activity?.kind).filter(Boolean))].sort(collator.compare);
    options(get("kind"), [["", "Wszystkie czynności"], ...kinds.map(kind => [kind, kind])]);
    get("filters").hidden = !terms.length;
    const matching = terms.filter(row => matchesQuery(row.label, get("query").value)
      && (!get("kind").value || get("kind").value === row.activity?.kind));
    get("rows").replaceChildren(...matching.map(renderTerm));
    get("empty").hidden = Boolean(matching.length);
    get("empty").textContent = terms.length ? "Brak czynności pasujących do filtrów." : "Brak zaplanowanych czynności w tym miesiącu.";
  }

  function resetFilters() {
    get("query").value = get("kind").value = "";
  }

  function change(next) {
    if (!entries || busy || conflict) return false;
    entries = next;
    dirty = true;
    render();
    return true;
  }

  function occupiedMonth(list, deviceId, activityId, target) {
    return list.some(term => term.deviceId === deviceId && term.activityId === activityId && term.month === target);
  }

  function renderTerm({ term, device, activity, label, kind }) {
    const item = node("li", undefined, "entry plan-term");
    const details = node("div", undefined, "plan-term-info");
    details.append(node("h3", device?.name ?? term.deviceName ?? label), node("p", kind));
    const number = device?.number ?? term.number;
    if (number) details.append(node("p", number, "muted"));
    if (device?.status === "withdrawn") details.append(node("p", "Sprzęt usunięty", "muted"));
    else if (activity?.active === false) details.append(node("p", "Czynność nieaktywna", "muted"));
    details.append(node("p", term.doneDate ? "Wykonano " + dateLabel(term.doneDate) : "Do wykonania",
      term.doneDate ? "pill approved" : "pill"));
    item.append(details);
    if (term.doneDate) return item;
    const actions = node("div", undefined, "actions plan-row-actions");
    if (entries) {
      const move = button("Zmień miesiąc", () => openDialog(term, label, kind, true), "Zmień miesiąc · " + label + " · " + kind);
      move.disabled = busy || conflict || device?.status !== "active" || monthlyNames.every((_, index) => occupiedMonth(entries, term.deviceId, term.activityId, index + 1));
      const remove = button("Usuń z planu", () => {
        if (!busy && !conflict && confirm("Usunąć z planu: " + label + " · " + kind + "?")) {
          if (change(entries.filter(item => item.id !== term.id || item.doneDate))) {
            message("Usunięto termin ze zmian roboczych.");
            get("add").focus({ preventScroll: true });
          }
        }
      }, "Usuń z planu · " + label + " · " + kind);
      remove.disabled = busy || conflict;
      actions.append(move, remove);
    } else if (snapshot.state.approved && device) {
      const complete = button("Wpisz wykonanie", () => openDialog(term, label, kind, false), "Wpisz wykonanie · " + label + " · " + kind);
      complete.disabled = busy;
      actions.append(complete);
    }
    if (actions.children.length) item.append(actions);
    return item;
  }

  function openPicker() {
    if (!snapshot || busy || conflict) return;
    if (!entries) edit();
    get("picker-query").value = "";
    showDevicePicker();
    picker.showModal();
    get("picker-query").focus();
  }

  function showDevicePicker() {
    pickerDevice = undefined;
    get("picker-title").textContent = "Wybierz urządzenie";
    get("picker-context").textContent = monthlyNames[month - 1] + " " + year;
    get("picker-devices").hidden = false;
    get("picker-activities").hidden = get("picker-back").hidden = get("picker-confirm").hidden = true;
    get("picker-activity").disabled = true;
    get("picker-error").textContent = "";
    renderDevicePicker();
  }

  function renderDevicePicker() {
    const devices = Object.values(equipment).filter(device => device.status === "active"
      && matchesQuery(equipmentLabel(device), get("picker-query").value))
      .sort((a, b) => collator.compare(equipmentLabel(a), equipmentLabel(b)));
    get("picker-list").replaceChildren(...devices.map(device => {
      const item = node("li");
      const choose = button(device.name, () => showActivityPicker(device));
      if (device.number) choose.append(node("small", device.number, "muted"));
      item.append(choose);
      return item;
    }));
    get("picker-empty").hidden = Boolean(devices.length);
  }

  function showActivityPicker(device) {
    pickerDevice = device.id;
    get("picker-title").textContent = "Wybierz czynność";
    get("picker-context").textContent = equipmentLabel(device) + " · " + monthlyNames[month - 1] + " " + year;
    get("picker-devices").hidden = true;
    get("picker-activities").hidden = get("picker-back").hidden = get("picker-confirm").hidden = false;
    const select = get("picker-activity");
    select.disabled = false;
    const active = device.activities.filter(activity => activity.active).sort((a, b) => collator.compare(activityLabel(a), activityLabel(b)));
    const itemOptions = active.map(activity => {
      const occupied = occupiedMonth(entries, device.id, activity.id, month);
      const option = new Option(activityLabel(activity) + (occupied ? " · Już zaplanowano" : ""), activity.id);
      option.disabled = occupied;
      return option;
    });
    select.replaceChildren(new Option("Wybierz czynność", ""), ...itemOptions);
    get("picker-confirm").disabled = true;
    get("picker-error").textContent = !active.length ? "To urządzenie nie ma aktywnych czynności."
      : itemOptions.every(option => option.disabled) ? "Wszystkie dostępne czynności są już zaplanowane w tym miesiącu." : "";
    select.focus();
  }

  function openDialog(term, label, kind, move) {
    if (busy || conflict || term.doneDate) return;
    dialogState = { move, id: term.id };
    get("dialog-title").textContent = move ? "Zmień miesiąc terminu" : "Wpisz wykonanie";
    get("dialog-item").textContent = label + " · " + kind + " · " + monthlyNames[month - 1];
    options(get("dialog-to"), monthlyNames.flatMap((name, i) =>
      occupiedMonth(visibleEntries(), term.deviceId, term.activityId, i + 1) ? [] : [[i + 1, name]]), "");
    get("dialog-target").hidden = !move;
    get("dialog-to").disabled = !move;
    get("dialog-date-field").hidden = move;
    get("dialog-date").disabled = move;
    get("dialog-date").value = calendarDate();
    get("dialog-date").max = calendarDate();
    get("dialog-error").textContent = "";
    get("dialog-save").textContent = move ? "Zapisz zmianę" : "Zapisz wykonanie";
    dialog.showModal();
  }

  async function refresh({ reset = false } = {}) {
    if (busy) return;
    const loadingYear = year;
    const epochAtLoad = epoch;
    try {
      const latest = await loadPlan(loadingYear, true);
      if (epochAtLoad !== epoch || year !== loadingYear || busy || (snapshot && latest.revision < snapshot.revision)) return;
      refreshFailed = false;
      if (reset || !snapshot || latest.revision > snapshot.revision) {
        if (!reset && entries) {
          if (!conflict) {
            conflict = true;
            message("Plan zmienił się w innym oknie. Zachowano wpisane zmiany. Możesz otworzyć aktualną wersję, aby porównać terminy.", true);
          }
          renderButtons();
          return;
        } else {
          snapshot = latest;
          conflict = false;
          if (reset) message("");
        }
        render();
      } else if (!entries && visibleEntries().some(term => term.doneDate && !Object.hasOwn(equipment, term.deviceId))) {
        snapshot = latest;
        render();
      } else renderButtons();
    } catch (error) {
      if (epochAtLoad !== epoch || year !== loadingYear) return;
      refreshFailed = true;
      message(error.message, true);
      renderButtons();
    }
  }

  async function persist(command) {
    if (busy || conflict) return false;
    const signature = JSON.stringify([year, snapshot.revision, command]);
    if (operation?.signature !== signature) operation = { signature, id: crypto.randomUUID() };
    busy = true;
    render();
    get("dialog-save").disabled = true;
    get("dialog-cancel").disabled = true;
    try {
      snapshot = await savePlan(year, snapshot.revision, command, operation.id);
      if (command.action === "draft") entries = snapshot.state.draft?.entries ?? snapshot.state.approved?.entries ?? [];
      else entries = undefined;
      dirty = false;
      refreshFailed = false;
      message({ draft: "Zapisano szkic.", approve: "Zatwierdzono harmonogram.", complete: "Zapisano datę wykonania." }[command.action]);
      return true;
    } catch (error) {
      conflict = error.status === 409;
      message(error.message, true);
      if (dialog.open) get("dialog-error").textContent = error.message;
      return false;
    } finally {
      busy = false;
      get("dialog-save").disabled = false;
      get("dialog-cancel").disabled = false;
      render();
    }
  }

  function edit() {
    entries = snapshot.state.draft?.entries ?? snapshot.state.approved?.entries ?? [];
    dirty = false;
    render();
  }

  const discard = () => !dirty || confirm("Odrzucić niezapisane zmiany harmonogramu? Zapisany szkic pozostanie dostępny.");
  get("start").onclick = get("edit").onclick = edit;
  get("copy").onclick = () => copy.open(year);
  get("close").onclick = () => {
    if (!discard()) return;
    entries = undefined;
    dirty = false;
    if (conflict) refresh({ reset: true });
    else render();
  };
  get("reload").onclick = () => {
    if (!discard()) return;
    entries = undefined;
    dirty = false;
    refresh({ reset: true });
  };
  get("year-form").onsubmit = event => {
    event.preventDefault();
    const next = Number(get("year").value);
    if (!validYear(next) || next === year || busy || !discard()) {
      get("year").value = year;
      return;
    }
    year = next;
    resetFilters();
    snapshot = entries = undefined;
    dirty = conflict = refreshFailed = false;
    message("");
    render();
    refresh();
  };
  get("query").oninput = get("kind").onchange = render;
  get("add").onclick = openPicker;
  get("picker-query").oninput = renderDevicePicker;
  get("picker-back").onclick = () => {
    showDevicePicker();
    get("picker-query").focus();
  };
  get("picker-cancel").onclick = () => picker.close();
  get("picker-activity").onchange = event => { get("picker-confirm").disabled = !event.target.value; };
  get("picker-form").onsubmit = event => {
    event.preventDefault();
    if (!pickerDevice) return;
    if (!entries || busy || conflict) {
      get("picker-error").textContent = "Wczytaj aktualny harmonogram przed dodaniem terminu.";
      return;
    }
    const device = equipment[pickerDevice];
    const activityId = get("picker-activity").value;
    if (device?.status !== "active" || !device.activities.some(activity => activity.id === activityId && activity.active)) {
      get("picker-error").textContent = "Wybrany sprzęt lub czynność nie jest już dostępna.";
      return;
    }
    if (occupiedMonth(entries, device.id, activityId, month)) {
      get("picker-error").textContent = "Ta czynność jest już zaplanowana w tym miesiącu.";
      return;
    }
    resetFilters();
    if (change([...entries, { id: crypto.randomUUID(), deviceId: device.id, activityId, month, doneDate: null }])) {
      picker.close();
      message("Dodano termin do zmian roboczych.");
    }
  };
  get("save").onclick = () => persist({ action: "draft", entries: visibleEntries() });
  get("approve").onclick = () => persist({ action: "approve", entries: visibleEntries() });
  get("dialog-cancel").onclick = () => dialog.close();
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  get("dialog-form").onsubmit = async event => {
    event.preventDefault();
    const term = visibleEntries().find(item => item.id === dialogState?.id);
    if (!term || term.doneDate || conflict || busy) return;
    if (dialogState.move) {
      if (equipment[term.deviceId]?.status === "withdrawn") {
        get("dialog-error").textContent = "Sprzęt został usunięty. Anuluj niewykonany termin w harmonogramie.";
        return;
      }
      const target = Number(get("dialog-to").value);
      if (!entries || !Number.isInteger(target) || target < 1 || target > 12 || occupiedMonth(entries, term.deviceId, term.activityId, target)) {
        get("dialog-error").textContent = "Wybierz miesiąc bez terminu dla tej czynności.";
        return;
      }
      if (change(entries.map(item => item.id === term.id ? { ...item, month: target } : item))) {
        dialog.close();
        message("Przeniesiono termin do miesiąca: " + monthlyNames[target - 1] + ".");
        get("add").focus({ preventScroll: true });
      }
    } else if (await persist({ action: "complete", entryId: term.id, doneDate: get("dialog-date").value })) dialog.close();
  };
  document.querySelector(".plan-source").addEventListener("toggle", async event => {
    if (!event.target.open || sourceLoaded) return;
    try {
      const { sources } = await api.loadSource();
      sources.sort((a, b) => a.month.localeCompare(b.month) || collator.compare(a.name, b.name));
      get("source-title").textContent = "Harmonogram źródłowy · " + sources.length + " pozycji · " + sources.filter(row => row.doneDate).length + " wykonań";
      get("source-rows").replaceChildren(...sources.map(row => {
        const item = node("article", undefined, "entry");
        item.append(node("h3", row.name), node("p", monthlyNames[Number(row.month) - 1] + " · " + (row.type ?? "Rodzaj niepodany")
          + (row.doneDate ? " · Wykonano " + dateLabel(row.doneDate) : ""), "muted"));
        return item;
      }));
      sourceLoaded = true;
    } catch (error) {
      get("source-rows").textContent = error.message;
    }
  });
  window.addEventListener("beforeunload", event => {
    if (dirty) event.preventDefault();
  });

  return {
    show(nextEquipment, revision) {
      equipment = nextEquipment;
      equipmentReady = true;
      equipmentRevision = revision;
      copy.refreshRegistry(revision);
      render();
      if (!picker.open) return;
      if (!pickerDevice) renderDevicePicker();
      else if (equipment[pickerDevice]?.status !== "active") {
        showDevicePicker();
        get("picker-error").textContent = "Wybrane urządzenie zostało usunięte.";
        get("picker-query").focus();
      }
    },
    refresh,
    reset() {
      epoch++;
      snapshot = entries = undefined;
      equipment = {};
      equipmentReady = false;
      equipmentRevision = undefined;
      dirty = conflict = refreshFailed = sourceLoaded = false;
      if (picker.open) picker.close();
      if (dialog.open) dialog.close();
      resetFilters();
      get("source-rows").replaceChildren();
      get("source-title").textContent = "Harmonogram źródłowy";
      render();
    },
  };
}
