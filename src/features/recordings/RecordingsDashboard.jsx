import { OsaIcon } from "../../components/osa/OsaIcon.jsx";
import { selectOsaRecordings, osaRecordingNode } from "../../lib/osa-recordings.js";
import { OsaHistoryControls, OsaStations } from "../../components/osa/index.js";
import { RecordingUploadPreferences, freshRecordingUploadPreferences, uploadCompanyErrorMessage } from "../../components/UploadCompanySelector.jsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArchiveIcon, ArrowLeftIcon, ArrowRightIcon, CheckIcon, MicIcon, RefreshIcon, WaitingIcon } from "../../components/Icons.jsx";
import { formatSize as formatSharedSize, recordingSizeText } from "../../lib/format-size.js";
import { summarizeRecordingSpace } from "../../lib/recordings-cleanup.js";
import { recordingDeletionFailureMessage } from "../recording/deletion-message.js";
import { countLabel } from "../../lib/count-label.js";
import { recordingDisplayTitle } from "../../lib/recording-display.js";
import { recordingDeliveryStatus } from "../../lib/recording-delivery-status.js";
import { transcriptionNotice } from "../../lib/recording-transcription.js";

import "./day-polish.css";

const RECORDING_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REVISION_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const VERIFICATION_STATUSES = new Set([
  "complete", "incomplete", "server_failed", "mismatch", "invalid_response",
  "not_verified", "not_found_for_account", "rate_limited", "local_rate_limited",
  "auth_error", "network_error",
]);

function safeText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function safeNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeActions(value) {
  return Object.fromEntries(["send", "retry", "claim"].map((key) => {
    const action = value?.[key];
    const retryAt = safeNonNegativeInteger(action?.retryAt);
    return [key, { allowed: action?.allowed === true, reason: safeText(action?.reason),
      ...(retryAt !== null ? { retryAt } : {}) }];
  }));
}

function normalizeRecordingItem(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (
    value.kind !== "recording"
    || typeof value.id !== "string"
    || !RECORDING_ID_PATTERN.test(value.id)
  ) return null;
  const revision = typeof value.revision === "string" && REVISION_PATTERN.test(value.revision)
    ? value.revision
    : null;
  const rawCreatedAt = safeText(value.createdAt);
  const createdAt = rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt)) ? rawCreatedAt : null;
  const actions = normalizeActions(value.actions);
  return {
    recordingInProgress: value.recordingInProgress === true,
    id: value.id,
    revision,
    fileRevision: typeof value.fileRevision === "string" && REVISION_PATTERN.test(value.fileRevision)
      ? value.fileRevision : null,
    title: safeText(value.title),
    uploadPreferences: value.uploadPreferences ?? null,
    uploadPreferencesLocked: value.uploadPreferencesLocked === true,
    uploadIntent: value.uploadIntent === "approved" ? "approved" : "held",
    ...(transcriptionNotice(value.transcription) ? { transcription: value.transcription } : {}),
    state: safeText(value.state) ?? "neznámý",
    deliveryState: ["pending", "ready", "failed"].includes(value.deliveryState)
      ? value.deliveryState : null,
    createdAt,
    durationMs: safeNonNegativeInteger(value.durationMs),
    sizeBytes: safeNonNegativeInteger(value.sizeBytes),
    uploadSizeBytes: safeNonNegativeInteger(value.uploadSizeBytes),
    originalsSizeBytes: safeNonNegativeInteger(value.originalsSizeBytes),
    originalsCount: safeNonNegativeInteger(value.originalsCount) ?? 0,
    blockReason: safeText(value.blockReason)
      ?? ((value.requiresHumanAction === true || value.state === "selhalo") ? safeText(value.lastFailureReason) : null),
    lastFailureReason: safeText(value.lastFailureReason),
    sendingDisabledReason: safeText(value.sendingDisabledReason),
    uploadRetryAt: safeNonNegativeInteger(value.uploadRetryAt),
    nextAttemptAt: safeNonNegativeInteger(value.nextAttemptAt),
    ownership: ["unknown", "current", "other", "unavailable"].includes(value.ownership)
      ? value.ownership
      : "unavailable",
    requiresHumanAction: value.requiresHumanAction === true,
    source: value.source === "orphan" ? "orphan" : "queue",
    localState: ["complete-audio", "partial-audio", "missing-audio", "invalid-manifest"]
      .includes(value.localState) ? value.localState : "invalid-manifest",
    localReason: safeText(value.localReason),
    actions,
    canClaim: actions.claim.allowed && value.recordingInProgress !== true,
    canDelete: value.allowedActions?.delete === true,
    canConfigureUpload: value.canConfigureUpload === true && value.recordingInProgress !== true,
    uploadLocked: value.uploadLocked === true,
    canRetry: actions.retry.allowed && value.recordingInProgress !== true,
    canSend: actions.send.allowed && value.recordingInProgress !== true,
  };
}

function normalizeSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.items)) {
    throw new TypeError("Hlavní proces nevrátil lokální přehled nahrávek");
  }
  return {
    items: value.items.map(normalizeRecordingItem).filter(Boolean),
    unreadableCount: safeNonNegativeInteger(value.unreadableCount) ?? 0,
  };
}

function normalizeVerification(value, item) {
  if (
    !value || typeof value !== "object" || Array.isArray(value)
    || value.id !== item.id || value.revision !== item.revision
    || typeof value.verifiedAt !== "string" || !Number.isFinite(Date.parse(value.verifiedAt))
    || !value.tracks || typeof value.tracks !== "object" || Array.isArray(value.tracks)
  ) throw new TypeError("Hlavní proces nevrátil platné ověření nahrávky");
  const tracks = {};
  for (const track of ["delivery", "microphone", "system"]) {
    const result = value.tracks[track];
    if (!result) continue;
    if (
      typeof result !== "object" || Array.isArray(result)
      || !VERIFICATION_STATUSES.has(result.status)
      || !Array.isArray(result.mismatchFields)
      || result.mismatchFields.some((field) => !["declared_bytes", "sha256", "missing_chunks"].includes(field))
    ) throw new TypeError("Hlavní proces nevrátil platný výsledek stopy");
    tracks[track] = { status: result.status, mismatchFields: [...new Set(result.mismatchFields)] };
  }
  if (Object.keys(tracks).length === 0) throw new TypeError("Ověření neobsahuje žádnou stopu");
  return { tracks, verifiedAt: value.verifiedAt };
}

function localDayKey(value) {
  if (!value) return "unknown";
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dayLabel(value) {
  if (!value) return "Datum není známé";
  if (localDayKey(value) === localDayKey(new Date().toISOString())) return "Dnes";
  return new Intl.DateTimeFormat("cs-CZ", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(value));
}

function groupDays(items) {
  const groups = new Map();
  for (const item of items) {
    const key = localDayKey(item.createdAt);
    if (!groups.has(key)) groups.set(key, { key, createdAt: item.createdAt, items: [] });
    groups.get(key).items.push(item);
  }
  return [...groups.values()].sort((a, b) => a.key === "unknown" ? 1 : b.key === "unknown" ? -1 : b.key.localeCompare(a.key))
    .map((group) => ({ ...group, items: group.items.sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "")) }));
}

function identityKey(value) {
  return typeof value?.email === "string" && value.email.trim() ? value.email.trim() : null;
}

