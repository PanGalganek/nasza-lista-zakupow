import { activityLabel, searchText } from "./model.js?v=40";
import { editDevice, needsDetails } from "./registry-model.js?v=40";

const get = id => document.getElementById(id);
const sort = new Intl.Collator("pl", { numeric: true });
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function btn(text, action) {
  const control = el("button", text, "lab-button");
  control.type = "button";
  control.onclick = action;
  return control;
}
function field(label, input) {
  const control = el("label", label);
  control.append(input);
  return control;
}

export function registryPanel(api, openHistory, canWrite) {
  let state = { equipment: {} };
  let opened, pending = false;
  const dialog = get("device-dialog");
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
      header.append(el("h3", device.name), el("span", device.status === "active" ? "Aktywny" : "Wycofany", "lab-chip"));
      if (needsDetails(device)) header.append(el("span", "Do uzupełnienia", "lab-chip"));
      info.append(header, el("p", device.number || "Brak numeru ewidencyjnego", "muted"));
      if (device.notes) info.append(el("p", device.notes, "registry-notes"));
      if (device.mergedInto && state.equipment[device.mergedInto]) info.append(el("p", "Połączono z: " + state.equipment[device.mergedInto].name, "muted"));
      const activities = el("ul", "", "activity-list");
      for (const row of device.activities) activities.append(el("li", activityLabel(row) + (row.active ? "" : " · Nieaktywna")));
      info.append(activities);
      const actions = el("div", "", "lab-actions");
      actions.append(btn("Historia", () => openHistory(device.id)));
      if (canWrite()) {
        actions.append(btn("Edytuj", () => edit(device)),
          btn(device.status === "active" ? "Wycofaj" : "Przywróć", () => changeStatus(device)));
        if (device.status === "active" && all.some(row => row.id !== device.id && row.status === "active")) {
          actions.append(btn("Połącz", () => merge(device)));
        }
      }
      article.append(info, actions);
      return article;
    }));
    if (!rows.length) get("devices").append(el("p", "Brak urządzeń dla wybranych filtrów.", "lab-empty"));
  }

  async function changeStatus(device) {
    if (pending || (device.status === "active" && !confirm("Wycofać urządzenie „" + device.name + "”?"))) return;
    pending = true;
    try {
      const status = device.status === "active" ? "withdrawn" : "active";
      await api.saveDevice({ ...device, status, mergedInto: status === "active" ? "" : device.mergedInto }, device);
      report(status === "withdrawn" ? "Wycofano urządzenie." : "Przywrócono urządzenie.");
    } catch (error) { report(error.message, true); }
    finally { pending = false; }
  }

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
      await api.saveDevice(editDevice(opened, input, crypto.randomUUID()), opened);
      dialog.close();
      report("Zapisano sprzęt.");
    } catch (error) { get("form-error").textContent = error.message; }
    finally { pending = get("save-device").disabled = false; }
  };

  function selectOptions(select, items, previous) {
    select.replaceChildren(...items.map(([value, label]) => new Option(label, value)));
    if (items.some(([key]) => key === previous)) select.value = previous;
  }

  function picker(title, build) {
    const prompt = el("dialog", "", "lab-dialog");
    const content = el("div", "", "lab-stack panel");
    const error = el("p", "", "form-error");
    content.append(el("h2", title));
    const footer = el("div", "", "lab-actions");
    let writing = false;
    const run = async action => {
      if (writing) return;
      writing = true;
      const controls = [...prompt.querySelectorAll("button,select")];
      controls.forEach(control => control.disabled = true);
      try { await action(); prompt.close(); }
      catch (e) { error.textContent = e.message; }
      finally { writing = false; controls.forEach(control => control.disabled = false); }
    };
    build(content, footer, run, error);
    footer.append(btn("Anuluj", () => { if (!writing) prompt.close(); }));
    content.append(error, footer);
    prompt.append(content);
    get("equipmentV38").append(prompt);
    prompt.oncancel = event => { if (writing) event.preventDefault(); };
    prompt.onclose = () => prompt.remove();
    prompt.showModal();
  }

  function merge(source) {
    picker("Połącz karty sprzętu", (content, footer, run) => {
      const target = el("select");
      selectOptions(target, sorted().filter(row => row.id !== source.id && row.status === "active")
        .map(row => [row.id, row.name + (row.number ? " · " + row.number : "")]));
      content.append(el("p", "Karta „" + source.name + "” trafi do archiwum. Jej dotychczasowe terminy i wykonania zachowają powiązania."), field("Karta docelowa", target));
      footer.append(btn("Połącz", () => run(() => api.mergeDevices(source, state.equipment[target.value]))));
    });
  }

  return { show(value) { state = value; render(); }, edit, reset() { state = { equipment: {} }; if (dialog.open) dialog.close(); } };
}
