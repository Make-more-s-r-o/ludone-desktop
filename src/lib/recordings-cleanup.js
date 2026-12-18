/**
 * Úklid už odeslaných nahrávek (ludone-desktop#209, bod 5).
 *
 * 🔴 Jediné místo, které rozhoduje, co se smí při ručním úklidu odstranit. Používá ho hlavní
 * proces (výběr před smazáním) i přehled (součet místa), aby se číslo v tlačítku a skutečný
 * výběr nemohly rozejít. Výchozí odpověď je vždy „nevybrat“: nahrávka bez potvrzeného
 * odeslání, cizí, běžící, zamčená nebo s nečitelným manifestem se nikdy nevybere.
 */
import { QUEUE_STATES } from "./queue.js";

function knownBytes(item) {
  return Number.isSafeInteger(item?.sizeBytes) && item.sizeBytes >= 0 ? item.sizeBytes : null;
}

/**
 * Potvrzené odeslání = fronta má stav „odesláno“ (server přijal nahrávku), nahrávka patří
 * aktuálnímu účtu, má kompletní zvuk a čitelný manifest a smí se mazat běžnou cestou.
 * @param {unknown} item
 * @returns {boolean}
 */
export function isSentRecordingForCleanup(item) {
  return Boolean(item)
    && typeof item === "object"
    && item.source === "queue"
    && item.state === QUEUE_STATES.SENT
    && item.ownership === "current"
    && item.localState === "complete-audio"
    && item.recordingInProgress !== true
    && item.uploadLocked !== true
    && item.allowedActions?.delete === true
    && typeof item.revision === "string"
    && typeof item.fileRevision === "string";
}

/**
 * @param {unknown} items
 * @returns {Array<object>}
 */
export function selectSentRecordings(items) {
  return Array.isArray(items) ? items.filter(isSentRecordingForCleanup) : [];
}

/**
 * Součet místa pro přehled. Neznámá velikost se nepočítá jako nula: jen se oddělí a ukáže.
 * @param {unknown} items
 */
export function summarizeRecordingSpace(items) {
  const list = Array.isArray(items) ? items : [];
  const sent = selectSentRecordings(list);
  const sum = (rows) => rows.reduce((total, row) => total + (knownBytes(row) ?? 0), 0);
  const unknown = (rows) => rows.filter((row) => knownBytes(row) === null).length;
  return {
    totalBytes: sum(list),
    totalCount: list.length,
    totalUnknownCount: unknown(list),
    sentBytes: sum(sent),
    sentCount: sent.length,
    sentUnknownCount: unknown(sent),
  };
}
