import { icon } from "../modules/icons.js?v=43-r2";
import { activityLabel, searchText } from "./model.js?v=43-r2";
import { editDevice, needsDetails } from "./registry-model.js?v=43-r2";

const get = id => document.getElementById(id);
const sort = new Intl.Collator("pl", { numeric: true });
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function btn(text, action, symbol, className = "lab-button") {
  const control = el("button", text, className);
  if (symbol) control.prepend(icon(symbol));
  control.type = "button";
  control.onclick = action;
  return control;
}
export function registryPanel(api, canWrite, canDelete) {
  let state = { equipment: {} };
  let opened, removal, pending = false;
  const dialog = get("device-dialog");
  const removeDialog = get("device-remove-dialog");
  const removeButton = get("device-remove-confirm");
  const removeCancel = get("device-remove-cancel");
  const agreement = get("device-remove-agreement");
  const message = get("eq-message");

  function report(text, error = false) {
    message.textContent = text;
    message.dataset.tone = error ? "error" : "";
  }

  function sorted() {
    return Object.values(state.equipment).sort((a, b) => sort.compare(a.name, b.name) || sort.compare(a.number, b.number));
  }

  function render() {
    const query = searchText(get("query").value);
    const filter = get("filter").value;
    const all = sorted();
    const rows = all.filter(d => searchText(d.name + " " + d.number).includes(query)
      && (filter === "all" || (filter === "needs" ? needsDetails(d) : d.status === filter)));
    get("shown-count").textContent = rows.length + " z " + Object.keys(state.equipment).length;
    get("devices").replaceChildren(...rows.map(device => {
      const article = el("article", "", "card panel device-card");
      article.dataset.deviceId = device.id;
      const info = el("div", "", "lab-stack");
      const header = el("div", "", "lab-actions");
      header.append(el("h3", device.name), el("span", device.status === "active" ? "Aktywny" : "Karta historyczna", "lab-chip"));
      if (needsDetails(device)) header.append(el("span", "Do uzupełnienia", "lab-chip"));
      info.append(header, el("p", device.number || "Brak numeru ewidencyjnego", "muted"));
      if (device.notes) info.append(el("p", device.notes, "registry-notes"));
      const target = device.mergedInto && state.equipment[device.mergedInto];
      if (target) info.append(el("p", "Połączono z: " + target.name, "muted"));
      else if (device.mergedInto) info.append(el("p", "Karta docelowa dawnego połączenia została usunięta.", "muted"));
      const activities = el("ul", "", "activity-list");
      for (const row of device.activities) activities.append(el("li", activityLabel(row) + (row.active ? "" : " · Nieaktywna")));
      info.append(activities);
      article.append(info);
      if (canWrite() && device.status === "active") {
        const actions = el("div", "", "device-actions");
        actions.append(btn("Edytuj", () => edit(device), "edit"));
        if (canDelete()) actions.append(btn("Usuń", () => requestRemoval(device), "trash", "lab-button device-delete"));
        article.append(actions);
      }
      return article;
    }));
    if (!rows.length) get("devices").append(el("p", "Brak urządzeń dla wybranych filtrów.", "lab-empty"));
  }

  async function requestRemoval(device) {
    if (pending || !canDelete()) return;
    const request = removal = { device };
    const terms = get("device-remove-terms");
    get("device-remove-name").textContent = device.name;
    get("device-remove-number").textContent = device.number ? "Numer ewidencyjny: " + device.number : "Brak numeru ewidencyjnego";
    get("device-remove-error").textContent = "";
    terms.textContent = "Sprawdzanie niewykonanych terminów…";
    agreement.checked = false;
    agreement.disabled = removeButton.disabled = true;
    removeDialog.showModal();
    try {
      const pendingTerms = await api.hasPendingTerms(device.id);
      if (removal !== request || !removeDialog.open) return;
      terms.textContent = pendingTerms
        ? "Urządzenie ma niewykonane terminy. Po potwierdzeniu zostaną anulowane we wszystkich latach."
        : "Brak niewykonanych terminów w zapisanych planach.";
      agreement.disabled = false;
    } catch {
      if (removal === request && removeDialog.open) terms.textContent = "Nie udało się sprawdzić harmonogramów. Zamknij okno i spróbuj ponownie.";
    }
  }

  async function removeDevice() {
    if (pending || !canDelete() || !agreement.checked || agreement.disabled) return;
    pending = true;
    removeButton.disabled = removeCancel.disabled = agreement.disabled = true;
    get("device-remove-error").textContent = "";
    let conflict = false;
    try {
      await api.deleteDevice(removal.device);
      if (removeDialog.open) {
        removeDialog.close();
        get("filter").focus({ preventScroll: true });
      }
      report("Usunięto urządzenie.");
    } catch (error) {
      conflict = error.status === 409;
      if (removeDialog.open) get("device-remove-error").textContent = error.message;
      else report(error.message, true);
    } finally {
      pending = false;
      removeCancel.disabled = false;
      agreement.disabled = conflict;
      removeButton.disabled = conflict || !agreement.checked;
    }
  }

  agreement.onchange = () => { removeButton.disabled = !agreement.checked; };
  removeCancel.onclick = () => { if (!pending) removeDialog.close(); };
  removeDialog.oncancel = event => { if (pending) event.preventDefault(); };
  get("device-remove-form").onsubmit = event => {
    event.preventDefault();
    if (removeDialog.open && removal && !removeButton.disabled) removeDevice();
  };

  function append(activity) {
    const item = get("device-activity-template").content.firstElementChild.cloneNode(true);
    item.dataset.activityId = activity?.id ?? "";
    const kind = item.querySelector('[name="activity-kind"]');
    const custom = item.querySelector('[name="activity-custom-kind"]');
    const prescribed = [...kind.options].some(option => option.value !== "custom" && option.value === activity?.kind);
    kind.value = !activity ? "" : prescribed ? activity.kind : "custom";
    if (activity && !prescribed) custom.value = activity.kind;
    item.querySelector('[name="activity-label"]').value = activity?.label ?? "";
    item.querySelector('[name="activity-active"]').checked = activity?.active ?? true;
    function syncCustomKind() {
      const show = kind.value === "custom";
      custom.closest("label").hidden = custom.disabled = !show;
      custom.required = show;
    }
    syncCustomKind();
    kind.onchange = () => {
      syncCustomKind();
      if (!custom.disabled) custom.focus();
    };
    const remove = item.querySelector("[data-remove-activity]");
    remove.hidden = Boolean(activity);
    remove.onclick = () => {
      item.remove();
      get("add-activity").focus();
    };
    get("activity-rows").append(item);
    return kind;
  }

  function edit(device) {
    if (!canWrite()) return;
    opened = device;
    get("dialog-title").textContent = device ? "Edytuj sprzęt" : "Dodaj sprzęt";
    for (const key of ["name", "number", "notes"]) get("device-" + key).value = device?.[key] ?? "";
    get("activity-rows").replaceChildren();
    for (const row of device?.activities ?? []) append(row);
    get("form-error").textContent = "";
    dialog.showModal();
    dialog.querySelector(".device-editor-body").scrollTop = 0;
    get("device-name").focus();
  }

  get("add-activity").onclick = () => append().focus();
  get("cancel-device").onclick = get("close-dialog").onclick = () => { if (!pending) dialog.close(); };
  get("query").oninput = get("filter").onchange = render;
  dialog.oncancel = event => { if (pending) event.preventDefault(); };
  get("device-form").onsubmit = async event => {
    event.preventDefault();
    if (pending) return;
    pending = get("save-device").disabled = true;
    const input = { action: "upsert", deviceId: opened?.id ?? null };
    for (const key of ["name","number","notes"]) input[key] = get("device-" + key).value;
    input.activities = [...get("activity-rows").children].map(row => {
      const kind = row.querySelector('[name="activity-kind"]').value;
      return {
        id: row.dataset.activityId || null,
        kind: kind === "custom" ? row.querySelector('[name="activity-custom-kind"]').value : kind,
        label: row.querySelector('[name="activity-label"]').value,
        active: row.querySelector('[name="activity-active"]').checked,
      };
    });
    try {
      const value = editDevice(opened, input);
      if (opened) await api.saveDevice(value, opened);
      else await api.createDevice(value);
      dialog.close();
      report("Zapisano sprzęt.");
    } catch (error) { get("form-error").textContent = error.message; }
    finally { pending = get("save-device").disabled = false; }
  };

  return {
    show(value) {
      state = value;
      if (!canDelete() && removeDialog.open && !pending) removeDialog.close();
      render();
    },
    edit,
    reset() {
      state = { equipment: {} };
      removal = undefined;
      if (dialog.open) dialog.close();
      if (removeDialog.open) removeDialog.close();
    },
  };
}
