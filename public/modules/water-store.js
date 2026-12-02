import {
  waterAnnualId, waterCategory, waterDateInYear, waterMeasurementTarget, waterMonitoringTypes, waterPlan,
  waterProgramExecutions, waterProgramId, waterProgramSequence, waterProgramTargetLimit, waterUsesMeasurements,
} from "./water-plan.js?v=49";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const changed = () => new Error("Kontrola zmieniła się na innym urządzeniu. Zamknij i otwórz pozycję ponownie.");

function definitionFields({ title, mode, target }) {
  if (typeof title !== "string" || !title.trim() || title.trim().length > 200) throw new Error("Wpisz nazwę od 1 do 200 znaków.");
  if (!(mode === "once" && target === 1) && !(mode === "repeat" && Number.isInteger(target) && target >= 2 && target <= waterProgramTargetLimit)) {
    throw new Error(`Podaj liczbę wykonań od 2 do ${waterProgramTargetLimit}.`);
  }
  return { title: title.trim(), mode, target };
}

export function createWaterStore(db, firestore, online = () => navigator.onLine) {
  const { doc, runTransaction } = firestore;
  const reference = (id) => doc(db, "harmonogram", id);
  function requireConnection() {
    if (!online()) throw new Error("Brak połączenia. Twoje zmiany pozostają w otwartym formularzu.");
  }

  async function createControl(year, definition, attempt) {
    requireConnection();
    const { method, monitoring } = definition;
    if (!Number.isInteger(year) || year > 9999 || !waterPlan(year)?.methods.some(({ key }) => key === method)
        || !Object.hasOwn(waterMonitoringTypes, monitoring) || !uuid.test(attempt.operationId)) {
      throw new Error("Wybierz oznaczenie, rodzaj monitorowania i właściwy rok.");
    }
    const fields = definitionFields(definition);
    const sequenceRef = reference(waterProgramSequence);
    return runTransaction(db, async (transaction) => {
      const sequence = (await transaction.get(sequenceRef)).data()?.sequence ?? 0;
      if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER) throw new Error("Numeracja kontroli jest niedostępna.");
      if (attempt.serial) {
        const id = waterProgramId(attempt.serial);
        const previous = (await transaction.get(reference(id))).data();
        if (previous?.creationId === attempt.operationId) {
          const submitted = { year: String(year), method, monitoring, ...fields };
          if (Object.entries(submitted).every(([key, value]) => previous[key] === value)) return id;
          throw changed();
        }
        // A consumed ID without a document may have been created and then deleted.
        if (!previous && attempt.serial <= sequence) throw changed();
      }
      const serial = sequence + 1;
      const id = waterProgramId(serial);
      attempt.serial = serial;
      requireConnection();
      transaction.set(sequenceRef, { sequence: serial });
      transaction.set(reference(id), {
        lab: "woda", category: waterCategory, origin: "program", year: String(year), method, monitoring,
        ...fields, serial, creationId: attempt.operationId, timestamp: Date.now(), revision: 1,
        doneDate: null, note: "", measurements: {},
      });
      return id;
    });
  }

  async function changeControl({ id, year, revision }, action) {
    requireConnection();
    const target = reference(id);
    return runTransaction(db, async (transaction) => {
      const record = (await transaction.get(target)).data();
      if (!record || record.origin !== "program" || id !== waterProgramId(record.serial) || record.year !== String(year)) throw changed();
      if (action.kind === "add" && Object.hasOwn(record.measurements, action.id)) return;
      if (record.revision !== revision) throw changed();
      requireConnection();
      if (action.kind === "delete") {
        transaction.delete(target);
        return;
      }
      const fields = changeFields(record, action, year);
      if (fields) transaction.update(target, { ...fields, revision: record.revision + 1 });
    });
  }

  function changeFields(record, action, year) {
    if (action.kind === "definition") {
      const fields = definitionFields(action);
      const count = waterProgramExecutions(record);
      if (fields.mode !== record.mode && count) throw new Error("Cofnij wszystkie wykonania przed zmianą sposobu realizacji.");
      if (fields.target < count) throw new Error("Cofnij odpowiednią liczbę wykonań przed zmniejszeniem celu.");
      if (Object.entries(fields).some(([key, value]) => record[key] !== value)) return fields;
      return;
    }
    if (action.kind === "finish" && record.mode === "once") {
      if (action.date !== null && !waterDateInYear(action.date, year)) throw new Error("Wybierz datę z wyświetlanego roku.");
      const note = action.date ? action.note ?? "" : "";
      if (record.doneDate !== action.date || record.note !== note) return { doneDate: action.date, note };
      return;
    }
    if (record.mode !== "repeat" || !["add", "edit", "remove"].includes(action.kind) || !uuid.test(action.id)) {
      throw new Error("Nieprawidłowa operacja wykonania.");
    }
    const measurements = { ...record.measurements };
    if (action.kind === "add" && Object.keys(measurements).length >= record.target) throw new Error("Osiągnięto już wymagany cel.");
    if (action.kind !== "add" && (!measurements[action.id] || measurements[action.id] !== action.expectedDate)) throw changed();
    if (action.kind === "remove") delete measurements[action.id];
    else {
      if (!waterDateInYear(action.date, year)) throw new Error("Wybierz datę z wyświetlanego roku.");
      if (measurements[action.id] === action.date) return;
      measurements[action.id] = action.date;
    }
    return { measurements };
  }

  async function save(selection, action) {
    if (!online()) throw new Error("Brak połączenia. Twoje zmiany pozostają w otwartym formularzu.");
    const { year, origin, itemKey, planVersion } = selection;
    const plan = waterPlan(year);
    const control = plan?.controls.find((control) => control.key === itemKey);
    if (!plan || (origin === "plan" && !control)) {
      throw new Error("Ta pozycja nie ma planu w wybranym roku.");
    }
    if (control && origin === "plan" && control.planVersion !== planVersion) {
      throw new Error("Odśwież aplikację, aby użyć właściwej wersji kontroli.");
    }
    if (action.date && !waterDateInYear(action.date, year)) throw new Error("Wybierz datę z wyświetlanego roku.");
    const target = reference(waterAnnualId(year, origin, itemKey));
    return runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(target);
      const existing = snapshot.data();
      // Only a new annual entry for a manual task needs its definition.
      const readSource = origin === "manual" && !existing;
      const sourceTask = readSource ? (await transaction.get(reference(itemKey))).data() : null;
      if (readSource && (sourceTask?.lab !== "woda" || sourceTask?.category === waterCategory)) {
        throw new Error("Źródłowe zadanie Wody jest niedostępne.");
      }
      const record = existing || {
        lab: "woda", category: waterCategory, year: String(year), origin, itemKey,
        planVersion: origin === "plan" ? planVersion : "", timestamp: Date.now(),
        doneDate: null, note: "", legacyTaskId: "", measurements: {},
        ...(origin === "manual" ? { taskName: sourceTask.name, taskCategory: sourceTask.category || "Archiwalna" } : {}),
      };
      if (origin === "plan" && record.planVersion !== planVersion) throw new Error("Odśwież aplikację, aby użyć właściwej wersji planu.");

      if (action.kind === "finish") {
        if ((record.doneDate ?? null) !== action.expectedDate || record.note !== action.expectedNote) {
          throw new Error("Zapis zmienił się na innym urządzeniu. Otwórz pozycję ponownie.");
        }
        record.doneDate = action.date;
        record.note = action.note;
      } else {
        if (origin !== "plan" || !waterUsesMeasurements(itemKey)) throw new Error("Ta kontrola nie ma licznika oznaczeń.");
        const entries = { ...record.measurements };
        const previousDate = entries[action.id];
        if (action.kind === "add") {
          if (previousDate) return;
          if (Object.keys(entries).length >= waterMeasurementTarget) throw new Error("Zapisano już sześć oznaczeń.");
          entries[action.id] = action.date;
        } else {
          if (!previousDate || previousDate !== action.expectedDate) {
            throw new Error("Oznaczenie zmieniło się na innym urządzeniu. Otwórz pozycję ponownie.");
          }
          if (action.kind === "remove") delete entries[action.id];
          else entries[action.id] = action.date;
        }
        record.measurements = entries;
      }
      if (!online()) throw new Error("Brak połączenia. Twoje zmiany pozostają w otwartym formularzu.");
      record.revision = (record.revision || 0) + 1;
      transaction.set(target, record);
    });
  }

  return { save, createControl, changeControl };
}
