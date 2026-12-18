import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isSentRecordingForCleanup,
  selectSentRecordings,
  summarizeRecordingSpace,
} from "../src/lib/recordings-cleanup.js";

const sent = (over = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  source: "queue",
  state: "odeslano",
  ownership: "current",
  localState: "complete-audio",
  revision: "r1",
  fileRevision: "f1",
  sizeBytes: 1_000_000,
  allowedActions: { delete: true },
  ...over,
});

describe("úklid odeslaných (#209)", () => {
  it("vybere potvrzeně odeslanou nahrávku vlastního účtu", () => {
    expect(selectSentRecordings([sent()])).toHaveLength(1);
  });

  // Sabotážní kontrola výběru: každá z podmínek zvlášť musí nahrávku vyřadit.
  it.each([
    ["čeká na odeslání", { state: "ceka" }],
    ["odesílá se", { state: "odesila" }],
    ["selhala", { state: "selhalo" }],
    ["cizí účet", { ownership: "other" }],
    ["vlastník neověřen", { ownership: "unavailable" }],
    ["osiřelá mimo frontu", { source: "orphan", state: "orphan" }],
    ["chybí zvuk", { localState: "missing-audio" }],
    ["vadný manifest", { localState: "invalid-manifest" }],
    ["právě se nahrává", { recordingInProgress: true }],
    ["odesílání zamčené", { uploadLocked: true }],
    ["mazání nepovoleno", { allowedActions: { delete: false } }],
    ["chybí revize fronty", { revision: null }],
    ["chybí revize souborů", { fileRevision: undefined }],
  ])("nevybere: %s", (_name, over) => {
    expect(isSentRecordingForCleanup(sent(over))).toBe(false);
  });

  it("nesmí spadnout na nesmyslném vstupu a nevybere nic", () => {
    expect(selectSentRecordings(null)).toEqual([]);
    expect(selectSentRecordings([null, undefined, 3, "x", {}])).toEqual([]);
  });

  it("součet odděluje odeslané a neznámou velikost nepočítá jako nulu", () => {
    const summary = summarizeRecordingSpace([
      sent({ sizeBytes: 2_000_000 }),
      sent({ id: "b", sizeBytes: null }),
      sent({ id: "c", state: "ceka", sizeBytes: 5_000_000 }),
    ]);
    expect(summary).toMatchObject({
      totalBytes: 7_000_000, totalCount: 3, totalUnknownCount: 1,
      sentBytes: 2_000_000, sentCount: 2, sentUnknownCount: 1,
    });
  });

  it("hlavní proces maže výhradně přes selectSentRecordings a stávající bezpečnou cestu", () => {
    const main = readFileSync(new URL("../electron/main.cjs", import.meta.url), "utf8");
    const handler = main.slice(main.indexOf('handleValidated("recordings:cleanup-sent"'),
      main.indexOf('handleValidated("recordings:play"'));
    expect(handler).toContain("selectSentRecordings(snapshot.items)");
    expect(handler).toContain("store.deleteRecording({");
    expect(handler).toContain("expectedRevision: row.revision");
    expect(handler).toContain("expectedFileRevision: row.fileRevision");
    expect(handler).toContain("trashItem: (filePath) => shell.trashItem(filePath)");
    expect(handler).toContain("dialog.showMessageBox");
    // Review: po dialogu se ověří stabilita účtu, souběžný úklid je odmítnutý a nahrávka
    // s běžící kopií se přeskočí.
    expect(handler).toContain("sentCleanupInFlight");
    expect(handler).toContain("sentCleanupAuthIsStable(generation)");
    expect(handler).toContain("recordingCopyOperations.has(row.id)");
    expect(handler.indexOf("readCurrentValidQueueOwnerFingerprint() !== ownerFingerprint"))
      .toBeGreaterThan(handler.indexOf("dialog.showMessageBox"));
    // Retenci úklid nesmí měnit.
    expect(handler).not.toMatch(/setRetention|retentionSettingsStore/u);
    // Dialog je před prvním smazáním.
    expect(handler.indexOf("dialog.showMessageBox")).toBeLessThan(handler.indexOf("store.deleteRecording"));
  });
});