function formatCreatedAt(value) {
  if (!value) return "Datum není známé";
  return new Intl.DateTimeFormat("cs-CZ", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function formatClockTime(value) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("cs-CZ", { hour: "2-digit", minute: "2-digit" })
    .format(new Date(value));
}

function formatDuration(value) {
  if (value === null) return "Délka není známá";
  const totalSeconds = Math.round(value / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes} min ${seconds} s` : `${seconds} s`;
}

function formatSize(value) {
  if (value === null) return "Velikost není známá";
  return formatSharedSize(value);
}

function itemSizeText(item) {
  return recordingSizeText({
    uploadBytes: item.uploadSizeBytes,
    originalsBytes: item.originalsSizeBytes,
    originalsCount: item.originalsCount,
  }) ?? formatSize(item.sizeBytes ?? null);
}

function accountExplanation(authState) {
  if (authState === "expired") {
    return "Přihlášení vypršelo. Otevři panel LuDone a přihlas se znovu.";
  }
  if (authState === "signed-out") {
    return "Pro převzetí nahrávky se nejdřív přihlas v panelu LuDone.";
  }
  if (authState !== "signed-in") {
    return "Stav přihlášení není ověřený. Převzetí teď není dostupné.";
  }
  return null;
}

const LOCAL_STATE_LABELS = Object.freeze({
  "complete-audio": "Zvuk je kompletní",
  "partial-audio": "Část zvuku chybí",
  "missing-audio": "Zvukové soubory chybí",
  "invalid-manifest": "Data nahrávky jsou poškozená",
});

function recordingSourceLabel(item) {
  return item.source === "orphan" ? "Jen na Macu" : "Místní fronta";
}

function isLocalOnly(item) {
  return item.source === "orphan" || (item.state === "ceka" && item.uploadIntent === "held");
}

function matchesRecordingFilter(item, filter) {
  if (filter === "local") return isLocalOnly(item);
  if (filter === "delivery") return !isLocalOnly(item);
  return true;
}

const VERIFICATION_LABELS = Object.freeze({
  complete: "Na serveru je úplná a shoduje se",
  incomplete: "Na serveru ještě není úplná",
  server_failed: "Server zpracování označil jako neúspěšné",
  mismatch: "Serverová data se neshodují s lokálním manifestem",
  invalid_response: "Server vrátil neplatnou odpověď",
  not_verified: "Na serveru nelze ověřit bez známého ID",
  not_found_for_account: "Pro tento účet server záznam nenašel",
  rate_limited: "Server dočasně omezil další ověřování",
  local_rate_limited: "Hodinový limit ručního ověřování je vyčerpaný",
  auth_error: "Ověření vyžaduje nové platné přihlášení",
  network_error: "Server se nepodařilo kontaktovat",
});

const TRACK_LABELS = Object.freeze({
  delivery: "Stereo WebM/Opus",
  microphone: "Mikrofon",
  system: "Systémový zvuk",
});

export function RecordingsDashboard({ authState, authIdentity, authOrigin, onDetailChange, osa = false, queueOnly = false, detailId = null }) {
  const [view, setView] = useState({
    state: "loading", items: [], unreadableCount: 0, message: "",
  });
  const [claimingId, setClaimingId] = useState(null);
  const [sendingDisabledById, setSendingDisabledById] = useState({});
  const [returnedCooldown, setReturnedCooldown] = useState(null);
  const [clockTick, setClockTick] = useState(0);
  const [actingId, setActingId] = useState(null);
  const [verifyingId, setVerifyingId] = useState(null);
  const [verificationById, setVerificationById] = useState({});
  const [verificationErrorById, setVerificationErrorById] = useState({});
  const [filter, setFilter] = useState("all");
  const [cleaning, setCleaning] = useState(false);
  const [cleanupMessage, setCleanupMessage] = useState("");
  const [openDetailId, setOpenDetailId] = useState(detailId);
  const [query, setQuery] = useState({ search: "", period: "all", filter: "all", page: 1, from: "", to: "" });
  const [playback, setPlayback] = useState(null);
  const [preferencesById, setPreferencesById] = useState({});
  const [preferenceMessageById, setPreferenceMessageById] = useState({});
  const [preferenceFailedById, setPreferenceFailedById] = useState({});
  const [copyExportNameById, setCopyExportNameById] = useState({});
  const [copyExportMessageById, setCopyExportMessageById] = useState({});
  const [copyExportingId, setCopyExportingId] = useState(null);
  const openDetailIdRef = useRef(detailId);
  const active = useRef(true);
  const claimInFlight = useRef(false);
  const copyExportOperation = useRef(null);
  const copyExportLifecycle = useRef(0);
  const copyExportNameRef = useRef({});
  const copyExportNameGeneration = useRef(new Map());
  const copyExportItems = useRef(view.items);
  copyExportItems.current = view.items;
  const loadGeneration = useRef(0);
  const pendingConfiguration = useRef(null);
  const verificationGeneration = useRef(0);
  const previousAuthState = useRef(authState);
  const currentIdentity = identityKey(authIdentity) && typeof authOrigin === "string" && authOrigin
    ? `${authOrigin}|${identityKey(authIdentity)}` : null;
  const renderAuth = useRef({ state: authState, identity: currentIdentity, epoch: 0 });
  if (renderAuth.current.state !== authState || renderAuth.current.identity !== currentIdentity) {
    renderAuth.current = { state: authState, identity: currentIdentity, epoch: renderAuth.current.epoch + 1 };
  }
  const identityRef = useRef(currentIdentity);
  const copyExportIdentity = useRef(currentIdentity);
  copyExportIdentity.current = currentIdentity;
  const authRef = useRef(authState);
  authRef.current = authState;

  const load = useCallback(() => {
    const requestGeneration = ++loadGeneration.current;
    const requestIdentity = identityRef.current;
    const requestAuthEpoch = renderAuth.current.epoch;
    verificationGeneration.current += 1;
    setVerificationErrorById({});
    setSendingDisabledById({});
    setVerifyingId(null);
    const listLocalRecordings = window.ludone?.listLocalRecordings;
    if (typeof listLocalRecordings !== "function") {
      setView({ state: "error", items: [], unreadableCount: 0, message: "Přehled nahrávek není dostupný." });
      return Promise.resolve();
    }
    setView((current) => current.state === "ready"
      ? { ...current, refreshing: true, message: "" }
      : { ...current, state: "loading", message: "" });
    return Promise.resolve()
      .then(() => listLocalRecordings())
      .then((snapshotValue) => {
        if (active.current && requestGeneration === loadGeneration.current) {
          const snapshot = normalizeSnapshot(snapshotValue);
          const copyOperation = copyExportOperation.current;
          const latestCopyItem = copyOperation
            ? snapshot.items.find((candidate) => candidate.id === copyOperation.id)
            : null;
          if (copyOperation && (
            !latestCopyItem
            || latestCopyItem.revision !== copyOperation.queueRev
            || latestCopyItem.fileRevision !== copyOperation.fileRev
          )) {
            copyExportOperation.current = null;
            copyExportLifecycle.current += 1;
            setCopyExportingId((current) => current === copyOperation.id ? null : current);
          }
          setVerificationById((current) => Object.fromEntries(Object.entries(current).filter(([id, result]) => {
            const item = snapshot.items.find((candidate) => candidate.id === id);
            return item && !item.recordingInProgress && item.ownership === "current"
              && result.identity && result.identity === identityRef.current
              && item.revision === result.revision && item.fileRevision === result.fileRevision;
          })));
          setView({ state: "ready", ...snapshot, snapshotIdentity: requestIdentity, snapshotAuthEpoch: requestAuthEpoch,
            snapshotGeneration: requestGeneration, refreshing: false, message: "" });
          if (openDetailIdRef.current && !snapshot.items.some((item) => item.id === openDetailIdRef.current)) {
            openDetailIdRef.current = null;
            setOpenDetailId(null);
            onDetailChange?.(false);
          }
        }
      })
      .catch(() => {
        if (active.current && requestGeneration === loadGeneration.current) {
          setView((current) => current.state === "ready"
            ? { ...current, refreshing: false, message: "Přehled se nepodařilo obnovit. Zobrazuji poslední známý stav." }
            : { state: "error", items: [], unreadableCount: 0, message: "Nahrávky se nepodařilo načíst." });
        }
      });
  }, [onDetailChange]);

  useEffect(() => {
    active.current = true;
    void load();
    return () => {
      active.current = false;
      copyExportLifecycle.current += 1;
      pendingConfiguration.current?.resolve("identity_changed");
      pendingConfiguration.current = null;
    };
  }, [load]);

  useEffect(() => {
    const identityChanged = currentIdentity && identityRef.current !== currentIdentity;
    const invalid = authState === "signed-out" || authState === "expired" || (authState === "signed-in" && !currentIdentity);
    const copyOperation = copyExportOperation.current;
    if (copyOperation && (invalid || authState !== "signed-in"
      || copyOperation.identity !== currentIdentity)) {
      copyExportOperation.current = null;
      copyExportLifecycle.current += 1;
      setCopyExportingId((current) => current === copyOperation.id ? null : current);
    }
    if (identityChanged || invalid) {
      verificationGeneration.current += 1;
      setVerificationById({});
      setVerificationErrorById({});
      setVerifyingId(null);
    }
    if (currentIdentity) identityRef.current = currentIdentity;
    if (invalid) identityRef.current = null;
    if (previousAuthState.current !== authState || identityChanged) {
      previousAuthState.current = authState;
      if (authState === "unknown") {
        loadGeneration.current += 1;
        setView((current) => current.refreshing ? { ...current, refreshing: false } : current);
      } else {
        void load();
      }
    }
  }, [authState, currentIdentity, load]);

  useEffect(() => {
    const pending = pendingConfiguration.current;
    if (!pending || authState === "unknown") return;
    let error = null;
    if (authState !== "signed-in" || currentIdentity !== pending.identity) {
      error = "identity_changed";
    } else if (view.message && !view.refreshing) {
      error = "snapshot_unavailable";
    } else if (view.snapshotIdentity === pending.identity && view.snapshotAuthEpoch === renderAuth.current.epoch
      && view.snapshotGeneration >= pending.snapshotGeneration) {
      const saved = view.items.find((item) => item.id === pending.id);
      if (saved?.ownership !== "current" || saved.fileRevision !== pending.fileRevision
        || saved.uploadPreferences?.companyId !== pending.preferences.companyId
        || saved.uploadPreferences?.visibility !== pending.preferences.visibility) error = "stale_snapshot";
    } else {
      return;
    }
    pendingConfiguration.current = null;
    pending.resolve(error);
  }, [authState, currentIdentity, view]);

  const verify = async (item) => {
    if (
      item.recordingInProgress || !currentIdentity || verifyingId !== null || authState !== "signed-in" || !item.revision
      || typeof window.ludone?.verifyRecording !== "function"
    ) return;
    const actionGeneration = verificationGeneration.current;
    setVerifyingId(item.id);
    setVerificationErrorById((current) => ({ ...current, [item.id]: null }));
    try {
      const raw = await window.ludone.verifyRecording(item.id, item.revision);
      const result = { ...normalizeVerification(raw, item), identity: currentIdentity, revision: item.revision, fileRevision: item.fileRevision };
      if (active.current && actionGeneration === verificationGeneration.current) {
        setVerificationById((current) => ({ ...current, [item.id]: result }));
      }
    } catch {
      if (active.current && actionGeneration === verificationGeneration.current) {
        setVerificationErrorById((current) => ({
          ...current,
          [item.id]: "Serverové ověření se nepodařilo. Lokální nahrávka zůstává beze změny.",
        }));
      }
    } finally {
      if (active.current && actionGeneration === verificationGeneration.current) {
        setVerifyingId(null);
      }
    }
  };

  const openWeb = async (item, track) => {
    if (item.recordingInProgress || authRef.current !== "signed-in" || typeof window.ludone?.openRecordingInLuDone !== "function" || !item.revision) return;
    try {
      await window.ludone.openRecordingInLuDone(item.id, item.revision, track);
    } catch {
      if (active.current) {
        setVerificationErrorById((current) => ({
          ...current,
          [item.id]: "Detail v LuDone se nepodařilo otevřít.",
        }));
      }
    }
  };

  const claim = async (item) => {
    if (
      item.recordingInProgress || !item.canClaim || claimInFlight.current
      || authState !== "signed-in"
      || !item.revision
      || typeof window.ludone?.claimRecording !== "function"
    ) return;
    claimInFlight.current = true;
    loadGeneration.current += 1;
    setClaimingId(item.id);
    try {
      const result = await window.ludone.claimRecording(item.id, item.revision);
      if (result?.claimed === true || result?.claimed === false) {
        await load();
      }
    } catch {
      if (active.current) {
        setView({
          state: "error",
          items: [],
          unreadableCount: 0,
          message: "Převzetí se nepodařilo. Načti čerstvý seznam a zkus to znovu.",
        });
      }
    } finally {
      claimInFlight.current = false;
      if (active.current) setClaimingId(null);
    }
  };

  const disabledExplanation = accountExplanation(authState);
  const rateLimitedUntil = authState === "signed-in" && returnedCooldown?.identity === currentIdentity
    ? returnedCooldown.retryAt : 0;
  const deadlines = [rateLimitedUntil, ...view.items.flatMap((item) => [item.actions.send.retryAt ?? 0, item.actions.retry.retryAt ?? 0])]
    .filter((time) => time > Date.now());
  const nextDeadline = deadlines.length > 0 ? Math.min(...deadlines) : null;
  useEffect(() => {
    if (nextDeadline === null) return undefined;
    const delay = Math.min(Math.max(0, nextDeadline - Date.now()) + 20, 2_147_483_647);
    const timer = window.setTimeout(() => { setClockTick((tick) => tick + 1); void load(); }, delay);
    return () => window.clearTimeout(timer);
  }, [nextDeadline, clockTick, load]);
  const presentations = new Map(view.items.map((snapshotItem) => {
    const snapshotMatches = authState === "signed-in" && currentIdentity && view.snapshotIdentity === currentIdentity
      && view.snapshotAuthEpoch === renderAuth.current.epoch;
    const item = authState === "signed-in" && !snapshotMatches
      ? { ...snapshotItem, ownership: "unavailable", uploadPreferences: null,
        canClaim: false, canRetry: false, canSend: false, actions: normalizeActions(null) }
      : snapshotItem;
    const cached = verificationById[item.id];
    const verification = snapshotMatches && item.ownership === "current" && !item.recordingInProgress
      && cached?.identity === currentIdentity && cached.revision === item.revision
      && cached.fileRevision === item.fileRevision ? cached : null;
    const verified = verification && Object.values(verification.tracks).length > 0
      && Object.values(verification.tracks).every((track) => track.status === "complete");
    // Rozpracované volby posuzuj jen tam, kde editor opravdu existuje; zamčený editor hlásí null (review #201 k4).
    const preference = item.canConfigureUpload ? preferencesById[item.id] : undefined;
    const mismatchedPreferences = !item.uploadPreferencesLocked && preference
      && (!preference.value || preference.value.companyId !== item.uploadPreferences?.companyId
        || preference.value.visibility !== item.uploadPreferences?.visibility);
    const status = recordingDeliveryStatus(item, { verified: Boolean(verified), authState,
      busy: actingId !== null, missingRevision: !item.revision || !item.fileRevision,
      preferenceDirty: preference?.dirty, preferenceConflict: preference?.conflict,
      preferencesMismatch: mismatchedPreferences, preferenceFailed: item.canConfigureUpload && preferenceFailedById[item.id],
      sendingDisabled: sendingDisabledById[item.id] === true, rateLimitedUntil });
    return [snapshotItem.id, { item, snapshotMatches, verification, verified, status }];
  }));
  const statusFor = (item) => presentations.get(item.id).status.tone;
  const osaItems = queueOnly ? view.items.filter((item) => ["waiting", "attention"].includes(statusFor(item))) : view.items;
  const selected = selectOsaRecordings(osaItems, query, new Date(), statusFor);
  const filteredItems = osa ? (detailId ? view.items.filter((item) => item.id === detailId) : selected.items) : view.items.filter((item) => matchesRecordingFilter(item, filter));
  const spaceSummary = summarizeRecordingSpace(view.items);
  const cleanupSent = async () => {
    if (cleaning) return;
    setCleaning(true);
    setCleanupMessage("");
    try {
      const result = await window.ludone.cleanupSentRecordings();
      if (!active.current) return;
      if (result.outcome === "done") {
        setCleanupMessage(`Do koše přesunuto ${result.deleted}${result.failed > 0 ? `, nepodařilo se ${result.failed}` : ""}${result.skipped > 0 ? `, ponecháno ${result.skipped} (běží jiná činnost)` : ""}. Místo se uvolní po vysypání koše.`);
      } else if (result.outcome === "nothing") setCleanupMessage("Není co uklízet.");
      else if (result.outcome === "busy") setCleanupMessage("Teď běží nahrávání nebo odesílání. Zkus to později.");
      else if (result.outcome === "unconfirmed") setCleanupMessage("Přihlášení nelze ověřit, nic se nesmazalo.");
      if (result.outcome !== "cancelled") void load();
    } catch {
      if (active.current) setCleanupMessage("Úklid se nepodařil. Nic dalšího se nesmazalo; obnov přehled.");
    } finally {
      if (active.current) setCleaning(false);
    }
  };
  const filterCounts = {
    all: view.items.length,
    local: view.items.filter((item) => matchesRecordingFilter(item, "local")).length,
    delivery: view.items.filter((item) => matchesRecordingFilter(item, "delivery")).length,
  };
  const configure = async (item) => {
    const choice = preferencesById[item.id]?.value;
    if (!choice || actingId !== null || !item.revision || !item.fileRevision || item.uploadPreferencesLocked
      || authState !== "signed-in" || !currentIdentity || view.snapshotIdentity !== currentIdentity
      || view.snapshotAuthEpoch !== renderAuth.current.epoch || item.ownership !== "current") return false;
    const identity = identityRef.current;
    const authEpoch = renderAuth.current.epoch;
    const isCurrent = () => identity && identity === identityRef.current && authRef.current === "signed-in"
      && authEpoch === renderAuth.current.epoch;
    setActingId(item.id);
    setPreferenceMessageById((current) => ({ ...current, [item.id]: "Ukládám volby…" }));
    let writeConfirmed = false;
    try {
      const preferences = await freshRecordingUploadPreferences(choice);
      if (!isCurrent()) throw new Error("identity_changed");
      const result = await window.ludone.configureRecordingUpload({ id: item.id, queueRev: item.revision,
        fileRev: item.fileRevision, ...preferences });
      if (result?.configured !== true) throw new Error("not_configured");
      writeConfirmed = true;
      if (!active.current) return false;
      const verifiedSnapshot = new Promise((resolve) => {
        pendingConfiguration.current = { id: item.id, identity, fileRevision: item.fileRevision, preferences,
          snapshotGeneration: loadGeneration.current + 1, resolve };
      });
      void load();
      const verificationError = await verifiedSnapshot;
      if (!active.current) return false;
      if (verificationError) throw new Error(verificationError);
      setPreferenceFailedById((current) => ({ ...current, [item.id]: false }));
      setPreferencesById((current) => ({ ...current, [item.id]: { ...current[item.id], value: preferences, dirty: false,
        saveVersion: (current[item.id]?.saveVersion ?? 0) + 1 } }));
      setPreferenceMessageById((current) => ({ ...current, [item.id]: "Volby jsou uložené. Odeslání spustíš dalším kliknutím." }));
      if (detailId) await window.ludone.setDetailDirty(false);
      return true;
    } catch (error) {
      if (!active.current) return false;
      setPreferenceFailedById((current) => ({ ...current, [item.id]: true }));
      if (!writeConfirmed && authRef.current !== "unknown") await load();
      setPreferenceMessageById((current) => ({ ...current, [item.id]: writeConfirmed
        ? `Uložení bylo potvrzeno, ale výsledek nelze ověřit. ${uploadCompanyErrorMessage(error)} Ověř volby znovu.`
        : `Volby se nepodařilo uložit. ${uploadCompanyErrorMessage(error)} Ověř volby a ulož je znovu.` }));
      return false;
    } finally { if (active.current) setActingId(null); }
  };
  const exportCopy = async (item) => {
    if (authRef.current !== "signed-in" || !copyExportIdentity.current
      || view.snapshotIdentity !== copyExportIdentity.current || view.snapshotAuthEpoch !== renderAuth.current.epoch
      || item.recordingInProgress || copyExportOperation.current !== null || item.ownership !== "current"
      || !item.revision || !item.fileRevision
      || typeof window.ludone?.exportRecordingCopy !== "function") return;
    const name = copyExportNameRef.current[item.id] ?? item.title ?? "";
    const operation = {
      id: item.id,
      identity: copyExportIdentity.current,
      queueRev: item.revision,
      fileRev: item.fileRevision,
      lifecycle: copyExportLifecycle.current,
      nameGeneration: copyExportNameGeneration.current.get(item.id) ?? 0,
    };
    copyExportOperation.current = operation;
    setCopyExportingId(item.id);
    setCopyExportMessageById((current) => ({ ...current, [item.id]: "" }));
    const isCurrent = () => {
      const latestItem = copyExportItems.current.find((candidate) => candidate.id === operation.id);
      return active.current
        && copyExportOperation.current === operation
        && copyExportLifecycle.current === operation.lifecycle
        && copyExportIdentity.current === operation.identity
        && (copyExportNameGeneration.current.get(operation.id) ?? 0) === operation.nameGeneration
        && latestItem?.revision === operation.queueRev
        && latestItem?.fileRevision === operation.fileRev;
    };
    try {
      const result = await window.ludone.exportRecordingCopy(item.id, {
        queueRev: item.revision,
        fileRev: item.fileRevision,
        recordingName: name,
      });
      if (isCurrent()) {
        setCopyExportMessageById((current) => ({
          ...current,
          [item.id]: result?.ok === true
            ? `Kopie ${result.fileName} je uložená ve Stažených.`
            : result?.message || "Kopii se nepodařilo uložit.",
        }));
      }
    } catch {
      if (isCurrent()) setCopyExportMessageById((current) => ({
        ...current,
        [item.id]: "Kopii se nepodařilo uložit. Nahrávka zůstala beze změny.",
      }));
    } finally {
      if (copyExportOperation.current === operation) {
        copyExportOperation.current = null;
        if (active.current) setCopyExportingId(null);
      }
    }
  };
  const updateCopyExportName = (id, event) => {
    const value = event.currentTarget.value;
    copyExportNameRef.current = { ...copyExportNameRef.current, [id]: value };
    copyExportNameGeneration.current.set(
      id,
      (copyExportNameGeneration.current.get(id) ?? 0) + 1,
    );
    setCopyExportNameById((current) => ({ ...current, [id]: value }));
    setCopyExportMessageById((current) => ({ ...current, [id]: "" }));
  };
  const saveBeforeClose = useRef(null);
  saveBeforeClose.current = async (id) => {
    const item = view.items.find((candidate) => candidate.id === detailId);
    const success = item ? await configure(item) : false;
    await window.ludone.finishDetailSave(id, success);
  };
  useEffect(() => {
    if (!detailId || typeof window.ludone?.onDetailSaveRequested !== "function") return undefined;
    return window.ludone.onDetailSaveRequested((id) => { void saveBeforeClose.current?.(id); });
  }, [detailId]);
  const runAction = async (item, method) => {
    if (!["revealRecording", "deleteRecording"].includes(method) && (authState !== "signed-in" || !currentIdentity
      || view.snapshotIdentity !== currentIdentity || view.snapshotAuthEpoch !== renderAuth.current.epoch)) return;
    // Stejné pravidlo jako při vykreslení: rozpracované volby jen tam, kde editor existuje.
    const preference = item.canConfigureUpload ? preferencesById[item.id] : undefined;
    const mismatched = !item.uploadPreferencesLocked && preference
      && (!preference.value || preference.value.companyId !== item.uploadPreferences?.companyId
        || preference.value.visibility !== item.uploadPreferences?.visibility);
    if (["sendRecording", "retryRecording"].includes(method)
      && (preference?.dirty || preference?.conflict || mismatched
        || (item.canConfigureUpload && preferenceFailedById[item.id]))) return;
    if (method === "sendRecording" && !item.actions.send.allowed) return;
    if (method === "retryRecording" && !item.actions.retry.allowed) return;
    if (item.recordingInProgress || actingId !== null || !item.fileRevision || (method === "deleteRecording" && (item.uploadLocked || !item.canDelete))
      || (method !== "deleteRecording"
      && method !== "revealRecording" && !item.revision)
      || typeof window.ludone?.[method] !== "function") return;
    const actionIdentity = currentIdentity;
    const actionAuthEpoch = renderAuth.current.epoch;
    setActingId(item.id);
    try {
      const result = await window.ludone[method]({
        id: item.id, queueRev: item.revision, fileRev: item.fileRevision,
      });
      await load();
      if (active.current && result?.outcome === "rate_limited" && Number.isSafeInteger(result.retryAt)
        && result.retryAt > Date.now() && actionIdentity && identityRef.current === actionIdentity
        && authRef.current === "signed-in" && renderAuth.current.epoch === actionAuthEpoch) {
        setReturnedCooldown({ identity: actionIdentity, retryAt: result.retryAt });
      }
      if (active.current && result?.outcome === "disabled") {
        setSendingDisabledById((current) => ({ ...current, [item.id]: true }));
      }
      if (active.current && (result?.outcome === "partial_failure"
        || (method === "deleteRecording" && result?.outcome !== "deleted" && result?.outcome !== "cancelled"))) {
        setVerificationErrorById((current) => ({
          ...current,
          [item.id]: method === "deleteRecording" ? recordingDeletionFailureMessage(result)
            : "Část souborů se nepodařilo přesunout. Zbývající soubory i záznam ve frontě zůstaly zachované.",
        }));
      }
    } catch (error) {
      if (active.current) setVerificationErrorById((current) => ({
        ...current, [item.id]: method === "deleteRecording" ? recordingDeletionFailureMessage(error)
          : "Akci nelze provést nad neaktuální nahrávkou. Obnov přehled.",
      }));
    } finally {
      if (active.current) setActingId(null);
    }
  };

  return (
    <div className={`recordings-dashboard${openDetailId ? " recordings-dashboard--detail" : ""}`} data-testid="recordings-dashboard">
      {osa && !detailId && <OsaHistoryControls placement="filters" query={query} result={selected} onChange={(patch) => setQuery((current) => ({ ...current, ...patch, page: patch.page ?? 1 }))} />}
      {osa && selected.error && <p role="alert">{selected.error}</p>}
      {detailId && <button type="button" className="button button--small" onClick={() => window.ludone.returnToNowPanel()}>Zpět do panelu</button>}
      {detailId && view.state === "ready" && filteredItems.length === 0 && <p role="status">Nahrávka už není v místním přehledu dostupná.</p>}
      <div className="recordings-dashboard__toolbar">
        {!osa && view.state === "ready" && view.items.length > 0 && (
          <div className="recordings-dashboard__filters" role="group" aria-label="Filtrovat nahrávky">
            {[
              ["all", "Vše"],
              ["local", "Jen na Macu"],
              ["delivery", "Odesílání"],
            ].map(([value, label]) => (
              <button
                type="button"
                key={value}
                className="recordings-dashboard__filter"
                data-filter={value}
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {label}<span>{filterCounts[value]}</span>
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="button button--small"
          disabled={view.state === "loading" || view.refreshing || authState === "unknown"}
          onClick={() => void load()}
        >
          <RefreshIcon />
          Obnovit přehled
        </button>
      </div>
      {view.state === "ready" && view.items.length > 0 && (
        <div className="recordings-dashboard__space" data-testid="recordings-space">
          <p role="status">
            {`Nahrávky na tomto Macu zabírají ${formatSharedSize(spaceSummary.totalBytes)}`}
            {spaceSummary.totalUnknownCount > 0 ? ` (u ${spaceSummary.totalUnknownCount} velikost neznáme)` : ""}
            {spaceSummary.sentCount > 0
              ? `, z toho ${spaceSummary.sentCount} už odeslaných ${formatSharedSize(spaceSummary.sentBytes)}.`
              : ". Žádná odeslaná nahrávka k úklidu."}
          </p>
          {spaceSummary.sentCount > 0 && typeof window.ludone?.cleanupSentRecordings === "function" && (
            <button type="button" className="button button--small" disabled={cleaning || view.refreshing}
              onClick={() => void cleanupSent()}>
              Uklidit odeslané
            </button>
          )}
          {cleanupMessage && <p role="status">{cleanupMessage}</p>}
        </div>
      )}
      {view.state === "loading" && <p role="status">Načítám nahrávky…</p>}
      {view.state === "ready" && view.message && <p role="alert">{view.message}</p>}
      {view.state === "error" && (
        <div className="recordings-dashboard__error" role="alert">
          <p>{view.message}</p>
          <button type="button" className="button button--small" onClick={() => void load()}>
            Načíst znovu
          </button>
        </div>
      )}
      {view.state === "ready" && view.items.length === 0 && view.unreadableCount === 0 && (
        <p className="recordings-dashboard__empty">Na tomto Macu nejsou žádné nahrávky k zobrazení.</p>
      )}
      {view.state === "ready" && view.items.length > 0 && !view.items.some((item) => localDayKey(item.createdAt) === localDayKey(new Date().toISOString())) && (
        <p className="recordings-dashboard__today-empty">Dnes zatím žádná nahrávka. Historie je níže.</p>
      )}
      {view.state === "ready" && view.items.length > 0 && filteredItems.length === 0 && (
        <p className="recordings-dashboard__empty">V tomto přehledu teď nejsou žádné nahrávky.</p>
      )}
      {view.state === "ready" && (filteredItems.length > 0 || view.unreadableCount > 0) && (
        <ul className="recordings-dashboard__list" aria-label="Lokální nahrávky">
          {groupDays(filteredItems).map((day) => (
            <li className="recordings-day" key={day.key} data-day={day.key}>
              <h2 className="recordings-day__heading">{dayLabel(day.createdAt)} <span>{countLabel(day.items.length, "nahrávka", "nahrávky", "nahrávek")}</span></h2>
              <ul className="recordings-day__items">
          {day.items.map((snapshotItem) => {
            const { item, snapshotMatches, verification, verified, status } = presentations.get(snapshotItem.id);
            const claimable = snapshotMatches && item.canClaim;
            const ownerLabel = !snapshotMatches ? "Vlastník není ověřen" : item.ownership === "current" ? "Tento účet"
              : item.ownership === "other" ? "Jiný účet" : "Vlastník není ověřen";
            const canVerify = snapshotMatches && item.source === "queue" && item.ownership === "current"
              && item.revision && item.localState !== "invalid-manifest";
            const verifiedEditorOwner = snapshotMatches && item.ownership === "current";
            const retainedEditor = preferencesById[item.id] && (authState !== "signed-in"
              || (preferencesById[item.id].identity === currentIdentity && !snapshotMatches));
            const retainedCopy = !snapshotMatches && view.snapshotIdentity
              && (authState === "unknown" || (authState === "signed-in" && currentIdentity === view.snapshotIdentity));
            const canEditCompany = item.canConfigureUpload;
            const claimDisabledReason = recordingDeliveryStatus(item, { busy: claimingId !== null,
              missingRevision: !item.revision, transportAction: false }).disabledReasons.claim;
            const journeyStage = item.recordingInProgress ? -1 : verified && status.tone === "sent" ? 3
              : item.state === "odeslano" ? (item.localState === "complete-audio" ? 0 : -1)
                : status.tone === "waiting" ? 1 : item.localState === "complete-audio" ? 0 : -1;
            return (
              <li className="recordings-timeline__entry" key={item.id} data-recording-id={item.id} data-osa-node={osaRecordingNode(item, Boolean(verified), status.tone)}
                data-recording-state={item.state} data-upload-intent={item.uploadIntent}
                data-detail-active={openDetailId === item.id ? "true" : "false"}>
                <time className="recordings-timeline__time" dateTime={item.createdAt ?? undefined}>
                  {formatClockTime(item.createdAt)}
                </time>
                <details
                  className="recording-queue-card"
                  data-testid="recording-detail"
                  open={openDetailId === item.id}
                  onToggle={(event) => {
                    const isOpen = event.currentTarget.open;
                    openDetailIdRef.current = isOpen ? item.id : null;
                    setOpenDetailId(isOpen ? item.id : null);
                    onDetailChange?.(isOpen);
                  }}
                >
                  <summary className="recording-queue-card__summary" onClick={(event) => {
                    if (osa && !detailId) {
                      event.preventDefault();
                      window.ludone.openRecordingDetail(item.id);
                    }
                  }}>
                    <span className="recording-queue-card__back"><ArrowLeftIcon /> Zpět na den</span>
                    <span className="recording-queue-card__detail-date">{dayLabel(item.createdAt)} · {formatClockTime(item.createdAt)}</span>
                    <span className="recording-queue-card__source-icon" aria-hidden="true"><MicIcon /></span>
                    <span className="recording-queue-card__heading">
                      <strong>{recordingDisplayTitle(item.title, item.createdAt)}</strong>
                      <span className={`recording-queue-card__delivery recording-queue-card__delivery--${verified && status.tone === "sent" ? "verified" : status.tone}`}>
                        {status.label}
                      </span>
                      {status.action && <small className="recording-queue-card__next-action">{status.action.type === "login"
                        ? "Přihlas se v panelu LuDone." : status.action.type === "company"
                          ? "Zkontroluj firmu v panelu LuDone." : `${status.action.label} v detailu`}</small>}
                    </span>
                    <span className="recording-queue-card__facts">
                      <span>{formatCreatedAt(item.createdAt)}</span>
                      <span>{formatDuration(item.durationMs)}</span>
                      {item.sizeBytes !== null && <span>{itemSizeText(item)}</span>}
                    </span>
                    <span className={`recording-queue-card__local recording-queue-card__local--${item.localState}`}>
                      {item.recordingInProgress ? "Nahrávání ještě není dokončené" : item.localState === "complete-audio" ? "Zvuk připraven" : LOCAL_STATE_LABELS[item.localState]}
                    </span>
                    <span className="recording-queue-card__detail-label">Otevřít detail</span>
                    <ArrowRightIcon />
                  </summary>
                  <div className="recording-queue-card__detail">
                    <header className="recording-queue-card__detail-heading">
                      <h1>{recordingDisplayTitle(item.title, item.createdAt)}</h1>
                      <p>{formatCreatedAt(item.createdAt)} · {formatDuration(item.durationMs)} · {itemSizeText(item)}</p>
                    </header>
                    <ol className="recording-queue-card__journey" aria-label="Postup nahrávky">
                      {["Na Macu", "Ve frontě", "Odesláno", "Ověřeno"].map((label, index) => (
                        <li className={index <= journeyStage ? "is-complete" : ""} key={label}>
                          {index <= journeyStage ? <CheckIcon /> : <WaitingIcon />}
                          <span>{label}</span>
                        </li>
                      ))}
                    </ol>
                    <section className="recording-queue-card__storage" aria-labelledby={`recording-storage-${item.id}`}>
                      <div className="recording-queue-card__storage-heading">
                        <h2 id={`recording-storage-${item.id}`}>Uložení a přístup</h2>
                        <span className={`recording-queue-card__delivery recording-queue-card__delivery--${verified && status.tone === "sent" ? "verified" : status.tone}`}>
                          {status.label}
                        </span>
                      </div>
                      <dl>
                        <dt>Vlastník</dt><dd>{ownerLabel}</dd>
                        <dt>Cílová firma</dt><dd>{snapshotMatches && item.ownership === "current" ? item.uploadPreferences?.companyName ?? "U této nahrávky není název cílové firmy dostupný." : "Název firmy nelze pro tento účet ověřit."}</dd>
                        <dt>Přístup</dt><dd>{snapshotMatches && item.ownership === "current" ? (item.uploadPreferences?.visibility === "company" ? "Sdílená ve firmě" : "Soukromá") : "Přístup nelze pro tento účet ověřit."}</dd>
                        <dt>Zvuk</dt><dd>{item.recordingInProgress ? "Nahrává se · soubor ještě není uzavřený" : item.localState === "complete-audio" ? "Zvuk je kompletní · místní soubor" : LOCAL_STATE_LABELS[item.localState]}</dd>
                        <dt>Lokální kopie</dt><dd>{item.recordingInProgress ? "Nahrávání probíhá na tomto Macu" : item.localState === "complete-audio" ? "Zachována na tomto Macu" : "Stav místních souborů vyžaduje pozornost"}</dd>
                        <dt>Uložení</dt><dd>{recordingSourceLabel(item)}</dd>
                      </dl>
                    </section>
                    {(snapshotMatches || retainedCopy) && snapshotItem.source === "queue" && snapshotItem.ownership === "current"
                      && snapshotItem.deliveryState === "ready" && !snapshotItem.recordingInProgress
                      && snapshotItem.revision && snapshotItem.fileRevision
                      && typeof window.ludone?.exportRecordingCopy === "function" && (
                        <section className="recording-queue-card__copy" aria-label="Export kopie"
                          hidden={!snapshotMatches} style={!snapshotMatches ? { display: "grid", visibility: "hidden" } : undefined}>
                          <h2>Exportovat kopii</h2>
                          <label htmlFor={`recording-copy-name-${item.id}`}>Název souboru</label>
                          <input
                            id={`recording-copy-name-${item.id}`}
                            className="recording-queue-card__copy-name"
                            data-testid="recording-copy-name"
                            type="text"
                            value={copyExportNameById[item.id] ?? item.title ?? ""}
                            disabled={!snapshotMatches}
                            onChange={(event) => updateCopyExportName(item.id, event)}
                            onInput={(event) => updateCopyExportName(item.id, event)}
                          />
                          <button type="button" className="button button--small"
                            data-testid="export-saved-recording-copy"
                            disabled={!snapshotMatches || copyExportingId !== null}
                            onClick={() => void exportCopy(item)}>
                            Exportovat kopii…
                          </button>
                          {copyExportMessageById[item.id] && (
                            <p className="recording-queue-card__copy-status" data-testid="recording-copy-export-status" role="status">
                              {copyExportMessageById[item.id]}
                            </p>
                          )}
                        </section>
                      )}
                    {openDetailId === item.id && (verifiedEditorOwner || retainedEditor) && !item.recordingInProgress
                      && typeof window.ludone?.configureRecordingUpload === "function" && (
                        <div hidden={!verifiedEditorOwner} style={!verifiedEditorOwner ? { display: "block", visibility: "hidden" } : undefined}><RecordingUploadPreferences key={item.id}
                          initialValue={snapshotItem.uploadPreferences} identityKey={currentIdentity} surface="detail"
                          saveVersion={preferencesById[item.id]?.saveVersion ?? 0}
                          locked={!canEditCompany} disabled={!verifiedEditorOwner} busy={actingId !== null}
                          onChange={(value, dirty) => {
                            setPreferencesById((current) => {
                              const previous = verifiedEditorOwner && current[item.id]?.identity !== currentIdentity
                                ? null : current[item.id];
                              return { ...current, [item.id]: { ...previous, value,
                                dirty: value && dirty !== undefined ? dirty : previous?.dirty ?? false,
                                identity: verifiedEditorOwner ? currentIdentity : previous?.identity ?? null } };
                            });

                            if (dirty && value) setPreferenceMessageById((current) => ({ ...current, [item.id]: "Neuložená změna. Uložení voleb samo nic neodešle." }));
                          }}
                          onUserChange={(dirty) => {
                            setPreferencesById((current) => ({ ...current, [item.id]: { ...current[item.id], dirty } }));
                            if (!dirty && !preferenceFailedById[item.id]) setPreferenceMessageById((current) => ({
                              ...current, [item.id]: "Žádné neuložené změny.",
                            }));
                            if (detailId) void window.ludone.setDetailDirty(dirty).catch(() => {
                              setPreferenceFailedById((current) => ({ ...current, [item.id]: true }));
                            });
                          }}
                          onConflictChange={(conflict) => setPreferencesById((current) => ({
                            ...current, [item.id]: { ...current[item.id], conflict },
                          }))}
                          onAcceptStored={() => {
                            if (!verifiedEditorOwner) return;
                            setPreferenceFailedById((current) => ({ ...current, [item.id]: false }));
                            setPreferenceMessageById((current) => ({ ...current, [item.id]: "Převzaté volby jsou uložené." }));
                          }}
                          onSave={() => void configure(item)} stateMessage={preferenceMessageById[item.id]} stateError={preferenceFailedById[item.id]} /></div>
                      )}
                    <section className="recording-queue-card__context-card" aria-label="Pracovní kontext">
                      <span className="recording-queue-card__context-icon" aria-hidden="true"><ArchiveIcon /></span>
                      <div>
                        <strong>Bez pracovního úseku</strong>
                        <p>K nahrávce zatím není připojený pracovní kontext.</p>
                        <small>LuTrack v desktopové aplikaci zatím není aktivní.</small>
                      </div>
                    </section>
                    {!item.recordingInProgress && item.localReason && <p className="recording-queue-card__issue" role="status">{item.localReason}</p>}
                    {!item.recordingInProgress && status.reason === "Převzatá nahrávka čeká na volbu odeslání" && <p className="recording-queue-card__issue" role="status">Převzatá nahrávka čeká na volbu odeslání. Vyber firmu a potvrď Odeslat.</p>}
                    {transcriptionNotice(item.transcription) && <p className="recording-queue-card__issue" data-testid="recording-transcription-status" role="status">{transcriptionNotice(item.transcription)}</p>}
                    <p className="recording-queue-card__web-note">Přepis a analýzu otevřeš v LuDone na webu.</p>
                    {item.recordingInProgress && <p role="status">Akce budou dostupné po dokončení nahrávání.</p>}
                    {!snapshotMatches && snapshotItem.ownership === "current" && <p role="status">Pro serverové ověření musí být potvrzený účet i prostředí LuDone.</p>}
                    <OsaStations mac={{ status: item.localState === "complete-audio" ? "Zvuk připraven" : LOCAL_STATE_LABELS[item.localState], error: item.localState !== "complete-audio", description: "Místní kopie na tomto Macu", actions: <>{osa && item.fileRevision && item.localState === "complete-audio" && <button type="button" className="button button--small" disabled={item.recordingInProgress || actingId !== null} onClick={async () => {
                    try {
                      const response = await window.ludone.playRecording({ id: item.id, queueRev: item.revision, fileRev: item.fileRevision });
                      if (!active.current) return;
                      if (response?.outcome === "ready" && /^ludone:\/\/app\/media\/[0-9a-f-]{36}$/u.test(response?.url)) {
                        setVerificationErrorById((current) => ({ ...current, [item.id]: null }));
                        setPlayback({ id: item.id, url: response.url, label: response.label });
                      } else {
                        const message = response?.outcome === "missing"
                          ? "Zvuk na tomto Macu chybí nebo je neúplný. Původní stopy zkontroluj ve Finderu."
                          : response?.outcome === "stale"
                            ? "Přehled nahrávek je zastaralý. Obnov ho a zkus přehrání znovu."
                            : "Přehrání teď nejde bezpečně potvrdit. Zkus to znovu.";
                        setPlayback(null);
                        setVerificationErrorById((current) => ({ ...current, [item.id]: message }));
                      }
                    } catch (error) {
                      console.error("Přehrávání místní nahrávky selhalo", error);
                      if (active.current) {
                        setPlayback(null);
                        setVerificationErrorById((current) => ({ ...current, [item.id]: "Při otevírání zvuku došlo k chybě aplikace. Zkus přehrání znovu." }));
                      }
                    }
                  }}><OsaIcon name="play" size={17} /> Přehrát dostupný zvuk</button>}
                  {playback?.id === item.id && <audio controls autoPlay src={playback.url} aria-label={playback.label || "Přehrávání místní nahrávky"} onError={() => setVerificationErrorById((current) => ({ ...current, [item.id]: "Zvuk už není dostupný; obnov přehled." }))} />}
                {item.fileRevision && item.localState !== "invalid-manifest" && (
                  <button type="button" className="button button--small recording-action--reveal"
                    disabled={item.recordingInProgress || actingId !== null}
                    onClick={() => void runAction(item, "revealRecording")}><OsaIcon name="folder" size={17} /> Ukázat ve Finderu</button>
                )}
                {item.canDelete && (
                  <button type="button" className="button button--small recording-action--delete"
                    disabled={item.recordingInProgress || item.uploadLocked || !item.fileRevision || actingId !== null}
                    onClick={() => {
                      if (window.confirm("Opravdu smazat? Nahrávka se smaže z tohoto Macu a nejde vrátit.")) {
                        void runAction(item, "deleteRecording");
                      }
                    }}><OsaIcon name="trash" size={17} /> Smazat nahrávku</button>
                )}
</> }} server={{ status: verification && !verified ? VERIFICATION_LABELS[Object.values(verification.tracks).find(result => result.status !== "complete").status] : status.label, verified: Boolean(verified && status.tone === "sent"), error: status.tone === "attention" || Boolean(verification && Object.values(verification.tracks).some(result => result.status !== "complete")), description: verification ? [...new Set(Object.values(verification.tracks).map(result => VERIFICATION_LABELS[result.status]))].join(" · ") : item.state === "odeslano" ? "Na serveru neověřeno" : "Přepis a analýza jsou na webu", actions: <>                {claimable && (<>
                  <button
                    type="button"
                    className="button button--primary recording-action--claim"
                    disabled={Boolean(claimDisabledReason)}
                    onClick={() => void claim(item)}
                  >
                    {claimingId === item.id ? "Přebírám…" : "Převzít nahrávku"}
                  </button>
                  {claimDisabledReason && <p className="recording-queue-card__action-reason" role="status">{claimDisabledReason}</p>}
                  <p>Převzetí nahrávky ji neodešle. Potom vyber firmu a výslovně potvrď odeslání.</p>
                </>)}
                {!snapshotMatches && snapshotItem.canClaim && disabledExplanation && <p role="status">{disabledExplanation}</p>}
                {status.action?.type === "login" && <p role="status">
                  {authState === "signed-in"
                    ? "V panelu LuDone otevři Nastavení → Účet → Pokročilé nastavení, odhlas se a znovu přihlas."
                    : "V panelu LuDone otevři přihlášení a přihlas se znovu."}
                </p>}
                {status.action?.type === "company" && snapshotMatches && <>
                  {canEditCompany ? <button type="button" className="button button--primary recording-action--company" onClick={(event) => {
                    const card = event.currentTarget.closest(".recording-queue-card");
                    const select = card?.querySelector('[data-testid="recording-upload-company"]');
                    if (select && !select.disabled) { select.scrollIntoView?.({ block: "nearest" }); select.focus(); }
                  }}>Vybrat firmu</button> : item.uploadPreferencesLocked && item.canRetry
                    ? <p role="status">Firma této nahrávky je pevně daná. Po obnovení přístupu k této firmě zkus odeslání znovu.</p>
                    : !item.uploadPreferencesLocked && <p role="status">V panelu LuDone otevři Nastavení → Účet a vyber firmu pro odesílání.{item.canRetry ? " Potom se vrať k nahrávce a zvol Zkusit znovu." : ""}</p>}
                </>}
                {canVerify && (
                  <button
                    type="button"
                    className="button button--small recording-action--verify"
                    disabled={item.recordingInProgress || !currentIdentity || authState !== "signed-in" || verifyingId !== null}
                    title={!currentIdentity ? "Pro serverové ověření musí být potvrzený účet i prostředí LuDone." : undefined}
                    onClick={() => void verify(item)}
                  >
                    {verifyingId === item.id ? "Ověřuji…" : "Ověřit v LuDone"}
                  </button>
                )}
                {snapshotMatches && !verified && item.canSend && (<>
                  <button type="button" className="button button--primary recording-action--send"
                    disabled={Boolean(status.disabledReasons.send)}
                    onClick={() => void runAction(item, "sendRecording")}><OsaIcon name="cloud" size={17} /> Odeslat</button>
                  {status.disabledReasons.send && <p className="recording-queue-card__action-reason" role="status">{status.disabledReasons.send}</p>}
                </>)}
                {snapshotMatches && !verified && ["retry", "company"].includes(status.action?.type) && item.canRetry && (<>
                  <button type="button" className="button button--small recording-action--retry"
                    disabled={Boolean(status.disabledReasons.retry)}
                    onClick={() => void runAction(item, "retryRecording")}>Zkusit znovu</button>
                  {status.disabledReasons.retry && <p className="recording-queue-card__action-reason" role="status">{status.disabledReasons.retry}</p>}
                </>)}
                {snapshotMatches && !verified && status.disabledReason && (!status.action
                  || (status.action.type === "company" && !item.canRetry))
                  && <p className="recording-queue-card__action-reason" role="status">{status.disabledReason}</p>}
</> }} />
                {verification && (
                  <div className="recording-queue-card__verification" aria-label="Výsledek serverového ověření">
                    {Object.entries(verification.tracks).map(([track, result]) => (
                      <div className="recording-queue-card__track" key={track} data-status={result.status}>
                        <span><strong>{TRACK_LABELS[track]}</strong>: {VERIFICATION_LABELS[result.status]}</span>
                        {result.status === "complete" && (
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => void openWeb(item, track)}
                          >
                            Otevřít v LuDone
                          </button>
                        )}
                      </div>
                    ))}
                    <small>Ověřeno {formatCreatedAt(verification.verifiedAt)}</small>
                  </div>
                )}
                {verificationErrorById[item.id] && (
                  <p className="recording-queue-card__verification-error" role="alert">
                    {verificationErrorById[item.id]}
                  </p>
                )}
                    <details className="recording-queue-card__technical">
                      <summary>Technické údaje</summary>
                      <code>ID: {item.id.slice(0, 8)}</code>
                    </details>
                  </div>
                </details>
              </li>
            );
          })}
              </ul>
            </li>
          ))}
          {view.unreadableCount > 0 && (
            <li className="recording-queue-card recording-queue-card--invalid" data-testid="unreadable-recordings">
              <strong>Poškozená data bez bezpečné identity</strong>
              <p>
                {countLabel(view.unreadableCount, "nahrávku", "nahrávky", "nahrávek")} nelze bezpečně zobrazit ani použít.
              </p>
            </li>
          )}
        </ul>
      )}
      {osa && !detailId && <OsaHistoryControls placement="pagination" query={query} result={selected} onChange={(patch) => setQuery((current) => ({ ...current, ...patch, page: patch.page ?? 1 }))} />}
    </div>
  );
}
