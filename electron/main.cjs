const {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  Tray,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
} = require("electron");
const { createDetailCloseGuard } = require("./detail-close.cjs");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const {
  POVOLENI_HOSTITELE_ISSUERU,
  UPLOAD_SCOPE,
  createAuthController,
  createAuthSessionCoordinator,
  createPermissionRequestHandler,
  createPermissionStatusHandler,
  refreshStoredAuthSession,
  sessionMatchesAuthContext,
  tokenSessionFilePath,
  trustedRemoteEndpoint,
  updateStoredAuthSessionCompany,
} = require("./auth.cjs");
const { fetchCompanies } = require("./companies.cjs");
const { createQueueScheduler } = require("./queue-scheduler.cjs");
const {
  createOutboundQueueStore,
  deriveQueueOwnerFingerprint,
  loadQueue,
  recoverOrphanedRecordings,
  saveQueueAtomically,
} = require("./queue.cjs");
const { createRecordingUploadSend, createTranscriptionRequest } = require("./upload-client.cjs");
const {
  createLivePendingDelivery,
  ensureMeetingAudioReady,
  MeetingAudioError,
} = require("./meeting-audio.cjs");
const { createRecordingVerifier } = require("./recording-verification.cjs");
const { createUploadCompanySelectionController } = require("./upload-company-selection.cjs");
const { companyIdentity, validCompanyName } = require("./upload-company-default.cjs");
const { measureRecordingStorage } = require("./recording-storage.cjs");
const { RETENTION_POLICIES, applyRetention } = require("./retention.cjs");
const {
  AUTH_ORIGINS,
  createApplicationSettingsStore,
  createRetentionSettingsStore,
  createAuthOriginStore,
  createDockVisibilityStore,
  createQueueOwnerSecretStore,
} = require("./settings.cjs");
const {
  TRACKING_STATES,
  createTrackingStore,
  handleRendererGone,
} = require("./tracking.cjs");
const {
  RecordingNameValidationError,
  exportRecordingCopy,
  inspectOpusWebm,
  recordingTimeline,
  validateUploadRecordingName,
} = require("./recording-export.cjs");
const { trayIsProbablyOutsideStatusArea } = require("./tray-visibility.cjs");

const { recordingAudioResponse } = require("./osa-playback.cjs");
const playbackOffers = new Map();
const { deriveOsaTrayState, OSA_TRAY_LABELS } = require("./osa-tray.cjs");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const DIST_ROOT = path.join(PROJECT_ROOT, "dist");
const manifestModulePromise = import(
  pathToFileURL(path.join(PROJECT_ROOT, "src", "lib", "manifest.js")).href
);
const queueModulePromise = import(
  pathToFileURL(path.join(PROJECT_ROOT, "src", "lib", "queue.js")).href
);
const diagnosticsModulePromise = import(
  pathToFileURL(path.join(PROJECT_ROOT, "src", "lib", "diagnostics.js")).href
);
const uploadCompanyModulePromise = import(
  pathToFileURL(path.join(PROJECT_ROOT, "src", "lib", "upload-company-resolution.js")).href
);
const IS_TEST_RUN = process.env.LUDONE_E2E === "1";
const PANEL_WIDTH = 420;
let panelWidth = PANEL_WIDTH;
const PANEL_MIN_HEIGHT = 180;
const PANEL_MAX_HEIGHT = 720;
const PANEL_SCREEN_MARGIN = 8;
const PANEL_LOAD_TIMEOUT_MS = 5_000;
const TRAY_SETTLE_DELAY_MS = 2_000;
const TRAY_TITLE_INTERVAL_MS = 1_000;
const TRAY_COMMAND_CHANNEL = "tray:command";
const TRAY_SPACE_WARNING_URL = "ludone://tray-warning/index.html#tray-space-warning";
const AUTH_SESSION_STATUS_CHANNEL = "auth:has-session";
const AUTH_COPY_PENDING_URL_CHANNEL = "auth:copy-pending-url";
const QUEUE_ITEM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const QUEUE_ITEM_REVISION_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const COMPANY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const OFFER_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const RETENTION_READ_TIMEOUT_MS = 1_000;
const EXPORT_STAGE_READY_TIMEOUT_MS = 15_000;
const EXPORT_COPY_ATTEMPT_TIMEOUT_MS = 120_000;
const GRACEFUL_QUIT_TIMEOUT_MS = 15_000;
const MAX_RECORDING_CHUNK_BYTES = 8 * 1024 * 1024;
const RECORDING_EXPORT_TRACKS_PRESERVED = "Původní dvě stopy zůstaly uložené.";
const RECORDING_EXPORT_MICROPHONE_PRESERVED = "Původní mikrofonní stopa zůstala uložená.";
const RECORDING_EXPORT_GENERIC_ERROR = "Export se nepodařilo dokončit. Zkuste export znovu.";
const RECORDING_EXPORT_SYSTEM_ERRORS = new Map([
  ["ENOSPC", "Na disku není dost volného místa. Uvolněte místo a zkuste export znovu."],
  ["EDQUOT", "Na disku není dost volného místa. Uvolněte místo a zkuste export znovu."],
  [
    "EACCES",
    "Chybí oprávnění k uložení do složky Stažené. Zkontrolujte oprávnění a zkuste export znovu.",
  ],
  [
    "EPERM",
    "Chybí oprávnění k uložení do složky Stažené. Zkontrolujte oprávnění a zkuste export znovu.",
  ],
  ["ENOENT", "Soubor potřebný k exportu už není dostupný. Zkuste export znovu."],
]);
const RECORDING_TRACKS = new Map([
  ["microphone", "mikrofon"],
  ["system", "system"],
]);
const PROCESS_STARTED_AT = new Date().toISOString();
const recordingSessions = new Map();
const recordingOwnersPreparing = new Map();
const recordingExportStages = new Map();
const recordingCompletionsInFlight = new Set();
// Výslovné kopie jsou přerušitelné a nikdy se neúčastní guardů povinných agend.
const recordingCopyOperations = new Map();
const trackingMutationsInFlight = new Set();

let tray;
let panelWindow;
let panelContentHeight = PANEL_MIN_HEIGHT;
let settingsWindow;
let traySpaceWarningWindow;
let trayState = "signed-out";
let trayApplied = false;
let trayVariantApplied;
let trayTitleApplied;
let trayTitleTimer;
let trayTitleUpdatesStopped = false;
let traySpaceWarningShown = false;
let trayVisibilityTimer;
let isQuitting = false;
let deferredQuitRequest;
const pendingTrayCommands = [];

// Jen tato třída smí předat svůj text uživateli. Přepsání věty její identitu nezmění.
class RecordingExportUserError extends Error {
  constructor(message) {
    super(message);
    this.name = "RecordingExportUserError";
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "ludone",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function registerAppProtocol() {
  protocol.handle("ludone", async (request) => {
    const mediaMatch = /^ludone:\/\/app\/media\/([0-9a-f-]{36})$/u.exec(request.url);
    if (mediaMatch) {
      const offer = playbackOffers.get(mediaMatch[1]);
      if (!offer || Date.now() > offer.expiresAt || !recordingFileActionGuard(offer.event)) {
        logRecordingPlaybackFailure("unconfirmed");
        return new Response(null, { status: 403 });
      }
      let failedOutcome = null;
      try {
        const response = await recordingAudioResponse(request, async () => {
          if (!recordingFileActionGuard(offer.event)) throw new Error("Přehrávání už nelze potvrdit");
          const row = await (await getOutboundQueueStore()).resolveRecordingAudio({
            clientRecordingId: offer.payload.id, expectedRevision: offer.payload.queueRev,
            expectedFileRevision: offer.payload.fileRev, guard: async () => recordingFileActionGuard(offer.event),
          });
          if (row?.outcome !== "ready") {
            failedOutcome = recordingPlaybackOutcome(row?.outcome);
            throw new Error("Zvuk už není dostupný");
          }
          return row;
        });
        if (response.status >= 400) logRecordingPlaybackFailure("unconfirmed");
        return response;
      } catch (error) {
        logRecordingPlaybackFailure(failedOutcome ?? recordingPlaybackErrorOutcome(error) ?? "unconfirmed", error);
        return new Response(null, { status: 409 });
      }
    }
    const requestedPath = decodeURIComponent(new URL(request.url).pathname)
      .replace(/^\/+/, "") || "index.html";
    const targetPath = path.resolve(DIST_ROOT, requestedPath);
    const isInsideDist = targetPath === DIST_ROOT || targetPath.startsWith(`${DIST_ROOT}${path.sep}`);
    if (!isInsideDist) return new Response("Zakázaná cesta", { status: 403 });
    return net.fetch(pathToFileURL(targetPath).toString());
  });
}

function isTrustedAppUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "ludone:") {
      return url.hostname === "app"
        && url.username === ""
        && url.password === ""
        && url.port === ""
        && url.pathname === "/index.html";
    }
    if (url.protocol !== "file:") return false;
    return path.resolve(fileURLToPath(url)) === path.join(DIST_ROOT, "index.html");
  } catch {
    return false;
  }
}

// Do systémového prohlížeče pouštíme jen https. `file:`, `ludone:` ani `javascript:`
// by tam neměly co dělat a `startsWith` by je od https neodlišil spolehlivě.
function isExternalHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isTrustedWebContents(webContents, trustedUrl = isTrustedAppUrl) {
  try {
    return Boolean(webContents && !webContents.isDestroyed() && trustedUrl(webContents.getURL()));
  } catch {
    return false;
  }
}

function isTrustedRecordingSender(event, expectedWebContents, trustedUrl = isTrustedAppUrl) {
  const sender = event?.sender;
  return Boolean(
    expectedWebContents
    && isTrustedWebContents(sender, trustedUrl)
    && sender === expectedWebContents
    && event.senderFrame
    && event.senderFrame === sender.mainFrame
  );
}

function requireTrustedRecordingSender(event) {
  if (!isTrustedRecordingSender(event, panelWindow?.webContents)) {
    throw new Error("Nahrávací IPC odmítnuto: nedůvěryhodný odesílatel");
  }
}

function trustedSenderKind(event) {
  if (isTrustedRecordingSender(event, panelWindow?.webContents)) return "panel";
  if (isTrustedRecordingSender(event, settingsWindow?.webContents)) return "settings";
  if (isTrustedRecordingSender(
    event,
    traySpaceWarningWindow?.webContents,
    (value) => value === TRAY_SPACE_WARNING_URL,
  )) return "tray-space-warning";
  return null;
}

function requireTrustedSender(event, allowedKinds) {
  const senderKind = trustedSenderKind(event);
  if (!senderKind || !allowedKinds.includes(senderKind)) {
    throw new Error("IPC odmítnuto: nedůvěryhodný odesílatel");
  }
}

function isAllowedMediaPermission(webContents, permission, details) {
  let senderFrame = null;
  try {
    if (details?.isMainFrame === true) senderFrame = webContents?.mainFrame;
    requireTrustedSender({ sender: webContents, senderFrame }, ["panel", "settings"]);
    // Nastavení smí zachytávat jen ve svém dokumentu, ne po navigaci na jinou část aplikace.
    if (webContents === settingsWindow?.webContents
      && new URL(webContents.getURL()).hash !== "#settings") return false;
  } catch {
    return false;
  }

  if (!isTrustedAppUrl(details?.requestingUrl)) return false;
  if (permission === "display-capture") return true;
  if (permission !== "media") return false;

  if (Array.isArray(details.mediaTypes)) {
    // Electron hlásí getDisplayMedia se systémovým zvukem jako `media` s prázdným
    // mediaTypes. Tohle povolení samo nic nezachytí: navazující
    // setDisplayMediaRequestHandler znovu ověří důvěryhodný rám panelu či Nastavení a vrátí
    // výhradně obrazovku s audio: "loopback". Jde tedy o dvě nezávislé brány.
    return details.mediaTypes.length === 0
      || (details.mediaTypes.length === 1 && details.mediaTypes[0] === "audio");
  }
  return details.mediaType === "audio";
}

function isTrustedPanelFrame(frame) {
  const panelWebContents = panelWindow?.webContents;
  return Boolean(
    frame
    && panelWebContents
    && trustedSenderKind({ sender: panelWebContents, senderFrame: frame }) === "panel"
    && isTrustedAppUrl(frame.url)
  );
}

function isTrustedSettingsAudioFrame(frame) {
  const webContents = settingsWindow?.webContents;
  try {
    // `new URL` umí vyhodit — `getURL()` vrací prázdný řetězec u okna, které se právě
    // naviguje nebo bylo zničeno. Bez `try` by výjimka vyletěla z asynchronního
    // `setDisplayMediaRequestHandler`, `callback` by se nikdy nezavolal a požadavek by
    // visel místo toho, aby byl čistě odmítnut. Neznámý stav = nedůvěryhodný.
    return Boolean(
      frame
      && webContents
      && isTrustedRecordingSender({ sender: webContents, senderFrame: frame }, webContents)
      && isTrustedAppUrl(frame.url)
      && new URL(frame.url).hash === "#settings"
      && new URL(webContents.getURL()).hash === "#settings"
    );
  } catch {
    return false;
  }
}

function handleValidated(channel, allowedKinds, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    requireTrustedSender(event, allowedKinds);
    if (isQuitting) throw new Error("IPC odmítnuto: aplikace se ukončuje");
    noteUpdateRelevantActivity(channel);
    return handler(event, ...args);
  });
}

function onValidated(channel, allowedKinds, handler) {
  ipcMain.on(channel, (event, ...args) => {
    try {
      requireTrustedSender(event, allowedKinds);
      if (isQuitting) throw new Error("IPC odmítnuto: aplikace se ukončuje");
      noteUpdateRelevantActivity(channel);
      return handler(event, ...args);
    } catch (error) {
      console.error(`[ipc] Odmítnuto ${channel}: ${error.message}`);
      return undefined;
    }
  });
}

function requireNoPayload(channel, extraPayload) {
  if (extraPayload.length > 0) {
    throw new TypeError(`Kanál ${channel} nepřijímá payload`);
  }
}

function requireBooleanPayload(channel, value, extraPayload) {
  if (typeof value !== "boolean" || extraPayload.length > 0) {
    throw new TypeError(`Kanál ${channel} přijímá právě jeden boolean`);
  }
}

function requireAuthOriginPayload(channel, value, extraPayload) {
  if (extraPayload.length > 0 || !AUTH_ORIGINS.includes(value)) {
    throw new TypeError(`Kanál ${channel} přijímá právě jeden známý origin prostředí`);
  }
}

function applyDockVisibility(dockVisible) {
  if (process.platform !== "darwin") return dockVisible;
  if (dockVisible) {
    return Promise.resolve(app.dock.show()).then(() => dockVisible);
  } else {
    app.dock.hide();
    // Electron ignoruje hide() méně než sekundu po show(). Accessory policy je
    // okamžitá pojistka pro rychlé přepnutí a odpovídá výchozímu LSUIElement režimu.
    app.setActivationPolicy("accessory");
  }
  return dockVisible;
}

function queueDockVisibility(dockVisible, { persist = false } = {}) {
  const transition = dockVisibilityTransition.then(async () => {
    if (!persist) return applyDockVisibility(dockVisible);

    const previousValue = dockVisibilityStore.get();
    await dockVisibilityStore.set(dockVisible);
    try {
      return await applyDockVisibility(dockVisible);
    } catch (error) {
      try {
        await dockVisibilityStore.set(previousValue);
        await applyDockVisibility(previousValue);
      } catch (rollbackError) {
        console.error(`[settings] Návrat nastavení Docku selhal: ${rollbackError.message}`);
      }
      throw error;
    }
  });
  // Další změna musí navázat i po chybě předchozího nativního volání. Serializace
  // zároveň brání tomu, aby pomalejší show přebilo novější hide.
  dockVisibilityTransition = transition.catch(() => undefined);
  return transition;
}

function configureWritablePaths() {
  const requestedRoot = process.env.LUDONE_DATA_DIR;
  if (!requestedRoot) return;

  const dataRoot = path.resolve(requestedRoot);
  const pathMap = {
    userData: path.join(dataRoot, "user-data"),
    sessionData: path.join(dataRoot, "session-data"),
    cache: path.join(dataRoot, "cache"),
    crashDumps: path.join(dataRoot, "crash-dumps"),
    temp: path.join(dataRoot, "temp"),
  };
  // Test runs get a temporary appData root too. Auth is intentionally stored
  // outside userData in production; leaving appData untouched would let an E2E
  // profile read the developer's real macOS login session.
  if (IS_TEST_RUN) {
    pathMap.appData = path.join(dataRoot, "app-data");
    pathMap.downloads = path.join(dataRoot, "downloads");
  }

  fs.mkdirSync(dataRoot, { recursive: true });
  for (const [name, target] of Object.entries(pathMap)) {
    fs.mkdirSync(target, { recursive: true });
    app.setPath(name, target);
  }
  const logsPath = path.join(dataRoot, "logs");
  fs.mkdirSync(logsPath, { recursive: true });
  app.setAppLogsPath(logsPath);
}

configureWritablePaths();
app.setName("LuDone Desktop");
app.commandLine.appendSwitch("disable-breakpad");

// Dock i vypínače znají uložené volby ještě před existencí rendereru. Jediná
// instance nastavení zachovává všechny volby při atomickém zápisu téhož souboru.
const applicationSettingsStore = createApplicationSettingsStore({
  filePath: path.join(app.getPath("userData"), "nastaveni", "aplikace.json"),
  log: (message) => console.warn(message),
});
const retentionSettingsStore = createRetentionSettingsStore({
  filePath: path.join(app.getPath("userData"), "nastaveni", "retence.json"),
});
let retentionTimer;
function notifyRecordingStorageChanged() {
  for (const window of [panelWindow, settingsWindow]) {
    if (window && isTrustedWebContents(window.webContents)) window.webContents.send("recordings:storage-changed");
  }
}

const dockVisibilityStore = createDockVisibilityStore({ settingsStore: applicationSettingsStore });
const authOriginStore = createAuthOriginStore({
  filePath: path.join(app.getPath("userData"), "nastaveni", "prostredi.json"),
  log: (message) => console.warn(message),
});
// Tajemství pro otisk vlastníka fronty leží MIMO frontu schválně: kdo získá kopii
// `outgoing.json`, nesmí z ní vyčíst, komu nahrávky patří. Bez tajemství by stačilo
// vyzkoušet e-maily kolegů.
const queueOwnerSecretStore = createQueueOwnerSecretStore({
  filePath: path.join(app.getPath("userData"), "nastaveni", "fronta-vlastnik.json"),
  log: (message) => console.warn(message),
});
let dockVisibilityTransition = Promise.resolve();

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function trayIconName(state) {
  const names = [
    "signed-out",
    "idle",
    "recording",
    "tracking",
    "recording-tracking",
    "queue-waiting",
    "recording-audio-lost",
    "recording-microphone-only",
  ];
  // Brána čte seznam bez druhého výčtu; nový stav se tak přidává na jediné místo.
  if (arguments.length === 0) return [...names];
  return names.includes(state) ? state : "signed-out";
}

// Kolik systémových dialogů o oprávnění právě běží. Dokud je to > 0, panel se po
// ztrátě fokusu NESMÍ schovat: dialog mu fokus vezme vždycky, a protože aplikace nemá
// ikonu v Docku, zmizelý panel je k nerozeznání od pádu. Doloženo 26. 8. 2026 při
// prvním pokusu o test na Google Meetu — uživatel povolil mikrofon a aplikace podle
// něj „spadla“, přestože běžela dál.
let permissionPromptsInFlight = 0;
// Pokusy evidujeme čítačem, protože dvě souběžná přihlášení mohou skončit v jiném
// pořadí; boolean by panel uvolnil už při dokončení prvního z nich.
let authAttemptsInFlight = 0;
let authLogoutsInFlight = 0;
let authOriginChangeInFlight = false;
let authSessionGeneration = 0;
let uploadCompanyGeneration = 0;
let uploadCompanySelectionEpoch = 0;
let authSessionTransitionPromise = null;
let claimDialogGeneration = 0;
let recordingVerifier;
let uploadCompanySelectionController;
// Tato vazba je náhodná a žije jen v procesu; neobsahuje issuer ani subject.
let uploadCompanyIdentityBinding = null;
const activeAuthAttempts = new Set();
const AUTH_CANCEL_CHANNEL = "auth:cancel";

// Vytažené do samostatné čisté funkce schválně — je to jediný způsob, jak tohle
// rozhodnutí otestovat bez GUI (viz tests/panel-blur-guard.test.js).
function shouldHidePanelOnBlur({
  authAttemptsInFlight,
  isTestRun,
  permissionPromptsInFlight,
  settingsVisible,
}) {
  if (isTestRun) return false;
  if (authAttemptsInFlight > 0) return false;
  if (permissionPromptsInFlight > 0) return false;
  if (settingsVisible) return false;
  return true;
}

function trayIconVariant() {
  // Všechny stavy tónuje macOS podle skutečné lišty; rozlišují je tvary alfa masky.
  return "template";
}

function trayImage(state) {
  const iconName = trayIconName(state);
  const iconDirectory = path.join(__dirname, "ikony");
  const iconVariant = trayIconVariant();
  // U šablony rozhoduje výhradně alfa; jednu kanonickou sadu proto používáme v obou
  // motivech. Tím změna vzhledu aplikace zbytečně nepřekreslí systémově tónovanou ikonu.
  const iconTheme = iconVariant === "template" ? "dark" : iconVariant;
  const fileName = `${iconTheme}-${iconName}`;
  const imageBuffer = fs.readFileSync(path.join(iconDirectory, `${fileName}.png`));
  const retinaBuffer = fs.readFileSync(path.join(iconDirectory, `${fileName}@2x.png`));
  const image = nativeImage.createFromBuffer(imageBuffer, { scaleFactor: 1 });
  const retinaImage = nativeImage.createFromBuffer(retinaBuffer, { scaleFactor: 1 });

  if (image.isEmpty() || retinaImage.isEmpty()) {
    throw new Error(`Ikona lišty ${iconName} se nenačetla`);
  }

  image.addRepresentation({ scaleFactor: 2, buffer: retinaBuffer });
  if (iconVariant === "template") image.setTemplateImage(true);
  return image;
}

function osaTrayImage(state) {
  const name = Object.hasOwn(OSA_TRAY_LABELS, state) ? state : "signed-out";
  const root = path.join(__dirname, "osa-ikony");
  const image = nativeImage.createFromBuffer(fs.readFileSync(path.join(root, `${name}.png`)), { scaleFactor: 1 });
  const retina = fs.readFileSync(path.join(root, `${name}@2x.png`));
  if (image.isEmpty()) throw new Error(`Ikona F ${name} se nenačetla`);
  image.addRepresentation({ scaleFactor: 2, buffer: retina });
  image.setTemplateImage(true);
  return image;
}

function osaExportFacts() {
  let saving = recordingCompletionsInFlight.size > 0;
  let decision = false;
  let attention = false;
  for (const stage of recordingExportStages.values()) {
    if (stage.releaseRequested) continue;
    if (stage.exportInFlight || (stage.finalizePromise && !stage.finalizationSettled)) saving = true;
    if (stage.result?.ok === false) attention = true;
    if (stage.recordingFinishSucceeded && stage.finalizationSettled && stage.result?.ok) decision = true;
  }
  return { saving, decision, attention };
}

const TRAY_LABELS = {
  "signed-out": "LuDone · nepřihlášeno",
  idle: "LuDone · připraveno",
  recording: "LuDone · nahrává",
  tracking: "LuDone · LuTrack běží",
  "recording-tracking": "LuDone · nahrává + LuTrack běží",
  "queue-waiting": "LuDone · čeká na odeslání",
  "recording-audio-lost": "LuDone · výpadek systémového zvuku",
  "recording-microphone-only": "LuDone · nahrává jen mikrofon",
};

// 🔴 Jediný zdroj pravdy o tom, co lišta ukazuje. Renderer sem hlásí FAKTA, stav z nich
// odvozuje hlavní proces — proto tahle funkce nebere argument. Dokud stav posílal renderer,
// přežil jeho pád i jeho omyl: spadlé okno nechalo ikonu viset na „nahrává“ donekonečna.
const appState = {
  acceptRendererSignIn: true,
  outboundQueueWaitingCount: 0,
  panelActionOwners: new Set(),
  signedIn: false,
  systemAudioLostOwners: new Set(),
  trackingOwners: new Set(),
  trackingStartedAtByOwner: new Map(),
};

// Nahrávání běží, dokud je aspoň jedna příprava nezrušená nebo aspoň jedna session
// bez rozběhnuté finalizace. Obojí drží hlavní proces sám, takže se na to nikoho neptáme.
function hasLiveRecording() {
  for (const preparation of recordingOwnersPreparing.values()) {
    if (!preparation.cancelled) return true;
  }
  for (const recordingSession of recordingSessions.values()) {
    if (!recordingSession.finalizePromise) return true;
  }
  return false;
}

// Výpadek smí ovlivnit lištu jen tehdy, když stejný renderer skutečně vlastní
// nahrávání, které hlavní proces pořád eviduje jako živé. Samotným booleanem tak
// renderer nevykouzlí nahrávací stav ani nezhorší cizí session.
function hasLiveSystemAudioLoss() {
  for (const ownerId of appState.systemAudioLostOwners) {
    const preparation = recordingOwnersPreparing.get(ownerId);
    if (preparation && !preparation.cancelled && preparation.sources?.includes("system")) {
      return true;
    }
    for (const recordingSession of recordingSessions.values()) {
      if (
        recordingSession.ownerId === ownerId
        && !recordingSession.finalizePromise
        && recordingSession.tracks?.has("system")
      ) return true;
    }
  }
  return false;
}

function hasRecordingExportInFlight() {
  for (const exportStage of recordingExportStages.values()) {
    if (exportStage.exportInFlight) return true;
  }
  return false;
}

function registerRecordingCopyOperation(event, clientRecordingId, roles, exportStage = null) {
  const existing = recordingCopyOperations.get(clientRecordingId);
  if (existing && !existing.cancelled && !existing.settled) {
    throw new RecordingExportUserError("Kopie této nahrávky se už připravuje");
  }
  const operation = {
    cancelled: false,
    cancelReason: null,
    controller: new AbortController(),
    event,
    exportStage,
    generation: authSessionGeneration,
    id: clientRecordingId,
    origin: resolveCurrentAuthIssuer(),
    publicationSubmitted: false,
    publishedFileName: null,
    roles: [...roles],
    sender: event.sender,
    settled: false,
    destroyedListener: null,
    timeoutId: undefined,
  };
  operation.destroyedListener = () => cancelRecordingCopyOperation(operation, "renderer-destroyed");
  recordingCopyOperations.set(clientRecordingId, operation);
  operation.sender.once("destroyed", operation.destroyedListener);
  operation.timeoutId = setTimeout(
    () => cancelRecordingCopyOperation(operation, "EXPORT_TIMEOUT"),
    EXPORT_COPY_ATTEMPT_TIMEOUT_MS,
  );
  return operation;
}

function unregisterRecordingCopyOperation(operation) {
  if (!operation || operation.settled) return;
  operation.settled = true;
  clearTimeout(operation.timeoutId);
  if (recordingCopyOperations.get(operation.id) === operation) {
    recordingCopyOperations.delete(operation.id);
  }
  operation.sender.removeListener("destroyed", operation.destroyedListener);
}

function cancelRecordingCopyOperation(operation, reason) {
  if (!operation || operation.cancelled || operation.settled) return false;
  operation.cancelled = true;
  operation.cancelReason = reason;
  if (recordingCopyOperations.get(operation.id) === operation) {
    recordingCopyOperations.delete(operation.id);
  }
  clearTimeout(operation.timeoutId);
  operation.sender.removeListener("destroyed", operation.destroyedListener);
  operation.controller.abort(Object.assign(new Error("Export kopie byl zrušen"), {
    name: "AbortError",
    code: reason,
  }));
  return true;
}

function cancelRecordingCopyOperations(reason, { clientRecordingId = null, ownerId = null } = {}) {
  let cancelled = 0;
  for (const operation of [...recordingCopyOperations.values()]) {
    if (clientRecordingId !== null && operation.id !== clientRecordingId) continue;
    if (ownerId !== null && operation.sender.id !== ownerId) continue;
    if (cancelRecordingCopyOperation(operation, reason)) cancelled += 1;
  }
  return cancelled;
}

function recordingCopyOperationIsCurrent(operation) {
  if (!operation || operation.cancelled || operation.controller.signal.aborted
    || operation.settled || recordingCopyOperations.get(operation.id) !== operation
    || operation.sender.isDestroyed()
    || operation.generation !== authSessionGeneration
    || operation.origin !== resolveCurrentAuthIssuer()) return false;
  try {
    requireTrustedSender(operation.event, operation.roles);
  } catch {
    return false;
  }
  if (operation.exportStage) {
    const activeStage = recordingExportStages.get(operation.id);
    if (activeStage && activeStage !== operation.exportStage) return false;
    if (operation.exportStage.sessionId !== operation.id
      || operation.exportStage.owner !== operation.sender
      || operation.exportStage.ownerId !== operation.sender.id
      || operation.exportStage.ownerGone
      || operation.exportStage.releaseRequested) return false;
  }
  return true;
}

function recordingCopyAbortError(operation) {
  const error = new Error("Export kopie byl zrušen");
  error.name = "AbortError";
  error.code = operation.cancelReason ?? "ABORT_ERR";
  error.recordingExported = operation.publicationSubmitted ? null : false;
  error.publicationPending = operation.publicationSubmitted;
  if (operation.publicationSubmitted) error.fileName = operation.publishedFileName;
  return error;
}

function awaitRecordingCopyOperation(value, operation) {
  const promise = Promise.resolve(value);
  const { signal } = operation.controller;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(recordingCopyAbortError(operation));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback(result);
    };
    const onAbort = () => finish(reject, recordingCopyAbortError(operation));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((result) => finish(resolve, result), (error) => finish(reject, error));
  });
}

// Čistá funkce schválně — je to jediný způsob, jak tohle rozhodnutí otestovat bez GUI
// (viz tests/tray-authority.test.js). Stejný důvod jako u shouldHidePanelOnBlur.
function deriveTrayState({ microphoneOnly, queueWaiting, recording, signedIn, systemAudioLost, tracking }) {
  if (!signedIn) return "signed-out";
  // Výpadek je zhoršená varianta nahrávání. Nahrávání dál zůstává hlavní agendou,
  // ale červený odznak má přednost před méně závažným odznakem LuTracku.
  if (recording && systemAudioLost) return "recording-audio-lost";
  // Přijatá jediná stopa je tichá informace, která musí zůstat vidět i při LuTracku.
  if (recording && microphoneOnly) return "recording-microphone-only";
  // Nahrávání zůstává při souběhu hlavní agendou, LuTrack ukazuje odznak.
  if (recording && tracking) return "recording-tracking";
  if (recording) return "recording";
  if (tracking) return "tracking";
  // Fronta je pozadí: upozorní jen tehdy, když neběží žádná hlavní agenda.
  if (queueWaiting) return "queue-waiting";
  return "idle";
}

// TDD_TRAY_TITLE_IMPL_20260903: stejný tvar jako panelový formatElapsed.
function formatElapsed(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((value) => String(value).padStart(2, "0")).join(":");
}

// Dva plné časy by v úzké liště zabraly 19 znaků. Při souběhu proto každý údaj
// držíme na pěti: do hodiny MM:SS, potom HHhMM a od 100 hodin 100h+.
function formatCompactTrayElapsed(totalSeconds) {
  const normalizedSeconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(normalizedSeconds / 3600);
  const minutes = Math.floor((normalizedSeconds % 3600) / 60);
  if (hours >= 100) return "100h+";
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}h${String(minutes).padStart(2, "0")}`;
  }
  const seconds = normalizedSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function timestampMilliseconds(value) {
  const milliseconds = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function oldestLiveRecordingStartedAt() {
  const candidates = [];
  for (const preparation of recordingOwnersPreparing.values()) {
    if (preparation.cancelled) continue;
    const startedAt = timestampMilliseconds(preparation.startedAt);
    if (startedAt !== null) candidates.push(startedAt);
  }
  for (const recordingSession of recordingSessions.values()) {
    if (recordingSession.finalizePromise) continue;
    const startedAt = timestampMilliseconds(recordingSession.startedAt);
    if (startedAt !== null) candidates.push(startedAt);
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function oldestTrackingStartedAt() {
  const candidates = [];
  for (const ownerId of appState.trackingOwners) {
    const startedAt = timestampMilliseconds(appState.trackingStartedAtByOwner.get(ownerId));
    if (startedAt !== null) candidates.push(startedAt);
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function currentTrayTitle() {
  const recordingStartedAt = oldestLiveRecordingStartedAt();
  const trackingStartedAt = oldestTrackingStartedAt();
  if (recordingStartedAt === null && trackingStartedAt === null) {
    const facts = osaExportFacts();
    return facts.saving ? "Ukládá se" : facts.decision ? "Uložit" : "";
  }

  const now = Date.now();
  const elapsedSeconds = (startedAt) => (
    Math.max(0, Math.floor((now - startedAt) / 1_000))
  );
  if (recordingStartedAt !== null && trackingStartedAt !== null) {
    // Nahrávání je hlavní agenda stejně jako u ikony, proto zůstává první.
    return `${formatCompactTrayElapsed(elapsedSeconds(recordingStartedAt))}`
      + ` · ${formatCompactTrayElapsed(elapsedSeconds(trackingStartedAt))}`;
  }

  const startedAt = recordingStartedAt ?? trackingStartedAt;
  if (startedAt === null) return "";
  return formatElapsed(elapsedSeconds(startedAt));
}

function clearTrayTitleTimer() {
  if (!trayTitleTimer) return;
  clearInterval(trayTitleTimer);
  trayTitleTimer = undefined;
}

function applyTrayTitle() {
  if (!tray) return;
  const nextTitle = currentTrayTitle();
  if (nextTitle === trayTitleApplied) return;
  tray.setTitle(nextTitle, { fontType: "monospacedDigit" });
  trayTitleApplied = nextTitle;
}

function refreshTrayTitle() {
  if (trayTitleUpdatesStopped) {
    clearTrayTitleTimer();
    return;
  }
  const activityRunning = hasLiveRecording() || appState.trackingOwners.size > 0;
  applyTrayTitle();
  if (!activityRunning) {
    clearTrayTitleTimer();
    return;
  }
  if (trayTitleTimer) return;
  trayTitleTimer = setInterval(applyTrayTitle, TRAY_TITLE_INTERVAL_MS);
  trayTitleTimer.unref?.();
}

function stopTrayTitleUpdates() {
  trayTitleUpdatesStopped = true;
  clearTrayTitleTimer();
}

function refreshTray() {
  const recording = hasLiveRecording();
  const systemAudioLost = hasLiveSystemAudioLoss();
  // Počet stop drží hlavní proces už od přípravy. Nejde o odhad ticha ani výpadek.
  const microphoneOnly = [...recordingOwnersPreparing.values()].some((preparation) => (
    !preparation.cancelled
    && preparation.sources?.length === 1
    && preparation.sources.includes("microphone")
  )) || [...recordingSessions.values()].some((recordingSession) => (
    !recordingSession.finalizePromise
    && recordingSession.tracks?.size === 1
    && recordingSession.tracks.has("microphone")
  ));
  const tracking = appState.trackingOwners.size > 0;
  const queueWaiting = osaQueueFacts.pendingCount > 0;
  const next = deriveOsaTrayState({
    microphoneOnly,
    queueWaiting,
    recording,
    signedIn: appState.signedIn,
    systemAudioLost,
    ...osaExportFacts(),
    attention: osaExportFacts().attention || osaQueueFacts.attention,
    offline: net.isOnline?.() === false || osaQueueFacts.offline,
  });
  const iconVariant = trayIconVariant();
  // `trayApplied` odděluje odvozený stav od naposledy skutečně vykresleného. Bez něj se při
  // startu obojí rovná „signed-out“, funkce skončí předčasně a popisek se nenastaví NIKDY.
  if (next !== trayState || iconVariant !== trayVariantApplied || !trayApplied) {
    trayState = next;
    console.log(
      `[tray] ${new Date().toISOString()} stav=${trayState} nahrávání=${recording} `
      + `výpadekZvuku=${systemAudioLost} jenMikrofon=${microphoneOnly} lutrack=${tracking} `
      + `fronta=${appState.outboundQueueWaitingCount} přihlášen=${appState.signedIn}`,
    );
    if (tray) {
      tray.setImage(osaTrayImage(trayState));
      trayApplied = true;
      trayVariantApplied = iconVariant;
    }
  }
  if (tray) tray.setToolTip(`${OSA_TRAY_LABELS[trayState]}${queueWaiting ? ` · ${osaQueueFacts.pendingCount} čeká` : ""}`);
  refreshTrayTitle();
}

function createTraySpaceWarningWindow() {
  const createdWarningWindow = new BrowserWindow({
    width: 420,
    height: 400,
    minWidth: 420,
    maxWidth: 420,
    minHeight: 400,
    maxHeight: 400,
    show: false,
    backgroundColor: "#2f3034",
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    title: "LuDone běží",
    titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: path.join(__dirname, "tray-space-warning-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  traySpaceWarningWindow = createdWarningWindow;
  createdWarningWindow.once("ready-to-show", () => {
    if (!createdWarningWindow.isDestroyed()) createdWarningWindow.showInactive();
  });
  createdWarningWindow.on("closed", () => {
    if (traySpaceWarningWindow === createdWarningWindow) traySpaceWarningWindow = undefined;
  });
  void createdWarningWindow
    .loadURL(TRAY_SPACE_WARNING_URL)
    .catch((error) => {
      console.error(`[tray] Vysvětlující okno se nepodařilo načíst: ${error.message}`);
      if (!createdWarningWindow.isDestroyed()) createdWarningWindow.close();
    });
}

function checkTrayVisibilityAfterStartup() {
  if (traySpaceWarningShown || isQuitting || !tray) return;

  let probablyOutsideStatusArea;
  try {
    const bounds = tray.getBounds();
    const display = screen.getDisplayMatching(bounds);
    probablyOutsideStatusArea = trayIsProbablyOutsideStatusArea(bounds, display);
  } catch (error) {
    console.error(`[tray] Viditelnost ikony se nepodařilo ověřit: ${error.message}`);
    return;
  }
  if (!probablyOutsideStatusArea) return;

  // Nastavujeme před vytvořením okna: ani selhání vykreslení nesmí uživatele zasypat
  // opakovanými pokusy během jediného spuštění.
  traySpaceWarningShown = true;
  try {
    createTraySpaceWarningWindow();
  } catch (error) {
    console.error(`[tray] Vysvětlující okno se nepodařilo vytvořit: ${error.message}`);
  }
}

function scheduleTrayVisibilityCheck() {
  trayVisibilityTimer = setTimeout(checkTrayVisibilityAfterStartup, TRAY_SETTLE_DELAY_MS);
  trayVisibilityTimer.unref?.();
}

// Renderer sem hlásí FAKTA, která zná jen on: dnes přihlášení, připravenost panelových
// akcí a časovač, a trvale také výpadek systémového zvuku, protože zachytávaný stream
// žije v rendereru. Stav z nich odvozuje hlavní proces, takže se sem nikdy nesmí dostat
// jméno ikony. To je celý rozdíl proti smazanému `tray:set-state`: ten posílal ROZHODNUTÍ.
//
// Až přistane B5 (časovač do hlavního procesu) a B8 (skutečné přihlášení), první dvě fakta
// přejdou přímo do hlavního procesu. Úzký boolean o zvuku v kanálu zůstane.
// 🔴 Přijímá PRÁVĚ čtyři klíče a PRÁVĚ boolean. Volnější kontrola by z tohohle kanálu udělala
// `tray:set-state` pod novým jménem: `{ tracking: "tracking" }` protlačí doslovné jméno ikony
// a `{}` tiše přepíše přihlášení na false. Neplatný obsah proto NIC nemění — fail-closed,
// protože zapomenout fakt je horší než ho neaktualizovat.
const REPORTED_FACT_KEYS = ["panelActionsAvailable", "signedIn", "tracking", "systemAudioLost"];

function applyReportedFacts(ownerId, facts) {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) return false;
  const klice = Object.keys(facts);
  if (klice.length !== REPORTED_FACT_KEYS.length) return false;
  if (!REPORTED_FACT_KEYS.every((klic) => typeof facts[klic] === "boolean")) return false;

  // Po odhlášení může starý panel ještě jednou nahlásit stav, který si drží
  // v Reactu. Hlavní proces takový report nepřijme, dokud sám nedokončí nové
  // přihlášení; bezpečnostní akci proto renderer nemůže tiše vrátit zpět.
  if (!facts.signedIn || appState.acceptRendererSignIn !== false) {
    appState.signedIn = facts.signedIn;
  }
  const panelActionOwners = appState.panelActionOwners
    ?? (appState.panelActionOwners = new Set());
  if (
    facts.panelActionsAvailable
    && facts.signedIn
    && appState.acceptRendererSignIn !== false
    && authSessionTransitionPromise === null
  ) {
    panelActionOwners.add(ownerId);
  } else {
    panelActionOwners.delete(ownerId);
  }
  const trackingStartedAtByOwner = appState.trackingStartedAtByOwner
    ?? (appState.trackingStartedAtByOwner = new Map());
  if (facts.tracking) {
    if (!appState.trackingOwners.has(ownerId)) {
      trackingStartedAtByOwner.set(ownerId, Date.now());
    }
    appState.trackingOwners.add(ownerId);
  } else {
    appState.trackingOwners.delete(ownerId);
    trackingStartedAtByOwner.delete(ownerId);
  }
  if (facts.systemAudioLost) {
    appState.systemAudioLostOwners.add(ownerId);
  } else {
    appState.systemAudioLostOwners.delete(ownerId);
  }
  refreshTray();
  return true;
}

function panelPlacement() {
  if (!tray) return null;
  const trayBounds = tray.getBounds();
  const display = screen.getDisplayMatching(trayBounds);
  const workArea = display.workArea;
  const proposedX = Math.round(trayBounds.x + trayBounds.width / 2 - panelWidth / 2);
  const x = Math.max(
    workArea.x + PANEL_SCREEN_MARGIN,
    Math.min(
      proposedX,
      workArea.x + workArea.width - panelWidth - PANEL_SCREEN_MARGIN,
    ),
  );
  const y = Math.max(
    workArea.y + PANEL_SCREEN_MARGIN,
    trayBounds.y + trayBounds.height + PANEL_SCREEN_MARGIN,
  );
  const maximumHeight = Math.max(
    1,
    Math.floor(
      workArea.y + workArea.height - PANEL_SCREEN_MARGIN - y,
    ),
  );
  return { maximumHeight, x, y };
}

function constrainedPanelHeight(reportedHeight, maximumHeight) {
  // Na běžném monitoru platí minimum 180 bodů. Kdyby pracovní plocha byla
  // výjimečně menší, má přednost tvrdý bezpečnostní strop obrazovky.
  const minimumHeight = Math.min(PANEL_MIN_HEIGHT, maximumHeight);
  return Math.min(
    Math.max(Math.ceil(reportedHeight), minimumHeight),
    maximumHeight,
  );
}

function panelMaximumHeight(placement) {
  return Math.min(placement.maximumHeight, PANEL_MAX_HEIGHT);
}

function positionPanel() {
  if (!panelWindow) return;
  const placement = panelPlacement();
  if (!placement) return;
  const nextHeight = constrainedPanelHeight(panelContentHeight, panelMaximumHeight(placement));
  const [, currentHeight] = panelWindow.getSize();
  if (currentHeight !== nextHeight || panelWindow.getSize()[0] !== panelWidth) {
    panelWindow.setSize(panelWidth, nextHeight, false);
  }
  panelWindow.setPosition(placement.x, placement.y, false);
}

function setPanelContentHeight(reportedHeight) {
  if (typeof reportedHeight !== "number" || !Number.isFinite(reportedHeight)) {
    throw new TypeError("Výška obsahu panelu musí být konečné číslo");
  }
  if (!panelWindow || panelWindow.isDestroyed()) {
    throw new Error("Výšku nelze změnit bez živého panelu");
  }
  const placement = panelPlacement();
  if (!placement) throw new Error("Výšku nelze změnit bez ikony v liště");

  // Přirozenou výšku uchováváme i po clampu. Při přesunu ikony na jiný monitor
  // ji positionPanel znovu omezí podle nové pracovní plochy, případně obnoví.
  panelContentHeight = reportedHeight;
  const nextHeight = constrainedPanelHeight(reportedHeight, panelMaximumHeight(placement));
  const [, currentHeight] = panelWindow.getSize();
  if (currentHeight === nextHeight) return nextHeight;

  panelWindow.setSize(panelWidth, nextHeight, false);
  // Změna rozměru nesmí spoléhat na původní souřadnice. Tímto znovu používáme
  // jedinou autoritu pro přilepení panelu pod ikonu v liště.
  positionPanel();
  return nextHeight;
}

function waitForPanelPromise(window, webContents, promise, {
  failureReason,
  timeoutMs,
  timeoutReason,
}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeListener("closed", onClosed);
      webContents.removeListener("destroyed", onDestroyed);
      resolve(result);
    };
    const onClosed = () => finish({ succeeded: false, reason: "okno bylo zavřeno" });
    const onDestroyed = () => finish({ succeeded: false, reason: "renderer byl zničen" });

    window.once("closed", onClosed);
    webContents.once("destroyed", onDestroyed);
    timer = setTimeout(() => {
      finish({ succeeded: false, reason: timeoutReason });
    }, timeoutMs);
    timer.unref?.();

    Promise.resolve(promise).then(
      (value) => finish({ succeeded: true, value }),
      (error) => finish({ succeeded: false, error, reason: failureReason }),
    );
    if (window.isDestroyed() || webContents.isDestroyed()) {
      finish({ succeeded: false, reason: "okno nebo renderer už neexistuje" });
    }
  });
}

function createPanelWindow() {
  const createdPanelWindow = new BrowserWindow({
    width: PANEL_WIDTH,
    height: PANEL_MIN_HEIGHT,
    minWidth: 1,
    maxWidth: 460,
    show: false,
    frame: false,
    transparent: false,
    backgroundColor: "#282828",
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    roundedCorners: true,
    hasShadow: true,
    title: "LuDone Desktop",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  panelWindow = createdPanelWindow;

  const panelContents = createdPanelWindow.webContents;
  let loadPromise;
  try {
    loadPromise = createdPanelWindow.loadFile(path.join(DIST_ROOT, "index.html"));
  } catch (error) {
    loadPromise = Promise.reject(error);
  }
  const readyForRetention = waitForPanelPromise(createdPanelWindow, panelContents, loadPromise, {
    failureReason: "načtení selhalo",
    timeoutMs: PANEL_LOAD_TIMEOUT_MS,
    timeoutReason: `načtení překročilo ${PANEL_LOAD_TIMEOUT_MS} ms`,
  });
  panelContents.on("render-process-gone", (_event, details) => {
    console.error(`[recording] Renderer skončil: ${JSON.stringify(details)}`);
    pendingTrayCommands.length = 0;
    cancelRecordingCopyOperations("renderer-destroyed", { ownerId: panelContents.id });
    forgetOwnerActivity(panelContents.id, "pád rendereru");
  });
  panelContents.on("render-process-gone", () => {
    if (trackingStore) handleRendererGone(trackingStore, {});
  });
  let recoveryAttempts = [];
  panelContents.on("render-process-gone", () => {
    recoveryAttempts = recoveryAttempts.filter((time) => Date.now() - time < 60_000);
    if (isQuitting || recoveryAttempts.length >= 3) return;
    recoveryAttempts.push(Date.now());
    // Původní session už main finalizuje; nový dokument otevře obnovitelnou historii.
    void createdPanelWindow.loadFile(path.join(DIST_ROOT, "index.html")).then(() => {
      panelContents.send("settings:select-tab", "day");
    }).catch((error) => console.error(`[panel] Obnova rendereru selhala: ${error.message}`));
  });
  panelContents.once("destroyed", () => {
    pendingTrayCommands.length = 0;
    cancelRecordingCopyOperations("renderer-destroyed", { ownerId: panelContents.id });
    forgetOwnerActivity(panelContents.id, "zničení okna");
  });
  panelContents.on("did-start-navigation", (_event, _url, _isInPlace, isMainFrame) => {
    if (isMainFrame) {
      // Rychlá akce patří dokumentu, který byl aktivní při kliknutí. Zejména
      // staré „Ukončit nahrávání“ se nesmí po reloadu aplikovat na novou session.
      pendingTrayCommands.length = 0;
      cancelRecordingCopyOperations("renderer-destroyed", { ownerId: panelContents.id });
      forgetOwnerActivity(panelContents.id, "navigace nebo reload");
    }
  });
  panelWindow.once("ready-to-show", () => {
    positionPanel();
    panelWindow.show();
  });
  panelWindow.on("blur", () => {
    if (
      shouldHidePanelOnBlur({
        authAttemptsInFlight,
        isTestRun: IS_TEST_RUN,
        permissionPromptsInFlight,
        settingsVisible: Boolean(settingsWindow?.isVisible()),
      })
    ) {
      panelWindow.hide();
    }
  });
  panelWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      panelWindow.hide();
    }
  });
  return { readyForRetention, webContents: panelContents, window: createdPanelWindow };
}

function createSettingsWindow(initialTab = "account") {
  showPanel();
  panelWindow?.webContents.send("settings:select-tab", initialTab);
}

let detailCloseGuard;

function createRecordingDetailWindow(recordingId) {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    const currentWindow = settingsWindow;
    void detailCloseGuard.request(() => {
      if (currentWindow.isDestroyed() || currentWindow !== settingsWindow) return;
      currentWindow.loadFile(path.join(DIST_ROOT, "index.html"), { hash: "settings", query: { recordingId } });
      currentWindow.show();
      currentWindow.focus();
    });
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 860,
    height: 580,
    minWidth: 640,
    minHeight: 400,
    show: false,
    frame: false,
    transparent: false,
    backgroundColor: "#282828",
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    roundedCorners: true,
    hasShadow: true,
    title: "LuDone Desktop",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const detailWindow = settingsWindow;
  detailCloseGuard = createDetailCloseGuard({
    choose: async () => {
      const answer = await dialog.showMessageBox(detailWindow, {
        type: "question", title: "Neuložené volby nahrávky",
        message: "Uložit změnu firmy a přístupu před zavřením?",
        detail: "Uložení voleb samo nic neodešle.",
        buttons: ["Uložit", "Zahodit změny", "Zůstat"], defaultId: 2, cancelId: 2,
      });
      return ["save", "discard", "stay"][answer.response] ?? "stay";
    },
    requestSave: (id) => detailWindow.webContents.send("detail:save-before-close", id),
  });
  const guard = detailCloseGuard;
  detailWindow.webContents.on("render-process-gone", () => guard.cancel());
  detailWindow.on("close", (event) => {
    if (!guard.dirty) return;
    event.preventDefault();
    void guard.request(() => { if (!detailWindow.isDestroyed()) detailWindow.close(); });
  });
  settingsWindow.loadFile(path.join(DIST_ROOT, "index.html"), {
    hash: "settings",
    query: { recordingId },
  });
  settingsWindow.webContents.on("did-start-navigation", (_event, _url, _isInPlace, isMainFrame) => {
    if (isMainFrame) invalidateUploadCompanySelection();
  });
  settingsWindow.once("ready-to-show", () => settingsWindow.show());
  settingsWindow.on("closed", () => {
    invalidateUploadCompanySelection();
    settingsWindow = undefined;
    detailCloseGuard = undefined;
  });
}

function showPanel() {
  if (!panelWindow || panelWindow.isDestroyed()) return;
  positionPanel();
  panelWindow.show();
  panelWindow.focus();
}

function togglePanel() {
  if (!panelWindow) return;
  if (panelWindow.isVisible()) {
    panelWindow.hide();
  } else {
    showPanel();
  }
}

function queueTrayCommand(command) {
  if (!panelWindow || panelWindow.isDestroyed() || panelWindow.webContents.isDestroyed()) {
    return false;
  }
  pendingTrayCommands.push(command);
  try {
    // Událost pouze probudí preload. Samotný příkaz si renderer vyzvedne přes
    // validovaný handle níž, takže ho nemůže podvrhnout jiné okno.
    panelWindow.webContents.send(TRAY_COMMAND_CHANNEL);
    return true;
  } catch (error) {
    pendingTrayCommands.pop();
    console.error(`[tray] Rychlou akci se nepodařilo předat panelu: ${error.message}`);
    return false;
  }
}

function notifyPanelAuthSessionChanged() {
  const panelContents = panelWindow?.webContents;
  if (!panelContents || panelContents.isDestroyed()) return;
  try {
    // Událost nenese stav ani identitu. Jen probudí panel, který si pravdu znovu
    // vyžádá přes tentýž validovaný kanál.
    panelContents.send(AUTH_SESSION_STATUS_CHANNEL);
  } catch (error) {
    console.error(`[auth] Změnu přihlášení se nepodařilo předat panelu: ${error.message}`);
  }
}

async function runAuthSessionTransition(operation) {
  if (authSessionTransitionPromise !== null) {
    throw new Error("Jiná změna přihlášení už probíhá");
  }
  let finishTransition;
  const transition = new Promise((resolve) => {
    finishTransition = resolve;
  });
  authSessionTransitionPromise = transition;
  // Renderer teprve znovu ověří session. Do té doby rychlá akce nesmí pracovat
  // se starou připraveností panelu z doby před změnou přihlášení.
  appState.panelActionOwners.clear();
  notifyPanelAuthSessionChanged();
  try {
    return await operation();
  } finally {
    if (authSessionTransitionPromise === transition) authSessionTransitionPromise = null;
    finishTransition();
    notifyPanelAuthSessionChanged();
  }
}

async function openLuDoneInBrowser() {
  let origin;
  try {
    origin = resolveCurrentAuthIssuer();
    await shell.openExternal(origin);
  } catch (error) {
    console.error(`[tray] LuDone nelze otevřít: ${error?.message || "neznámá chyba"}`);
    // Menu už je zavřené a panel nemusí být otevřený. Samostatný nativní dialog
    // doručí chybu i tehdy; asynchronní varianta neblokuje zápis nahrávky v mainu.
    try {
      await dialog.showMessageBox({
        type: "error",
        title: "LuDone Desktop",
        message: "LuDone se nepodařilo otevřít",
        detail: origin
          ? `Otevřete ${origin} ručně ve svém prohlížeči.`
          : "Zkontrolujte prostředí v Nastavení → Účet a zkuste otevření v prohlížeči znovu.",
        buttons: ["Zavřít"],
      });
    } catch (dialogError) {
      console.error(`[tray] Chybový dialog nelze zobrazit: ${dialogError?.message || "neznámá chyba"}`);
    }
  }
}

// 🔴 Popisek zkratky, který nic nespustí, je slib bez krytí — a přesně to menu do
// 10. 9. 2026 dělalo: nabízelo pět zkratek a `globalShortcut` se v celém repu nevolal
// ani jednou. Aplikace navíc běží jako accessory (`LSUIElement`), takže nekreslí lištu
// menu a lokální akcelerátory nemají kde vzniknout.
//
// Řešení je proto stavěné tak, aby se popisek NEMOHL rozejít se skutečností: do menu se
// dostane jedině zkratka, kterou systém opravdu přijal. Když ji zabere jiná aplikace,
// položka zůstane, jen bez popisku — funkční menu je důležitější než hezký popisek.
//
// ⚠️ Registrují se jen zkratky s modifikátory Control+Option, tedy takové, které si
// aplikace smí vzít globálně. `Cmd+,` a `Cmd+Q` se ZÁMĚRNĚ neregistrují: globálně by je
// LuDone ukradl všem ostatním aplikacím, takže by oprava jedné lži vyrobila horší vadu.
const GLOBALNI_ZKRATKY = Object.freeze([
  { akce: "stop-recording", zkratka: "Control+Option+R" },
  { akce: "otevrit-panel", zkratka: "Control+Option+L" },
]);

/** Zkratky, které systém skutečně přijal. Prázdné, dokud se neregistrovalo. */
const prijateZkratky = new Map();

function zkratkaProAkci(akce) {
  return prijateZkratky.get(akce);
}

function spustAkciZkratky(akce) {
  if (akce === "stop-recording") {
    // Zkratka nesmí „ukončit" nahrávání, které neběží — z lišty to hlídá `enabled`,
    // globální zkratka žádné `enabled` nemá.
    if (hasLiveRecording()) queueTrayCommand("stop-recording");
    return;
  }
  if (akce === "otevrit-panel") showPanel();
}

function registerGlobalShortcuts(shortcuts = globalShortcut) {
  prijateZkratky.clear();
  for (const { akce, zkratka } of GLOBALNI_ZKRATKY) {
    try {
      // `register` vrací false, když zkratku drží někdo jiný — a to není chyba aplikace,
      // je to normální stav sdíleného systému. Proto se jen neukáže popisek.
      if (shortcuts.register(zkratka, () => spustAkciZkratky(akce))) {
        prijateZkratky.set(akce, zkratka);
      } else {
        console.log(`[tray] Zkratku ${zkratka} drží jiná aplikace; položka zůstane bez popisku.`);
      }
    } catch (error) {
      console.error(`[tray] Zkratku ${zkratka} nelze registrovat: ${error.message}`);
    }
  }
  return prijateZkratky.size;
}

function trayContextMenuTemplate() {
  return [
    {
      label: "Ukončit nahrávání",
      accelerator: zkratkaProAkci("stop-recording"),
      enabled: hasLiveRecording(),
      click: () => queueTrayCommand("stop-recording"),
    },
    { type: "separator" },
    {
      label: "Otevřít panel",
      accelerator: zkratkaProAkci("otevrit-panel"),
      click: showPanel,
    },
    {
      label: "Otevřít LuDone v prohlížeči",
      click: openLuDoneInBrowser,
    },
    { type: "separator" },
    {
      label: "Nastavení…",
      click: createSettingsWindow,
    },
    {
      label: "O aplikaci",
      click: () => app.showAboutPanel(),
    },
    { type: "separator" },
    {
      label: "Ukončit LuDone",
      click: () => app.quit(),
    },
  ];
}

function showTrayContextMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate(trayContextMenuTemplate());
  tray.popUpContextMenu(menu);
}

function installMediaHandlers() {
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) => (
    isAllowedMediaPermission(webContents, permission, details)
  ));
  defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(isAllowedMediaPermission(webContents, permission, details));
  });
  defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    if (
      (!isTrustedPanelFrame(request.frame) && !isTrustedSettingsAudioFrame(request.frame))
      || request.audioRequested !== true
      || request.videoRequested !== true
    ) {
      callback({});
      return;
    }

    try {
      const sources = await desktopCapturer.getSources({ types: ["screen"] });
      if (sources.length === 0) throw new Error("Nebyla nalezena žádná obrazovka");
      console.log(`[recording] Systémový zvuk povolen přes obrazovku ${JSON.stringify(sources[0].name)}.`);
      callback({ video: sources[0], audio: "loopback" });
    } catch (error) {
      console.error(`[recording] Získání systémového zvuku selhalo: ${error.stack || error.message}`);
      try {
        callback({});
      } catch (callbackError) {
        console.error(`[recording] Odmítnutí display capture selhalo: ${callbackError.message}`);
      }
    }
  }, { useSystemPicker: false });
}

async function openRecordingTrack(recordingsDirectory, prefix, source) {
  const suffix = RECORDING_TRACKS.get(source);
  const filePath = path.join(recordingsDirectory, `${prefix}-${suffix}.webm`);
  const handle = await fs.promises.open(filePath, "wx", 0o600);
  return {
    source,
    filePath,
    handle,
    nextSequence: 0,
    queue: Promise.resolve(),
    writeError: null,
  };
}

async function openRecordingExportStage(recordingsDirectory, prefix) {
  const filePath = path.join(recordingsDirectory, `${prefix}-stereo-master.webm`);
  const handle = await fs.promises.open(filePath, "wx", 0o600);
  return {
    source: "stereo",
    filePath,
    handle,
    nextSequence: 0,
    queue: Promise.resolve(),
    writeError: null,
  };
}

async function recordingFileSha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function validRecordingTimestamp(value, field) {
  const timestamp = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new TypeError(`${field} musí být platná ISO časová značka`);
  }
  return value;
}

function recordingTrackTiming(trackTimings, source, fallbackStartedAt, fallbackEndedAt) {
  if (trackTimings === undefined || trackTimings === null) {
    return { startedAt: fallbackStartedAt, endedAt: fallbackEndedAt };
  }
  if (!trackTimings || typeof trackTimings !== "object" || Array.isArray(trackTimings)) {
    throw new TypeError("Časy nahrávacích stop musí být objekt");
  }
  const timing = trackTimings[source];
  if (!timing || typeof timing !== "object" || Array.isArray(timing)) {
    throw new TypeError(`Chybí časování stopy ${source}`);
  }
  const startedAt = validRecordingTimestamp(timing.startedAt, `${source}.startedAt`);
  const endedAt = validRecordingTimestamp(timing.endedAt, `${source}.endedAt`);
  if (Date.parse(endedAt) < Date.parse(startedAt)) {
    throw new TypeError(`Stopa ${source} končí před svým začátkem`);
  }
  return { startedAt, endedAt };
}

function recordingManifestTracks(
  tracks,
  trackTimings,
  fallbackStartedAt,
  fallbackEndedAt = null,
  files = null,
) {
  return Object.fromEntries([...tracks].map(([source, track]) => [source, {
    fileName: path.basename(track.filePath),
    ...recordingTrackTiming(trackTimings, source, fallbackStartedAt, fallbackEndedAt),
    sizeBytes: files?.[source]?.size ?? 0,
    sha256: files?.[source]?.sha256 ?? null,
  }]));
}

function normalizeRecordingSources(value) {
  if (value === undefined) return [...RECORDING_TRACKS.keys()];
  if (!Array.isArray(value)) throw new TypeError("Seznam zdrojů nahrávání musí být pole");
  const requested = new Set();
  for (const source of value) {
    if (!RECORDING_TRACKS.has(source)) {
      throw new TypeError(`Neznámý zdroj nahrávání: ${String(source)}`);
    }
    if (requested.has(source)) {
      throw new TypeError(`Zdroj nahrávání ${source} je uveden dvakrát`);
    }
    requested.add(source);
  }
  if (!requested.has("microphone")) {
    throw new TypeError("Bez mikrofonu nelze nahrávání spustit");
  }
  return [...RECORDING_TRACKS.keys()].filter((source) => requested.has(source));
}

function createMicrophoneOnlyManifest(metadata, state) {
  return {
    schemaVersion: 1,
    clientRecordingId: metadata.clientRecordingId,
    createdAt: metadata.createdAt,
    closedAt: metadata.closedAt,
    state,
    tracks: { microphone: metadata.tracks.microphone },
  };
}

function recordingTracksPreservedMessage(recording) {
  return recording?.tracks?.size === 1
    ? RECORDING_EXPORT_MICROPHONE_PRESERVED
    : RECORDING_EXPORT_TRACKS_PRESERVED;
}

function completedRecordingTimeline(tracks) {
  const timings = tracks instanceof Map ? [...tracks.values()] : Object.values(tracks);
  const starts = timings.map(({ startedAt }) => Date.parse(startedAt));
  const ends = timings.map(({ endedAt }) => Date.parse(endedAt));
  return {
    startedAt: new Date(Math.min(...starts)).toISOString(),
    endedAt: new Date(Math.max(...ends)).toISOString(),
    trackStartDeltaMs: starts.length === 2 ? Math.abs(starts[0] - starts[1]) : null,
  };
}

async function createRecordingSession(event, sources) {
  requireTrustedRecordingSender(event);
  const ownerId = event.sender.id;
  if (recordingOwnersPreparing.has(ownerId) || [...recordingSessions.values()].some((activeSession) => (
    activeSession.ownerId === ownerId
  ))) {
    throw new Error("V tomto okně už jedna nahrávací session běží");
  }
  // Nová session začíná se zdravou cestou; případný fakt z předchozí generace
  // rendereru nesmí nové nahrávání označit jako porouchané před prvním reportem.
  appState.systemAudioLostOwners.delete(ownerId);
  const startedAt = new Date();
  const preparation = {
    cancelled: false,
    sources: [...sources],
    startedAt: startedAt.toISOString(),
  };
  recordingOwnersPreparing.set(ownerId, preparation);
  refreshTray();
  const tracks = new Map();
  let exportTrack;
  let manifestWasWritten = false;
  try {
    // Vlastník je snapshot ze začátku nahrávání. Pozdější přihlášení nesmí
    // anonymně pořízenou nahrávku automaticky přivlastnit prvnímu účtu.
    const automaticUpload = applicationSettingsStore.get("uploadEnabled");
    const ownerOrigin = resolveCurrentAuthIssuer();
    const ownerGeneration = authSessionGeneration;
    const identitySnapshot = await readRecordingExportIdentitySnapshot();
    const ownerFingerprint = identitySnapshot === null
      ? await readCurrentQueueOwnerFingerprint()
      : identitySnapshot.queueOwnerFingerprint;
    if (ownerGeneration !== authSessionGeneration || ownerOrigin !== resolveCurrentAuthIssuer()) {
      throw new Error("Při zahájení nahrávání se změnila identita nebo prostředí");
    }
    const timestamp = startedAt.toISOString().replace(/[:.]/g, "-");
    const sessionId = randomUUID();
    const prefix = `${timestamp}-${sessionId.slice(0, 8)}`;
    const recordingsDirectory = path.join(app.getPath("userData"), "nahravky");
    await fs.promises.mkdir(recordingsDirectory, { recursive: true, mode: 0o700 });

    for (const source of sources) {
      tracks.set(source, await openRecordingTrack(recordingsDirectory, prefix, source));
    }
    exportTrack = await openRecordingExportStage(recordingsDirectory, prefix);
    if (preparation.cancelled || event.sender.isDestroyed()) {
      throw new Error("Příprava nahrávání byla zrušena při navigaci nebo pádu rendereru");
    }

    const manifestPath = path.join(recordingsDirectory, `${prefix}.manifest.json`);
    const { createManifest, transitionManifest, writeManifestAtomically } = await manifestModulePromise;
    const manifestMetadata = {
      clientRecordingId: sessionId,
      createdAt: startedAt.toISOString(),
      closedAt: null,
      tracks: recordingManifestTracks(tracks, null, startedAt.toISOString()),
    };
    const manifest = sources.length === 1
      ? createMicrophoneOnlyManifest(manifestMetadata, "recording")
      : createManifest(manifestMetadata, "recording");
    // Recovery kopie musí existovat dřív, než session ID dostane renderer a může poslat první chunk.
    const recoveryManifest = sources.length === 1
      ? createMicrophoneOnlyManifest(manifestMetadata, "incomplete")
      : transitionManifest(manifest, "incomplete");
    await writeManifestAtomically(manifestPath, recoveryManifest);
    manifestWasWritten = true;
    if (preparation.cancelled || event.sender.isDestroyed()) {
      throw new Error("Příprava nahrávání byla zrušena po zápisu obnovovacího manifestu");
    }

    const recordingSession = {
      sessionId,
      ownerId,
      owner: event.sender,
      ownerFingerprint,
      automaticUpload,
      startedAt: startedAt.toISOString(),
      tracks,
      manifest,
      manifestPath,
      finalizePromise: null,
      destroyedListener: null,
    };
    let resolveExportReady;
    const exportReady = new Promise((resolve) => {
      resolveExportReady = resolve;
    });
    const exportStage = {
      sessionId,
      ownerId,
      owner: event.sender,
      ownerFingerprint,
      ownerOrigin,
      ownerIdentityFingerprint: identitySnapshot?.identityFingerprint ?? null,
      ownerIdentityKnown: identitySnapshot !== null,
      automaticUpload,
      track: exportTrack,
      manifestPath,
      exportInFlight: false,
      finalizePromise: null,
      finalizationSettled: false,
      destroyedListener: null,
      ownerGone: false,
      preserveFileRequested: false,
      quitFailureConfirmationRequired: false,
      quitFailureConfirmed: false,
      ready: exportReady,
      recordingFinishSucceeded: false,
      releaseRequested: false,
      resolveReady: resolveExportReady,
      result: null,
      timing: null,
      delivery: null,
      deliveryPromise: null,
      tracks,
    };
    recordingSession.destroyedListener = () => {
      void finalizeRecordingSession(sessionId, "incomplete").catch((error) => {
        console.error(`[recording] Finalizace po pádu rendereru selhala: ${error.stack || error.message}`);
      });
    };
    event.sender.once("destroyed", recordingSession.destroyedListener);
    exportStage.destroyedListener = () => {
      exportStage.ownerGone = true;
      requestRecordingExportStageRelease(exportStage, { preserveFile: true });
    };
    event.sender.once("destroyed", exportStage.destroyedListener);
    recordingSessions.set(sessionId, recordingSession);
    recordingExportStages.set(sessionId, exportStage);
    refreshTray();
    const preparationMessage = sources.length === 1
      ? "Připraven mikrofonní soubor"
      : "Připraveny oddělené soubory";
    console.log(`[recording] ${preparationMessage} s prefixem ${prefix}.`);
    return { sessionId, startedAt: recordingSession.startedAt, automaticUpload };
  } catch (error) {
    await Promise.allSettled([...tracks.values()].map(async (track) => {
      await track.handle.close();
      if (!manifestWasWritten) await fs.promises.unlink(track.filePath).catch(() => {});
    }));
    if (exportTrack) {
      await exportTrack.handle.close().catch(() => {});
      await fs.promises.unlink(exportTrack.filePath).catch(() => {});
    }
    throw error;
  } finally {
    if (recordingOwnersPreparing.get(ownerId) === preparation) {
      recordingOwnersPreparing.delete(ownerId);
      refreshTray();
    }
  }
}

function ownedRecordingSession(event, sessionId) {
  requireTrustedRecordingSender(event);
  const recordingSession = recordingSessions.get(sessionId);
  if (!recordingSession || recordingSession.ownerId !== event.sender.id) {
    throw new Error("Neznámá nebo cizí nahrávací session");
  }
  if (recordingSession.finalizePromise) throw new Error("Nahrávací session se už uzavírá");
  return recordingSession;
}

function ownedRecordingExportStage(event, sessionId) {
  requireTrustedRecordingSender(event);
  const exportStage = recordingExportStages.get(sessionId);
  if (!exportStage || exportStage.ownerId !== event.sender.id) {
    throw new Error("Neznámý nebo cizí stereo export");
  }
  return exportStage;
}

async function appendRecordingChunk(event, sessionId, source, sequence, arrayBuffer) {
  const track = source === "stereo"
    ? ownedRecordingExportStage(event, sessionId).track
    : ownedRecordingSession(event, sessionId).tracks.get(source);
  if (!track) throw new Error("Neplatný zdroj nahrávacího chunku");
  if (source === "stereo" && recordingExportStages.get(sessionId)?.finalizePromise) {
    throw new Error("Stereo export se už uzavírá");
  }
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error("Neplatné pořadí nahrávacího chunku");
  }
  if (!(arrayBuffer instanceof ArrayBuffer)) throw new Error("Nahrávací chunk není ArrayBuffer");
  const bytes = Buffer.from(arrayBuffer);
  if (bytes.length === 0 || bytes.length > MAX_RECORDING_CHUNK_BYTES) {
    throw new Error(`Neplatná velikost nahrávacího chunku: ${bytes.length} B`);
  }

  const operation = track.queue.then(async () => {
    if (track.writeError) throw track.writeError;
    if (sequence !== track.nextSequence) {
      throw new Error(`Chybné pořadí chunku ${source}: čekám ${track.nextSequence}, přišlo ${sequence}`);
    }
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await track.handle.write(bytes, offset, bytes.length - offset, null);
      if (bytesWritten === 0) throw new Error(`Zápis chunku ${source} se zastavil`);
      offset += bytesWritten;
    }
    await track.handle.sync();
    track.nextSequence += 1;
    return { sequence, bytes: bytes.length };
  });
  track.queue = operation.catch((error) => {
    track.writeError = error;
  });
  return operation;
}

async function recordingFileHeader(filePath) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function completeRecordingExportStageRelease(exportStage) {
  if (
    !exportStage.releaseRequested
    || !exportStage.finalizationSettled
    || exportStage.exportInFlight
    || recordingExportStages.get(exportStage.sessionId) !== exportStage
  ) return;
  recordingExportStages.delete(exportStage.sessionId);
  armDeferredQuitTimeout(deferredQuitRequest);
  refreshTray();
  void maybeCompleteDeferredQuit();
  void tryInstallDownloadedUpdate();
}

function requestRecordingExportStageRelease(exportStage, { preserveFile = false } = {}) {
  if (recordingExportStages.get(exportStage.sessionId) !== exportStage) return;
  clearRecordingExportQuitConfirmation(exportStage);
  exportStage.releaseRequested = true;
  if (preserveFile) exportStage.preserveFileRequested = true;
  const settlement = exportStage.finalizePromise ?? finalizeRecordingExportStage(
    exportStage.sessionId,
    { succeeded: false, reason: "Vlastník stereo exportu už není dostupný" },
    { preserveFile },
  );
  void Promise.resolve(settlement).then(
    () => completeRecordingExportStageRelease(exportStage),
    () => {
      console.error("[recording-export] Uzavření opuštěného exportu selhalo; soubor zůstává zachovaný.");
    },
  );
  completeRecordingExportStageRelease(exportStage);
}

async function finalizeRecordingExportStage(sessionId, outcome, { preserveFile = false } = {}) {
  const exportStage = recordingExportStages.get(sessionId);
  if (!exportStage) return { ok: false, message: "Stereo export už není dostupný" };
  if (exportStage.finalizePromise) return exportStage.finalizePromise;

  exportStage.finalizePromise = (async () => {
    let firstError = null;
    try {
      await exportStage.track.queue;
      if (exportStage.track.writeError) throw exportStage.track.writeError;
      await exportStage.track.handle.sync();
    } catch (error) {
      firstError = error;
    } finally {
      try {
        await exportStage.track.handle.close();
      } catch (error) {
        firstError ??= error;
      }
    }

    let format;
    let timing;
    if (outcome?.succeeded === true && !firstError) {
      try {
        timing = {
          startedAt: validRecordingTimestamp(outcome.timing?.startedAt, "stereo.startedAt"),
          endedAt: validRecordingTimestamp(outcome.timing?.endedAt, "stereo.endedAt"),
        };
        if (Date.parse(timing.endedAt) <= Date.parse(timing.startedAt)) {
          throw new Error("Stereo export nemá kladnou délku");
        }
        format = inspectOpusWebm(await recordingFileHeader(exportStage.track.filePath));
      } catch (error) {
        firstError = error;
      }
    } else if (!firstError) {
      firstError = new Error("Příprava dvoukanálového souboru selhala");
    }

    if (firstError) {
      if (!preserveFile && !exportStage.preserveFileRequested) {
        await fs.promises.unlink(exportStage.track.filePath).catch(() => {});
      }
      exportStage.result = {
        ok: false,
        message: `Dvoukanálový export se nepodařilo připravit. ${recordingTracksPreservedMessage(exportStage)}`,
      };
    } else {
      exportStage.timing = timing;
      exportStage.result = { ok: true, format };
    }
    if (!exportStage.owner.isDestroyed()) {
      exportStage.owner.removeListener("destroyed", exportStage.destroyedListener);
    }
    exportStage.resolveReady(exportStage.result);
    if (exportStage.result.ok && exportStage.recordingFinishSucceeded) {
      await persistLiveMeetingDelivery(exportStage).catch((error) => {
        console.error(`[recording] Uložení identity stereo delivery selhalo: ${error.code ?? "IO_ERROR"}`);
      });
    }
    return exportStage.result;
  })().finally(() => {
    exportStage.finalizationSettled = true;
    refreshTray();
    completeRecordingExportStageRelease(exportStage);
  });
  return exportStage.finalizePromise;
}

async function finalizeRecordingSession(sessionId, finalState, trackTimings = null) {
  if (finalState !== "complete" && finalState !== "incomplete") {
    throw new Error("Nahrávací session lze uzavřít jen jako complete nebo incomplete");
  }
  const recordingSession = recordingSessions.get(sessionId);
  if (!recordingSession) throw new Error("Neznámá nahrávací session");
  if (recordingSession.finalizePromise) return recordingSession.finalizePromise;

  // Přiřazení `finalizePromise` je okamžik, kdy session přestává být živé nahrávání.
  // `refreshTray()` musí přijít až ZA ním, jinak by ještě viděl starý stav.
  recordingSession.finalizePromise = (async () => {
    const files = {};
    const closedAt = new Date().toISOString();
    let stateToWrite = finalState;
    let validatedTrackTimings = trackTimings;
    let completionTimingError = null;
    if (finalState === "complete") {
      try {
        for (const source of recordingSession.tracks.keys()) {
          recordingTrackTiming(trackTimings, source, recordingSession.startedAt, closedAt);
        }
      } catch (error) {
        completionTimingError = error;
        stateToWrite = "incomplete";
        validatedTrackTimings = null;
      }
    }
    let firstError = null;
    for (const [source, track] of recordingSession.tracks) {
      try {
        await track.queue;
        if (track.writeError) throw track.writeError;
        await track.handle.sync();
      } catch (error) {
        firstError ??= error;
      } finally {
        try {
          await track.handle.close();
        } catch (error) {
          firstError ??= error;
        }
      }

      try {
        const stats = await fs.promises.stat(track.filePath);
        files[source] = {
          name: path.basename(track.filePath),
          size: stats.size,
          sha256: await recordingFileSha256(track.filePath),
        };
      } catch (error) {
        firstError ??= error;
      }
    }

    let finalManifest;
    if (!firstError) {
      try {
        const { transitionManifest, writeManifestAtomically } = await manifestModulePromise;
        const finalMetadata = {
          clientRecordingId: recordingSession.sessionId,
          createdAt: recordingSession.startedAt,
          closedAt,
          tracks: recordingManifestTracks(
            recordingSession.tracks,
            validatedTrackTimings,
            recordingSession.startedAt,
            closedAt,
            files,
          ),
        };
        finalManifest = recordingSession.tracks.size === 1
          ? createMicrophoneOnlyManifest(finalMetadata, stateToWrite)
          : transitionManifest(recordingSession.manifest, stateToWrite, finalMetadata);
        await writeManifestAtomically(recordingSession.manifestPath, finalManifest);
        recordingSession.manifest = finalManifest;
      } catch (error) {
        firstError ??= error;
      }
    }

    recordingSessions.delete(sessionId);
    notifyRecordingStorageChanged();
    refreshTray();
    if (!recordingSession.owner.isDestroyed()) {
      recordingSession.owner.removeListener("destroyed", recordingSession.destroyedListener);
    }
    if (firstError) throw firstError;
    if (completionTimingError) throw completionTimingError;
    const sizes = recordingSession.tracks.size === 1
      ? `mikrofon ${files.microphone.size} B`
      : `mikrofon ${files.microphone.size} B, systém ${files.system.size} B`;
    console.log(`[recording] Uloženo: ${sizes}.`);
    const timeline = completedRecordingTimeline(finalManifest.tracks);
    return {
      clientRecordingId: recordingSession.sessionId,
      ...timeline,
      files,
    };
  })();
  refreshTray();
  return recordingSession.finalizePromise;
}

function finalizeRecordingSessionsForOwner(ownerId, reason) {
  const preparation = recordingOwnersPreparing.get(ownerId);
  if (preparation) preparation.cancelled = true;
  for (const recordingSession of recordingSessions.values()) {
    if (recordingSession.ownerId !== ownerId) continue;
    void finalizeRecordingSession(recordingSession.sessionId, "incomplete").then((result) => {
      const sizes = result.files.system
        ? `mikrofon ${result.files.microphone.size} B, systém ${result.files.system.size} B`
        : `mikrofon ${result.files.microphone.size} B`;
      console.warn(`[recording] Session uzavřena po události „${reason}“: ${sizes}.`);
    }).catch((error) => {
      console.error(`[recording] Uzavření po události „${reason}“ selhalo: ${error.stack || error.message}`);
    }).finally(() => {
      void maybeCompleteDeferredQuit();
      void tryInstallDownloadedUpdate();
    });
  }
  for (const exportStage of recordingExportStages.values()) {
    if (exportStage.ownerId !== ownerId) continue;
    exportStage.ownerGone = true;
    requestRecordingExportStageRelease(exportStage, { preserveFile: true });
  }
  // Synchronně: přiřazení finalizePromise proběhlo před návratem z volání výš, takže
  // hasLiveRecording() už tady vrací false, aniž bychom čekali na zápis na disk.
  refreshTray();
}

// Okno zmizelo — zapomeň na všechno, co k němu patřilo. `appState.signedIn` se přitom
// NEMĚNÍ: pád okna nikoho neodhlásil, takže cílový stav je `idle`, ne `signed-out`.
//
// ⚠️ Ale bez příkras: hlavní proces se dnes o přihlášení dozvídá JEN z reportu rendereru.
// Když renderer spadne dřív, než první report pošle, zůstane `signedIn` na false a lišta
// ukáže `signed-out`. Skutečné vlastnictví session přijde s B8, který zapojí auth controller;
// do té doby je tohle chování popsané správně jen PO prvním reportu. Nepiš sem, že session
// vlastní main — zatím ji nevlastní.
function forgetOwnerActivity(ownerId, reason) {
  // Smazat před finalizací: ta sama volá refreshTray a nesmí přenést výpadek
  // z padlého rendereru na jinou souběžně živou session.
  appState.systemAudioLostOwners.delete(ownerId);
  appState.panelActionOwners.delete(ownerId);
  finalizeRecordingSessionsForOwner(ownerId, reason);
  appState.trackingOwners.delete(ownerId);
  appState.trackingStartedAtByOwner?.delete(ownerId);
  refreshTray();
}

onValidated("tray:report-facts", ["panel"], (event, facts) => {
  if (!applyReportedFacts(event.sender.id, facts)) {
    console.warn("[tray] Odmítnut neplatný report faktů; předchozí stav zachován.");
    return;
  }
  void maybeCompleteDeferredQuit();
});
handleValidated("recording:get-activity", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("recording:get-activity", extraPayload);
  return { active: hasLiveRecording(), startedAt: oldestLiveRecordingStartedAt(), ...osaExportFacts(), title: currentTrayTitle() };
});
handleValidated("recording:request-stop", ["settings"], (_event, ...extraPayload) => {
  requireNoPayload("recording:request-stop", extraPayload);
  if (!hasLiveRecording()) return false;
  showPanel();
  return queueTrayCommand("stop-recording");
});
handleValidated("tray:get-state", ["panel", "settings"], () => trayState);
handleValidated(TRAY_COMMAND_CHANNEL, ["panel"], (_event, ...extraPayload) => {
  if (extraPayload.length > 0) {
    throw new TypeError("Kanál rychlé akce nepřijímá data z rendereru");
  }
  // Jedna atomická dávka uchová pořadí a umožní nově načtenému preloadu
  // vyzvednout i události, jejichž probouzecí zpráva přišla před registrací listeneru.
  return pendingTrayCommands.splice(0);
});
handleValidated("test:click-tray", ["panel"], () => {
  if (!IS_TEST_RUN || !tray || !panelWindow) return { allowed: false, visible: false };
  tray.emit("click");
  return { allowed: true, visible: panelWindow.isVisible() };
});
onValidated("panel:hide", ["panel"], () => panelWindow?.hide());
onValidated("settings:return-to-panel", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("settings:return-to-panel", extraPayload);
  showPanel();
  settingsWindow?.close();
});
handleValidated("panel:set-content-height", ["panel"], (_event, height, ...extraPayload) => {
  if (extraPayload.length > 0) {
    throw new TypeError("Výškový kanál přijímá právě jednu číselnou výšku");
  }
  return setPanelContentHeight(height);
});
onValidated("settings:open", ["panel"], (_event, initialTab, ...extraPayload) => {
  if (extraPayload.length > 0 || (initialTab !== undefined
    && !["account", "audio", "recordingQueue", "day", "recordings", "diagnostics"].includes(initialTab))) {
    throw new TypeError("Nastavení lze otevřít jen v podporované části");
  }
  createSettingsWindow(initialTab ?? "account");
});
handleValidated("panel:set-page", ["panel"], (_event, page, ...extraPayload) => {
  if (extraPayload.length || !["home", "library", "queue", "settings", "updates", "onboarding"].includes(page)) {
    throw new TypeError("Neplatná stránka panelu");
  }
  const desired = page === "library" ? 460 : page === "onboarding" ? 440 : 420;
  const workArea = screen.getDisplayMatching(tray.getBounds()).workArea;
  panelWidth = Math.max(1, Math.min(desired, workArea.width - 2 * PANEL_SCREEN_MARGIN));
  positionPanel();
  return panelWidth;
});
onValidated("recordings:open-detail", ["panel"], (_event, id, ...extraPayload) => {
  if (extraPayload.length || typeof id !== "string" || !QUEUE_ITEM_ID_PATTERN.test(id)) {
    throw new TypeError("Detail vyžaduje GUID nahrávky");
  }
  createRecordingDetailWindow(id);
});
onValidated("settings:close", ["panel", "settings"], () => settingsWindow?.close());
handleValidated("detail:set-dirty", ["settings"], (_event, value, ...extra) => {
  if (extra.length || typeof value !== "boolean" || !detailCloseGuard) throw new TypeError("Neplatný stav detailu");
  detailCloseGuard.setDirty(value);
});
handleValidated("detail:saved-before-close", ["settings"], (_event, id, success, ...extra) => {
  if (extra.length || typeof id !== "string" || !QUEUE_ITEM_ID_PATTERN.test(id) || typeof success !== "boolean" || !detailCloseGuard) throw new TypeError("Neplatné potvrzení detailu");
  detailCloseGuard.saved(id, success);
});
handleValidated("settings:get-device-name", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("settings:get-device-name", extraPayload);
  if (IS_TEST_RUN && process.env.LUDONE_DESIGN_E2E === "1") return "Testovací Mac";
  try {
    const deviceName = os.hostname().trim();
    return deviceName || "Název zařízení není známý";
  } catch {
    return "Název zařízení není známý";
  }
});
handleValidated("settings:get-dock-visible", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("settings:get-dock-visible", extraPayload);
  // Po selhání návratu nemusí úložiště odpovídat Docku a další zápis může selhat také.
  // Přepínač proto na macOS čte skutečnost; uložená volba slouží pro příští start.
  return process.platform === "darwin" ? app.dock.isVisible() : dockVisibilityStore.get();
});
handleValidated(
  "tray-space-warning:enable-dock",
  ["tray-space-warning"],
  (_event, ...extraPayload) => {
    requireNoPayload("tray-space-warning:enable-dock", extraPayload);
    return queueDockVisibility(true, { persist: true });
  },
);
handleValidated(
  "settings:set-dock-visible",
  ["panel", "settings"],
  (_event, dockVisible, ...extraPayload) => {
    requireBooleanPayload("settings:set-dock-visible", dockVisible, extraPayload);
    return queueDockVisibility(dockVisible, { persist: true });
  },
);
handleValidated("settings:get-open-at-login", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("settings:get-open-at-login", extraPayload);
  return app.getLoginItemSettings().openAtLogin === true;
});
handleValidated(
  "settings:set-open-at-login",
  ["panel", "settings"],
  (_event, openAtLogin, ...extraPayload) => {
    requireBooleanPayload("settings:set-open-at-login", openAtLogin, extraPayload);
    app.setLoginItemSettings({ openAtLogin });
    // Nativní setter vrací void a může selhat bez JS výjimky. Renderer proto dostane
    // skutečný stav po zápisu, nikoli jen zopakovanou žádost.
    return app.getLoginItemSettings().openAtLogin === true;
  },
);
handleValidated("settings:get-upload-enabled", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("settings:get-upload-enabled", extraPayload);
  return applicationSettingsStore.get("uploadEnabled");
});
handleValidated("settings:set-upload-enabled", ["panel", "settings"], (_event, value, ...extraPayload) => {
  requireBooleanPayload("settings:set-upload-enabled", value, extraPayload);
  return setUploadEnabled(value);
});
handleValidated("recording:begin", ["panel"], async (event, sources, ...extraPayload) => {
  if (extraPayload.length > 0) {
    throw new TypeError("Kanál recording:begin přijímá nejvýše jeden seznam zdrojů");
  }
  const normalizedSources = normalizeRecordingSources(sources);
  ensureNewActivityIsAllowed("nahrávání");
  await waitForOutboundQueueRecovery();
  ensureNewActivityIsAllowed("nahrávání");
  return createRecordingSession(event, normalizedSources);
});
handleValidated("recording:append", ["panel"], (event, sessionId, source, sequence, arrayBuffer) => (
  appendRecordingChunk(event, sessionId, source, sequence, arrayBuffer)
));
handleValidated("recording:finish-export", ["panel"], async (event, sessionId, outcome) => {
  const exportStage = ownedRecordingExportStage(event, sessionId);
  try {
    const result = await finalizeRecordingExportStage(sessionId, outcome);
    if (!result?.ok) {
      const quitConfirmationRequired = requireRecordingExportQuitConfirmation(
        exportStage,
        `Příprava stereo exportu selhala: ${result?.message || "neznámý výsledek"}`,
      );
      if (quitConfirmationRequired) {
        return { ...result, quitConfirmationRequired: true };
      }
      requestRecordingExportStageRelease(exportStage);
    }
    return result;
  } finally {
    void maybeCompleteDeferredQuit();
  }
});

let outboundQueueStore;
let outboundQueueSendsInFlight = 0;
let outboundQueueScheduler;
let markOutboundQueueRecoveryReady = () => {};
const outboundQueueRecoveryReady = new Promise((resolve) => {
  markOutboundQueueRecoveryReady = resolve;
});
let markOutboundQueueRetentionReady = () => {};
const outboundQueueRetentionReady = new Promise((resolve) => {
  markOutboundQueueRetentionReady = resolve;
});

const RETENTION_STORAGE_KEY = "ludone.prototype.settings";
const KNOWN_RETENTION_POLICIES = new Set(Object.values(RETENTION_POLICIES));

function outboundQueueFilePath() {
  return path.join(app.getPath("userData"), "queue", "outgoing.json");
}

// Store vrací podle operace buď přímo redukované položky (`list`), položky
// v `items` (`retry`), nebo plnou frontu v `queue.items` (`enqueue`/`pump`).
// Všechny tři tvary vznikají v hlavním procesu; renderer počet nikdy nehlásí.
function outboundQueueItemsFromResult(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.items)) return result.items;
  if (Array.isArray(result?.queue?.items)) return result.queue.items;
  return null;
}

const osaQueueFacts = { offline: false, attention: false, pendingCount: 0 };

function updateOutboundQueueTrayFact(result) {
  const items = outboundQueueItemsFromResult(result);
  if (items === null) return false;
  const waitingCount = items.filter((item) => item?.state === "ceka").length;
  // Held nahrávka není souhlas s uploadem, proto nenavyšuje čekající badge.
  osaQueueFacts.pendingCount = items.filter((item) => item?.state === "ceka"
    && item.requiresHumanAction !== true
    && ((item.kind ?? "recording") !== "recording" || item.uploadIntent === "approved")).length;
  osaQueueFacts.attention = items.some((item) => item.state === "selhalo" || item.requiresHumanAction === true);
  osaQueueFacts.offline = items.some((item) => item.state !== "odeslano" && /offline|network|síť|připojení/iu.test(item.lastFailureReason ?? ""));
  appState.outboundQueueWaitingCount = waitingCount;
  refreshTray();
  return true;
}

async function readRetentionPolicy(panelStartup) {
  try {
    const loadResult = await panelStartup.readyForRetention;
    if (!loadResult.succeeded) {
      const detail = loadResult.error?.message || loadResult.reason;
      console.warn(`[retention] Panel není připraven; data zůstávají zachována: ${detail}`);
      return undefined;
    }
    const webContents = panelStartup.webContents;
    if (!isTrustedWebContents(webContents)) {
      console.warn("[retention] Renderer není důvěryhodný; data zůstávají zachována.");
      return undefined;
    }
    let readPromise;
    try {
      readPromise = webContents.executeJavaScript(
        `window.localStorage.getItem(${JSON.stringify(RETENTION_STORAGE_KEY)})`,
        true,
      );
    } catch (error) {
      readPromise = Promise.reject(error);
    }
    const readResult = await waitForPanelPromise(
      panelStartup.window,
      webContents,
      readPromise,
      {
        failureReason: "čtení nastavení selhalo",
        timeoutMs: RETENTION_READ_TIMEOUT_MS,
        timeoutReason: `čtení nastavení překročilo ${RETENTION_READ_TIMEOUT_MS} ms`,
      },
    );
    if (!readResult.succeeded) {
      const detail = readResult.error?.message || readResult.reason;
      console.warn(`[retention] Nastavení nelze přečíst; data zůstávají zachována: ${detail}`);
      return undefined;
    }
    if (!isTrustedWebContents(webContents)) {
      console.warn("[retention] Renderer během čtení změnil dokument; data zůstávají zachována.");
      return undefined;
    }
    const serialized = readResult.value;
    if (typeof serialized !== "string") return undefined;
    const settings = JSON.parse(serialized);
    if (
      !settings
      || typeof settings !== "object"
      || Array.isArray(settings)
      || !Object.prototype.hasOwnProperty.call(settings, "retention")
      || !KNOWN_RETENTION_POLICIES.has(settings.retention)
    ) {
      return undefined;
    }
    return settings.retention;
  } catch (error) {
    console.warn(`[retention] Nastavení nelze přečíst; data zůstávají zachována: ${error.message}`);
    return undefined;
  }
}

async function applyOutboundQueueRetention(panelStartup) {
  try {
    const filePath = outboundQueueFilePath();
    const queue = await loadQueue(filePath);
    const policy = retentionSettingsStore.migrate(await readRetentionPolicy(panelStartup));
    const result = await applyRetention({
      queue,
      policy,
      now: Date.now(),
      getPolicy: () => retentionSettingsStore.get(),
      guard: retentionFilesIdle,
      persistDeletion: () => saveQueueAtomically(filePath, queue),
      recordingsDirectory: path.join(app.getPath("userData"), "nahravky"),
    });
    if (result.deletedItems.length > 0) {
      await saveQueueAtomically(filePath, { ...queue, items: result.keptItems });
    }
    if (result.errors.length > 0) {
      console.error(`[retention] Některé soubory nešlo bezpečně odstranit: ${result.errors.length}.`);
    }
    return result;
  } catch {
    console.error("[retention] Úklid selhal; start pokračuje a data zůstávají zachována.");
    return {
      deletedFiles: [],
      deletedItems: [],
      keptItems: [],
      errors: [{ code: "RETENTION_FAILED" }],
    };
  }
}

// Guard se vyhodnocuje opakovaně i uvnitř asynchronního úklidu před mazáním.
function retentionFilesIdle() {
  return recordingOwnersPreparing.size === 0 && recordingSessions.size === 0
    && recordingCompletionsInFlight.size === 0 && recordingExportStages.size === 0
    && outboundQueueSendsInFlight === 0;
}
async function retainOutboundRecordings() {
  const store = await getOutboundQueueStore();
  cancelRecordingCopyOperations("runtime-retention");
  const result = await store.retainRecordings({
    getPolicy: () => retentionSettingsStore.get(), guard: retentionFilesIdle,
  });
  notifyRecordingStorageChanged();
  return result;
}
function scheduleRuntimeRetention() {
  void retainOutboundRecordings().catch(() => console.error("[retention] Průběžný úklid selhal; další pokus proběhne později."));
}
handleValidated("settings:get-retention", ["panel", "settings"], async (_event, ...extraPayload) => {
  requireNoPayload("settings:get-retention", extraPayload);
  await outboundQueueRetentionReady;
  return retentionSettingsStore.get();
});
handleValidated("settings:set-retention", ["panel", "settings"], async (_event, policy, ...extraPayload) => {
  if (extraPayload.length || !KNOWN_RETENTION_POLICIES.has(policy)) throw new TypeError("Neplatná retence");
  await outboundQueueRetentionReady;
  const value = retentionSettingsStore.set(policy);
  notifyRecordingStorageChanged();
  return value;
});
handleValidated("recordings:storage", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("recordings:storage", extraPayload);
  return measureRecordingStorage(app.getPath("userData"));
});

function desktopKillswitch(environmentValue) {
  return environmentValue === undefined ? "true" : environmentValue;
}

async function setUploadEnabled(value) {
  return applicationSettingsStore.set("uploadEnabled", value);
}

function queueKillswitches() {
  return {
    // Uložená automatika je souhlas jen pro novou session. Transport zastaví pouze
    // výslovná env hodnota; bez ní rozhoduje durable uploadIntent položky.
    DESKTOP_UPLOAD_ENABLED: desktopKillswitch(process.env.DESKTOP_UPLOAD_ENABLED),
    DESKTOP_TIME_ENABLED: timeTrackingKillswitch(),
  };
}

async function addQueueSendingAvailability(items) {
  const { killswitchNameForKind, UPLOAD_DISABLED_REASON } = await queueModulePromise;
  const killswitches = queueKillswitches();
  return items.map((item) => {
    if (item?.state !== "ceka" || item.requiresHumanAction === true) return item;
    let enabled = false;
    try {
      enabled = killswitches[killswitchNameForKind(item.kind)] === "true";
    } catch {
      // Neznámý typ nesmí omylem zpřístupnit pokus o odeslání.
    }
    return enabled
      ? item
      : { ...item, sendingDisabledReason: UPLOAD_DISABLED_REASON };
  });
}

/**
 * Adaptér: doplní skutečné závislosti postupu, který zjišťuje firmu pro odeslání.
 *
 * Samotný postup (kdy se sahá na síť, kdy se překládá název a kdy se NESMÍ hádat) bydlí
 * v `src/lib/upload-company-resolution.js`, aby se dal otestovat beze zbytku a bez Electronu.
 * Tady zůstává jen propojení — proto tu není co rozhodovat ani co zvlášť testovat.
 */
async function resolveUploadCompanyId(storedSession) {
  const { resolveCompanyForUpload } = await uploadCompanyModulePromise;
  // 🔴 `reason` se NESMÍ zahodit. Když se zahodil, splynuly dva různé světy do jedné lživé
  // hlášky „Pro upload chybí identifikátor firmy“ — i tehdy, když firma nechyběla a jen se
  // nepodařilo dosáhnout na server. Volající podle důvodu rozliší, co má uživateli říct.
  return resolveCompanyForUpload({
    configuredCompanyName: process.env.LUDONE_UPLOAD_COMPANY,
    fetchOffer: () => fetchCompanies({
      accessToken: storedSession.accessToken,
      fetchImpl: globalThis.fetch,
      issuer: storedSession.issuer,
      requireValidPayload: true,
      trustedRemoteEndpoint,
    }),
    onNote: (zprava) => console.log(`[upload] ${zprava}`),
    persistChoice: (firma) => updateStoredAuthSessionCompany({
      app,
      safeStorage,
      companyTabidooId: firma,
      storedSession,
    }),
    storedCompanyId: storedSession.companyTabidooId ?? storedSession.identity?.companyTabidooId,
  });
}

async function recordingUploadContext() {
  const generation = authSessionGeneration;
  const storedSession = await readUsableAuthSession();
  if (generation !== authSessionGeneration || storedAuthSessionState(storedSession) !== "valid") return null;
  const firma = await resolveUploadCompanyId(storedSession);
  if (generation !== authSessionGeneration) return null;
  return {
    accessToken: storedSession.accessToken,
    companyTabidooId: firma.companyTabidooId,
    // Důvod putuje dál, aby uploadová cesta uměla říct PRAVDU o tom, proč firma není:
    // jiná hláška pro „nedosáhli jsme na server“ a jiná pro „firma není vybraná“.
    companyReason: firma.reason ?? null,
    deviceLabel: app.getName?.() ?? "LuDone Desktop",
    issuer: storedSession.issuer,
    ownerFingerprint: deriveQueueOwnerFingerprint(storedSession, queueOwnerSecretStore.get()),
    resetRejectedCompany: async (expectedCompanyId) => {
      const reset = await updateStoredAuthSessionCompany({
        app,
        safeStorage,
        companyTabidooId: null,
        expectedCompanyId,
        storedSession,
        guard: () => generation === authSessionGeneration
          && authAttemptsInFlight === 0 && authLogoutsInFlight === 0
          && !authOriginChangeInFlight && authSessionTransitionPromise === null,
      });
      if (reset !== null) {
        uploadCompanyGeneration += 1;
        invalidateUploadCompanySelection();
      }
      return reset !== null;
    },
  };
}

// Kontext pro žádost o přepis: jen token, server a vlastník. Firmu nerozhoduje, takže po
// uploadu nedělá žádný další dotaz na seznam firem.
async function transcriptionContext() {
  const generation = authSessionGeneration;
  const storedSession = await readUsableAuthSession();
  if (generation !== authSessionGeneration || storedAuthSessionState(storedSession) !== "valid") return null;
  return {
    accessToken: storedSession.accessToken,
    issuer: storedSession.issuer,
    ownerFingerprint: deriveQueueOwnerFingerprint(storedSession, queueOwnerSecretStore.get()),
  };
}

async function readCurrentQueueOwnerFingerprint() {
  try {
    const storedSession = await readStoredAuthSession();
    if (!storedSessionMatchesCurrentAuth(storedSession)) {
      return null;
    }
    return deriveQueueOwnerFingerprint(storedSession, queueOwnerSecretStore.get());
  } catch {
    // Chybějící nebo neověřitelná identita nesmí zmařit lokální nahrávání.
    // Explicitní null ji bezpečně ponechá čekat na budoucí potvrzení člověka.
    return null;
  }
}

async function readRecordingExportIdentitySnapshot() {
  const generation = authSessionGeneration;
  const issuer = resolveCurrentAuthIssuer();
  if (authAttemptsInFlight > 0 || authLogoutsInFlight > 0
    || authOriginChangeInFlight || authSessionTransitionPromise !== null) return null;
  let storedSession;
  try {
    storedSession = await readStoredAuthSession();
  } catch {
    return null;
  }
  if (generation !== authSessionGeneration || issuer !== resolveCurrentAuthIssuer()
    || authAttemptsInFlight > 0 || authLogoutsInFlight > 0
    || authOriginChangeInFlight || authSessionTransitionPromise !== null) return null;
  if (storedSession === null) {
    return Object.freeze({
      generation,
      issuer,
      identityFingerprint: null,
      queueOwnerFingerprint: null,
    });
  }
  if (storedSession.issuer !== issuer) return null;
  // Identitu fáze odvozujeme i ze starší mcp:read session. Ta nesmí dostat
  // queueOwnerFingerprint, ale její účet se při pozdějším exportu stále porovnává.
  const identityFingerprint = deriveQueueOwnerFingerprint(storedSession, queueOwnerSecretStore.get());
  if (typeof identityFingerprint !== "string") return null;
  return Object.freeze({
    generation,
    issuer,
    identityFingerprint,
    queueOwnerFingerprint: storedSessionMatchesCurrentAuth(storedSession)
      ? identityFingerprint
      : null,
  });
}

async function recordingExportStageMatchesCurrentIdentity(exportStage) {
  const generation = authSessionGeneration;
  const issuer = resolveCurrentAuthIssuer();
  if (!exportStage || exportStage.ownerOrigin !== issuer
    || exportStage.ownerIdentityKnown !== true
    || authAttemptsInFlight > 0 || authLogoutsInFlight > 0
    || authOriginChangeInFlight || authSessionTransitionPromise !== null) return false;
  const identity = await readRecordingExportIdentitySnapshot();
  if (!identity) return false;
  // Kopie se váže na účet a prostředí; dostupnost fingerprintu fronty závisí
  // na scope a nesmí po jeho změně odříznout export stejného účtu.
  return generation === authSessionGeneration
    && issuer === resolveCurrentAuthIssuer()
    && authAttemptsInFlight === 0 && authLogoutsInFlight === 0
    && !authOriginChangeInFlight && authSessionTransitionPromise === null
    && identity.generation === generation
    && identity.issuer === issuer
    && exportStage.ownerIdentityFingerprint === identity.identityFingerprint;
}

async function readUsableQueueOwnerFingerprint() {
  try {
    const storedSession = await readUsableAuthSession();
    if (storedAuthSessionState(storedSession) !== "valid") return null;
    return deriveQueueOwnerFingerprint(storedSession, queueOwnerSecretStore.get());
  } catch {
    return null;
  }
}

async function readRecordingVerificationContext() {
  const generation = authSessionGeneration;
  if (
    authAttemptsInFlight > 0
    || authLogoutsInFlight > 0
    || authOriginChangeInFlight
    || authSessionTransitionPromise !== null
  ) return null;
  const storedSession = await readUsableAuthSession();
  if (
    generation !== authSessionGeneration
    || authAttemptsInFlight > 0
    || authLogoutsInFlight > 0
    || authOriginChangeInFlight
    || authSessionTransitionPromise !== null
    || storedAuthSessionState(storedSession) !== "valid"
    || !storedSessionMatchesCurrentAuth(storedSession)
  ) return null;
  const ownerFingerprint = deriveQueueOwnerFingerprint(
    storedSession,
    queueOwnerSecretStore.get(),
  );
  if (typeof ownerFingerprint !== "string" || ownerFingerprint.length === 0) return null;
  return Object.freeze({
    accessToken: storedSession.accessToken,
    generation,
    issuer: storedSession.issuer,
    ownerFingerprint,
    resource: storedSession.resource,
    scope: storedSession.scope,
  });
}

async function isRecordingVerificationContextCurrent(context) {
  try {
    if (!(
      context
      && context.generation === authSessionGeneration
      && context.issuer === resolveCurrentAuthIssuer()
      && context.resource === `${context.issuer}/api/mcp`
      && context.scope === UPLOAD_SCOPE
      && authAttemptsInFlight === 0
      && authLogoutsInFlight === 0
      && !authOriginChangeInFlight
      && authSessionTransitionPromise === null
    )) return false;
    const storedSession = await readStoredAuthSession();
    if (
      context.generation !== authSessionGeneration
      || authAttemptsInFlight > 0
      || authLogoutsInFlight > 0
      || authOriginChangeInFlight
      || authSessionTransitionPromise !== null
      || storedAuthSessionState(storedSession) !== "valid"
      || !storedSessionMatchesCurrentAuth(storedSession)
      || storedSession.accessToken !== context.accessToken
    ) return false;
    return deriveQueueOwnerFingerprint(
      storedSession,
      queueOwnerSecretStore.get(),
    ) === context.ownerFingerprint;
  } catch {
    return false;
  }
}

function getRecordingVerifier() {
  if (!recordingVerifier) {
    recordingVerifier = createRecordingVerifier({
      fetchImpl: (...args) => net.fetch(...args),
      getContext: readRecordingVerificationContext,
      isContextCurrent: isRecordingVerificationContextCurrent,
      now: Date.now,
    });
  }
  return recordingVerifier;
}

function invalidateRecordingVerifier() {
  recordingVerifier?.invalidate();
}

async function readUploadCompanySelectionContext() {
  const generation = authSessionGeneration;
  if (authAttemptsInFlight > 0 || authLogoutsInFlight > 0 || authOriginChangeInFlight
    || authSessionTransitionPromise !== null) return null;
  const storedSession = await readUsableAuthSession();
  if (generation !== authSessionGeneration || authAttemptsInFlight > 0 || authLogoutsInFlight > 0
    || authOriginChangeInFlight || authSessionTransitionPromise !== null
    || storedAuthSessionState(storedSession) !== "valid"
    || !storedSessionMatchesCurrentAuth(storedSession) || storedSession.scope !== UPLOAD_SCOPE) return null;
  const ownerFingerprint = deriveQueueOwnerFingerprint(storedSession, queueOwnerSecretStore.get());
  if (typeof ownerFingerprint !== "string" || ownerFingerprint.length === 0) return null;
  return Object.freeze({
    generation,
    issuer: storedSession.issuer,
    ownerFingerprint,
    resource: storedSession.resource,
    scope: storedSession.scope,
    storedSession,
  });
}

async function isUploadCompanySelectionContextCurrent(context) {
  try {
    if (!context || context.generation !== authSessionGeneration
      || context.issuer !== resolveCurrentAuthIssuer() || context.scope !== UPLOAD_SCOPE
      || context.resource !== `${context.issuer}/api/mcp`
      || authAttemptsInFlight > 0 || authLogoutsInFlight > 0 || authOriginChangeInFlight
      || authSessionTransitionPromise !== null) return false;
    const storedSession = await readStoredAuthSession();
    return context.generation === authSessionGeneration
      && authAttemptsInFlight === 0 && authLogoutsInFlight === 0 && !authOriginChangeInFlight
      && authSessionTransitionPromise === null
      && storedAuthSessionState(storedSession) === "valid"
      && storedSessionMatchesCurrentAuth(storedSession)
      && storedSession.accessToken === context.storedSession.accessToken
      && deriveQueueOwnerFingerprint(storedSession, queueOwnerSecretStore.get())
        === context.ownerFingerprint;
  } catch {
    return false;
  }
}

function getUploadCompanySelectionController() {
  if (!uploadCompanySelectionController) {
    uploadCompanySelectionController = createUploadCompanySelectionController({
      readContext: readUploadCompanySelectionContext,
      isContextCurrent: isUploadCompanySelectionContextCurrent,
      fetchOffer: (context, { signal }) => fetchCompanies({
        accessToken: context.storedSession.accessToken,
        fetchImpl: globalThis.fetch,
        issuer: context.issuer,
        requireValidPayload: true,
        signal,
        trustedRemoteEndpoint,
      }),
      commitChoice: async ({ context, companyId, companyName, guard }) => {
        const session = await updateStoredAuthSessionCompany({
          app, safeStorage, companyTabidooId: companyId, companyName,
          storedSession: context.storedSession, guard, fetchImpl: globalThis.fetch,
        });
        return session === null ? false : companyIdentity(session) ? true : { remembered: false };
      },
      now: Date.now,
      randomUUID,
    });
  }
  return uploadCompanySelectionController;
}

function invalidateUploadCompanySelection() {
  uploadCompanySelectionEpoch += 1;
  uploadCompanySelectionController?.invalidate();
}

function uploadCompanyRequester(event) {
  return `settings:${event.sender.id}`;
}

function uploadCompanyGuard(event, generation, selectionEpoch, roles = ["panel", "settings"]) {
  return () => {
    try {
      requireTrustedSender(event, roles);
      return generation === authSessionGeneration
        && selectionEpoch === uploadCompanySelectionEpoch && authAttemptsInFlight === 0
        && authLogoutsInFlight === 0 && !authOriginChangeInFlight
        && authSessionTransitionPromise === null;
    } catch {
      return false;
    }
  };
}

// Převzetí je čistě lokální akce. Záměrně nevolá readUsableAuthSession(), protože
// ten může obnovovat token po síti. Neplatná relace se zde odmítne a UI vyžádá přihlášení.
async function readStableClaimOwnerSnapshot() {
  const generation = authSessionGeneration;
  if (
    authAttemptsInFlight > 0
    || authLogoutsInFlight > 0
    || authOriginChangeInFlight
    || authSessionTransitionPromise !== null
  ) {
    throw new Error("Identita se právě mění; zkuste převzetí znovu");
  }
  const storedSession = await readStoredAuthSession();
  if (
    generation !== authSessionGeneration
    || authAttemptsInFlight > 0
    || authLogoutsInFlight > 0
    || authOriginChangeInFlight
    || authSessionTransitionPromise !== null
    || storedAuthSessionState(storedSession) !== "valid"
  ) {
    throw new Error("Pro převzetí je nutné platné přihlášení");
  }
  const ownerFingerprint = deriveQueueOwnerFingerprint(
    storedSession,
    queueOwnerSecretStore.get(),
  );
  if (typeof ownerFingerprint !== "string" || ownerFingerprint.length === 0) {
    throw new Error("Přihlášenou identitu nelze bezpečně ověřit");
  }
  return Object.freeze({ generation, ownerFingerprint });
}

function sameClaimOwnerSnapshot(first, second) {
  return first.generation === second.generation
    && first.ownerFingerprint === second.ownerFingerprint;
}

async function readCurrentValidQueueOwnerFingerprint() {
  try {
    return (await readStableClaimOwnerSnapshot()).ownerFingerprint;
  } catch {
    return null;
  }
}

function claimRecordingDialogLabel(item) {
  let dateLabel = "neznámého data";
  if (typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt))) {
    dateLabel = new Intl.DateTimeFormat("cs-CZ", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(item.createdAt));
  }
  return `${dateLabel} · ID ${item.id.slice(0, 8)}`;
}

function createQueueSend() {
  // Store fronty zůstává po celý běh jediný. Konkrétní sender se vytvoří až pro
  // jednotlivý pokus, aby po bezpečném přepnutí použil právě platný origin.
  return async (item, reportServerProgress, preparation = {}) => {
    if (authOriginChangeInFlight) {
      const error = new Error("Změna prostředí právě probíhá");
      error.failureClass = "paused";
      throw error;
    }
    outboundQueueSendsInFlight += 1;
    try {
      let uploadItem = item;
      if ((item.kind ?? "recording") === "recording"
        && typeof item.clientRecordingId === "string") {
        const delivery = await ensureMeetingAudioReady(preparation.preAttemptItem ?? item, {
          encoderOptions: {
            isPackaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
            projectRoot: path.resolve(__dirname, ".."),
          },
          onDescriptorPrepared: (prepared) => reportServerProgress({ delivery: prepared }),
          recordingsDirectory: path.join(app.getPath("userData"), "nahravky"),
        });
        if (JSON.stringify(item.delivery) !== JSON.stringify(delivery)) {
          await reportServerProgress({ delivery });
          uploadItem = { ...item, delivery };
        }
      }
      const send = createRecordingUploadSend({
        fetchImpl: (...args) => net.fetch(...args),
        getUploadContext: recordingUploadContext,
        logger: console,
        origin: resolveCurrentAuthIssuer(),
        requireSingleDelivery: true,
      });
      return await send(uploadItem, reportServerProgress);
    } finally {
      outboundQueueSendsInFlight -= 1;
    }
  };
}

async function getOutboundQueueStore() {
  await outboundQueueRetentionReady;
  if (!outboundQueueStore) {
    outboundQueueStore = createOutboundQueueStore({
      filePath: outboundQueueFilePath(),
      queueModulePromise,
      send: createQueueSend(),
      onRecordingSent: scheduleRuntimeRetention,
      requestTranscription: (item) => createTranscriptionRequest({
        fetchImpl: (...args) => net.fetch(...args),
        getContext: transcriptionContext,
        logger: console,
        origin: resolveCurrentAuthIssuer(),
      })(item),
      onTranscriptionChanged: notifyRecordingStorageChanged,
    });
  }
  return outboundQueueStore;
}

async function waitForOutboundQueueRecovery() {
  await outboundQueueRecoveryReady;
}

async function recoverOutboundRecordings() {
  const result = await recoverOrphanedRecordings({
    logger: console,
    manifestModulePromise,
    queueStore: await getOutboundQueueStore(),
    recordingsDirectory: path.join(app.getPath("userData"), "nahravky"),
  });
  if (result.recovered > 0) {
    console.log(`[queue] Při startu obnoveno nahrávek: ${result.recovered}.`);
  }
  return result;
}

async function pumpOutboundQueue() {
  try {
    const store = await getOutboundQueueStore();
    const currentOwnerFingerprint = await readUsableQueueOwnerFingerprint();
    const result = await store.pump(queueKillswitches(), currentOwnerFingerprint);
    updateOutboundQueueTrayFact(result);
    // Nejdřív KOLIK se odeslalo, teprve pak PROČ pumpa skončila. Opačné pořadí (jen důvod
    // konce) svedlo 11. 9. 2026 k závěru, že se neodeslalo nic, ačkoli odešly tři nahrávky.
    const odeslano = Number.isInteger(result.odeslanoVDavce) ? result.odeslanoVDavce : 0;
    console.log(`[queue] odesláno ${odeslano}, konec: ${result.reason ?? result.outcome}`);
    return result;
  } catch (error) {
    console.error(`[queue] Pumpa selhala: ${error.stack || error.message}`);
    return { outcome: "error", reason: error.message };
  } finally {
    if (outboundQueueScheduler) await refreshOutboundQueueRetrySchedule();
  }
}

function getOutboundQueueScheduler() {
  if (!outboundQueueScheduler) {
    outboundQueueScheduler = createQueueScheduler({
      readNextRetryAt: async () => {
        const owner = await readUsableQueueOwnerFingerprint();
        return (await getOutboundQueueStore()).nextRecordingRetryAt(owner);
      },
      run: pumpOutboundQueue,
    });
  }
  return outboundQueueScheduler;
}

function refreshOutboundQueueRetrySchedule() {
  return getOutboundQueueScheduler().refresh().catch((error) => {
    console.error(`[queue] Obnovení retry časovače selhalo: ${error.message}`);
  });
}

async function waitForRecordingExportStage(exportStage) {
  let timeoutId;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve({
      ok: false,
      message: `Příprava dvoukanálového souboru nedoběhla včas. ${RECORDING_EXPORT_TRACKS_PRESERVED}`,
    }), EXPORT_STAGE_READY_TIMEOUT_MS);
  });
  return Promise.race([exportStage.ready, timeout]).finally(() => clearTimeout(timeoutId));
}

function persistLiveMeetingDelivery(exportStage, guard = undefined) {
  if (!exportStage?.recordingFinishSucceeded || !exportStage.result?.ok) {
    return Promise.resolve(exportStage?.delivery ?? null);
  }
  if (exportStage.delivery) return Promise.resolve(exportStage.delivery);
  if (exportStage.deliveryPromise) return exportStage.deliveryPromise;
  exportStage.deliveryPromise = (async () => {
    const manifest = JSON.parse(await fs.promises.readFile(exportStage.manifestPath, "utf8"));
    if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
    const timeline = completedRecordingTimeline(manifest.tracks);
    const delivery = await createLivePendingDelivery({
      captureSources: exportStage.tracks.has("system") ? "microphone+system" : "microphone",
      clientRecordingId: exportStage.sessionId,
      startedAt: timeline.startedAt,
      endedAt: timeline.endedAt,
      manifestPath: exportStage.manifestPath,
      masterPath: exportStage.track.filePath,
      recordingsDirectory: path.join(app.getPath("userData"), "nahravky"),
    });
    if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
    const store = await getOutboundQueueStore();
    if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
    await store.setRecordingDelivery(exportStage.sessionId, delivery, { guard });
    if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
    exportStage.delivery = delivery;
    return delivery;
  })().catch((error) => {
    exportStage.deliveryPromise = null;
    throw error;
  });
  return exportStage.deliveryPromise;
}

function recordingExportSystemCode(error) {
  const code = error && typeof error === "object" ? error.code : null;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/u.test(code) ? code : null;
}

function recordingExportFailureMessage(error, exportStage) {
  const detail = error instanceof RecordingExportUserError || error instanceof RecordingNameValidationError
    ? error.message
    : RECORDING_EXPORT_SYSTEM_ERRORS.get(recordingExportSystemCode(error))
      ?? RECORDING_EXPORT_GENERIC_ERROR;
  return `${detail} ${recordingTracksPreservedMessage(exportStage)}`;
}

// Text chyby smí do logu jen u chyb, které vyrábí sama aplikace nebo encoder (ten
// už cesty a názvy souborů redigoval). Systémové chyby mívají v textu cílovou cestu
// odvozenou z názvu schůzky, ty zapisujeme jen jako kód.
function recordingExportFailureDetail(error) {
  const parts = [];
  if (error instanceof Error && error.name) parts.push(`typ ${error.name}`);
  const failureClass = typeof error?.failureClass === "string" ? error.failureClass : null;
  if (failureClass) parts.push(`třída ${failureClass}`);
  const code = recordingExportSystemCode(error);
  const ownCode = error instanceof MeetingAudioError
    || (code !== null && code.startsWith("MEDIA_ENCODER_"));
  if (ownCode && typeof error.message === "string") parts.push(`zpráva: ${error.message}`);
  if (ownCode && typeof error.diagnostic === "string" && error.diagnostic.length > 0) {
    parts.push(`encoder: ${error.diagnostic.slice(-1_000)}`);
  }
  return parts.join("; ");
}

function logRecordingExportFailure(error) {
  const code = recordingExportSystemCode(error);
  const codeDetail = code ? ` (kód ${code})` : "";
  const detail = recordingExportFailureDetail(error);
  const line = `[recording-export] Export selhal${codeDetail}; původní stopy zůstaly uložené.`
    + `${detail ? ` ${detail}` : ""}`;
  console.error(line);
  try {
    // Zabalená aplikace nemá kam console psát; bez souboru se příčina nedá zpětně zjistit.
    appendPrivateDiagnosticLog("recording-export.log", line);
  } catch {
    // Diagnostika nesmí rozbít odpověď uživateli.
  }
}

// Resolver zatím pro revize a guardy používá tyto pevné chyby bez kódu.
// Rozpoznáváme jen přesné vlastní věty; cizí chybu nikdy nevydáváme za ready.
function recordingPlaybackErrorOutcome(error) {
  if (["Snímek nahrávky je neaktuální; načtěte seznam znovu",
    "Soubory nahrávky se během přípravy akce změnily", "Zvukový soubor se změnil"]
    .includes(error?.message)) return "stale";
  if (error?.message === "Přehrávání už nelze potvrdit") return "unconfirmed";
  return null;
}

function recordingPlaybackOutcome(value) {
  return ["missing", "stale", "unconfirmed"].includes(value) ? value : "unconfirmed";
}

// Soukromý diagnostický log: bez následování symlinku, jen běžný soubor a práva 0600
// i u souboru, který už existoval s širšími právy (mode v appendFileSync platí jen při vzniku).
function appendPrivateDiagnosticLog(fileName, line) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
    | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(path.join(app.getPath("logs"), fileName), flags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Diagnostický log není běžný soubor");
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${new Date().toISOString()} ${line}\n`);
  } finally {
    fs.closeSync(fd);
  }
}

function logRecordingPlaybackFailure(outcome, error = null) {
  // Žádný libovolný text chyby, jméno schůzky, cesta ani identifikátor.
  const type = error instanceof MeetingAudioError ? "MeetingAudioError"
    : error instanceof SyntaxError ? "SyntaxError" : error instanceof TypeError ? "TypeError"
    : error instanceof RangeError ? "RangeError" : error instanceof Error ? "Error" : "unknown";
  const systemCode = recordingExportSystemCode(error);
  const deliveryCode = error instanceof MeetingAudioError
    && ["delivery_asset_invalid", "delivery_asset_changed", "delivery_identity_mismatch",
      "delivery_source_changed", "delivery_unbound_output_unsafe", "legacy_incomplete",
      "legacy_manifest_invalid"].includes(error.code) ? error.code : null;
  const code = deliveryCode ?? (["ENOENT", "EACCES", "EPERM", "EIO", "ENOSPC", "EMFILE", "ENFILE",
    "EINVAL", "EISDIR", "ENOTDIR", "ELOOP", "EBADF"].includes(systemCode) ? systemCode : "unknown");
  const failureClass = ["paused", "permanent", "retryable"].includes(error?.failureClass)
    ? error.failureClass : "unknown";
  const safeOutcome = recordingPlaybackOutcome(outcome);
  const line = `[recording-playback] outcome=${safeOutcome}`
    + (error === null ? "" : `; typ=${type}; kód=${code}; zpráva=Akci přehrávání nelze dokončit; třída=${failureClass}`);
  console.error(line);
  try {
    appendPrivateDiagnosticLog("recording-playback.log", line);
  } catch {
    // Diagnostika nesmí změnit výsledek akce; nelogujeme ani cestu selhaného zápisu.
    console.error("[recording-playback] Diagnostický log nelze zapsat");
  }
}

function validateRecordingUploadPreferences(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join("|") !== "companyId|offerToken|visibility"
    || typeof value.companyId !== "string" || !COMPANY_ID_PATTERN.test(value.companyId)
    || typeof value.offerToken !== "string" || !OFFER_TOKEN_PATTERN.test(value.offerToken)
    || !["private", "company"].includes(value.visibility)) throw new TypeError("Neplatné preference uploadu");
  return value;
}

async function resolveRecordingUploadPreferences(event, preferences, roles, commit) {
  validateRecordingUploadPreferences(preferences);
  return getUploadCompanySelectionController().resolve({
    requesterKey: uploadCompanyRequester(event), offerToken: preferences.offerToken,
    companyId: preferences.companyId,
    guard: uploadCompanyGuard(event, authSessionGeneration, uploadCompanySelectionEpoch, roles),
    commit: ({ context, companyId, companyName, guard }) => commit({ context,
      uploadPreferences: { companyId, companyName, visibility: preferences.visibility }, guard }),
  });
}

async function prepareCompletedRecordingDelivery(exportStage, clientRecordingId, guard = undefined) {
  const manifest = JSON.parse(await fs.promises.readFile(exportStage.manifestPath, "utf8"));
  if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
  if (manifest.clientRecordingId !== clientRecordingId) {
    throw new RecordingExportUserError("Identifikátor exportu nesouhlasí s manifestem");
  }
  const persistedDelivery = exportStage.delivery
    ?? await persistLiveMeetingDelivery(exportStage, guard);
  if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
  if (!persistedDelivery) throw new RecordingExportUserError("Stereo delivery ještě není připravené");
  const delivery = await ensureMeetingAudioReady({
    attempts: 0,
    clientRecordingId,
    delivery: persistedDelivery,
    manifestPath: exportStage.manifestPath,
    ownerFingerprint: exportStage.ownerFingerprint,
    server: {},
    state: "ceka",
    tracks: Object.fromEntries(
      [...exportStage.tracks].map(([source, track]) => [source, track.filePath]),
    ),
  }, {
    encoderOptions: {
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      projectRoot: path.resolve(__dirname, ".."),
    },
    recordingsDirectory: path.join(app.getPath("userData"), "nahravky"),
  });
  if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
  exportStage.delivery = delivery;
  const store = await getOutboundQueueStore();
  if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
  await store.setRecordingDelivery(clientRecordingId, delivery, { guard });
  if (guard && await guard() !== true) throw new Error("Export kopie byl zrušen");
  return { delivery, manifest, store };
}

async function exportCompletedRecordingCopy(event, clientRecordingId, options) {
  const exportStage = ownedRecordingExportStage(event, clientRecordingId);
  if (!options || typeof options !== "object" || Array.isArray(options)
    || Object.keys(options).sort().join("|") !== "recordingName") {
    throw new TypeError("Export kopie očekává právě název nahrávky");
  }
  validateUploadRecordingName(options.recordingName);
  ensureNewActivityIsAllowed("export kopie nahrávky");
  if (authOriginChangeInFlight) {
    throw new RecordingExportUserError("Handover nelze zahájit během změny prostředí");
  }
  if (exportStage.releaseRequested || exportStage.ownerGone) {
    throw new RecordingExportUserError("Stereo export už není dostupný");
  }
  const operation = registerRecordingCopyOperation(
    event,
    clientRecordingId,
    ["panel"],
    exportStage,
  );
  let claimedInternalDelivery = false;
  try {
    const identityMatches = await awaitRecordingCopyOperation(
      recordingExportStageMatchesCurrentIdentity(exportStage),
      operation,
    );
    if (!identityMatches) {
      throw new RecordingExportUserError("Nahrávka patří jinému účtu nebo prostředí");
    }
    if (exportStage.exportInFlight || exportStage.deleteInFlight) {
      throw new RecordingExportUserError("Interní delivery se už připravuje");
    }
    exportStage.exportInFlight = true;
    refreshTray();
    claimedInternalDelivery = true;
    const ready = await awaitRecordingCopyOperation(
      waitForRecordingExportStage(exportStage),
      operation,
    );
    if (!ready.ok) return ready;
    if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
    const { delivery, manifest } = await awaitRecordingCopyOperation(
      prepareCompletedRecordingDelivery(
        exportStage,
        clientRecordingId,
        () => recordingCopyOperationIsCurrent(operation),
      ),
      operation,
    );
    if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
    exportStage.exportInFlight = false;
    claimedInternalDelivery = false;
    notifyRecordingStorageChanged();
    refreshTray();
    const copyPromise = exportRecordingCopy({
      downloadsDirectory: app.getPath("downloads"),
      expectedDelivery: { sizeBytes: delivery.sizeBytes, sha256: delivery.sha256 },
      manifest,
      openExternal: (url) => shell.openExternal(url),
      openUploadPage: false,
      origin: resolveCurrentAuthIssuer(),
      recordingName: options.recordingName,
      signal: operation.controller.signal,
      stagePath: delivery.filePath,
      stereoTiming: exportStage.timing,
      canPublish: async () => recordingCopyOperationIsCurrent(operation)
        && await recordingExportStageMatchesCurrentIdentity(exportStage)
        && recordingCopyOperationIsCurrent(operation),
      onPublicationSubmitted: ({ fileName }) => {
        if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
        operation.publicationSubmitted = true;
        operation.publishedFileName = fileName;
      },
      onPublicationSettled: ({ created }) => {
        if (!created) {
          operation.publicationSubmitted = false;
          operation.publishedFileName = null;
        }
      },
    });
    const result = await awaitRecordingCopyOperation(copyPromise, operation);
    if (!recordingCopyOperationIsCurrent(operation)) {
      return {
        ok: false,
        recordingExported: true,
        fileName: result.fileName,
        message: "Kopie je uložená ve Stažených, ale stav panelu se změnil. Zkontroluj ji tam.",
      };
    }
    console.log(`[recording-export] Výslovně uložena kopie ${result.clientRecordingId}.`);
    return { ok: true, clientRecordingId, fileName: result.fileName };
  } catch (error) {
    if (error?.recordingExported === true) {
      return {
        ok: false,
        recordingExported: true,
        fileName: error.fileName,
        message: "Soubor je uložený ve Stažených, ale nahrávací stránku se nepodařilo otevřít. "
          + recordingTracksPreservedMessage(exportStage),
      };
    }
    if (error?.recordingExported === null || operation.publicationSubmitted) {
      return {
        ok: false,
        recordingExported: null,
        fileName: error.fileName ?? operation.publishedFileName,
        publicationPending: true,
        message: "Export byl přerušen při atomickém zveřejnění. Úplná kopie se může objevit ve Stažených; ověř její stav.",
      };
    }
    if (operation.cancelReason === "EXPORT_TIMEOUT") {
      return {
        ok: false,
        recordingExported: false,
        message: "Export kopie překročil časový limit. Zkuste to znovu. "
          + recordingTracksPreservedMessage(exportStage),
      };
    }
    if (operation.controller.signal.aborted) {
      return {
        ok: false,
        recordingExported: false,
        message: "Export kopie byl přerušen. Původní nahrávka zůstala zachovaná.",
      };
    }
    logRecordingExportFailure(error);
    return {
      ok: false,
      recordingExported: false,
      message: recordingExportFailureMessage(error, exportStage),
    };
  } finally {
    if (claimedInternalDelivery) {
      exportStage.exportInFlight = false;
      notifyRecordingStorageChanged();
      refreshTray();
      completeRecordingExportStageRelease(exportStage);
    }
    unregisterRecordingCopyOperation(operation);
  }
}

/**
 * @param {Electron.IpcMainInvokeEvent} event
 * @param {string} clientRecordingId
 * @param {{ recordingName?: string, decision: "send" | "keep", uploadPreferences?: any }} options
 */
// Save-decision potvrzuje interní delivery. Kopii vytváří jen samostatná,
// uživatelem vyžádaná akce „Exportovat kopii…“.
async function exportCompletedRecording(event, clientRecordingId, options) {
  const exportStage = ownedRecordingExportStage(event, clientRecordingId);
  if (!options || !["send", "keep"].includes(options.decision)) {
    throw new TypeError("Rozhodnutí musí být send nebo keep");
  }
  const { recordingName, decision } = options;
  let claimedExport = false;
  try {
    validateUploadRecordingName(recordingName);
    if (authOriginChangeInFlight) {
      throw new RecordingExportUserError("Handover nelze zahájit během změny prostředí");
    }
    if (exportStage.releaseRequested && !deferredQuitRequest && !downloadedUpdatePending) {
      throw new RecordingExportUserError("Stereo export už není dostupný");
    }
    if (exportStage.exportInFlight || exportStage.deleteInFlight) {
      throw new RecordingExportUserError("Stereo export už probíhá");
    }
    exportStage.exportInFlight = true;
    refreshTray();
    claimedExport = true;
    const ready = await waitForRecordingExportStage(exportStage);
    if (!ready.ok) return ready;
    const { manifest, store } = await prepareCompletedRecordingDelivery(exportStage, clientRecordingId);
    // Kontrola společné časové osy patří k rozhodnutí o nahrávce, nikoli ke
    // kopírování do Stažených. Musí proto proběhnout pro send i keep.
    const timeline = recordingTimeline(manifest, exportStage.timing);
    const result = {
      clientRecordingId,
      format: exportStage.result.format,
      startedAt: timeline.startedAt,
      endedAt: timeline.endedAt,
      trackStartDeltaMs: timeline.trackStartDeltaMs,
      trackDurationDeltaMs: timeline.trackDurationDeltaMs,
    };
    const decide = async (preferences = undefined, preferenceGuard = undefined) => store.decideRecording(
      clientRecordingId,
      exportStage.ownerFingerprint,
      recordingName,
      decision === "send",
      {
        uploadPreferences: preferences,
        transcribeAfterUpload: options.transcribeAfterUpload === true,
        guard: async () => {
          try {
            requireTrustedSender(event, ["panel"]);
            if (preferenceGuard && await preferenceGuard() !== true) return false;
            return exportStage.ownerFingerprint !== null
              && await readUsableQueueOwnerFingerprint() === exportStage.ownerFingerprint;
          } catch {
            return false;
          }
        },
      },
    );
    const decided = options.uploadPreferences ? await resolveRecordingUploadPreferences(
      event, options.uploadPreferences, ["panel"], async ({ context, uploadPreferences, guard }) => {
        if (context.ownerFingerprint !== exportStage.ownerFingerprint) throw new Error("Nahrávka patří jinému účtu");
        return decide(uploadPreferences, guard);
      }) : await decide();
    recordingExportStages.delete(clientRecordingId);
    armDeferredQuitTimeout(deferredQuitRequest);
    void maybeCompleteDeferredQuit();
    void tryInstallDownloadedUpdate();
    const queueOutcome = decided.approved ? "queued" : "saved_local";
    if (decided.approved) {
      void pumpOutboundQueue();
    }
    return {
      ok: true,
      outcome: queueOutcome,
      clientRecordingId: result.clientRecordingId,
      format: result.format,
      startedAt: result.startedAt,
      endedAt: result.endedAt,
      trackStartDeltaMs: result.trackStartDeltaMs,
      trackDurationDeltaMs: result.trackDurationDeltaMs,
    };
  } catch (error) {
    if (error?.recordingExported === true) {
      return {
        ok: false,
        recordingExported: true,
        fileName: error.fileName,
        message: "Soubor je uložený ve Stažených, ale nahrávací stránku se nepodařilo otevřít. "
          + recordingTracksPreservedMessage(exportStage),
      };
    }
    // Systémová chyba může obsahovat cílovou cestu odvozenou z názvu schůzky.
    logRecordingExportFailure(error);
    return {
      ok: false,
      recordingExported: false,
      message: recordingExportFailureMessage(error, exportStage),
    };
  } finally {
    if (claimedExport) {
      exportStage.exportInFlight = false;
      notifyRecordingStorageChanged();
      refreshTray();
      completeRecordingExportStageRelease(exportStage);
    }
  }
}

async function exportStoredRecordingCopy(event, clientRecordingId, options) {
  if (typeof clientRecordingId !== "string" || !QUEUE_ITEM_ID_PATTERN.test(clientRecordingId)
    || !options || typeof options !== "object" || Array.isArray(options)
    || Object.keys(options).sort().join("|") !== "fileRev|queueRev|recordingName"
    || typeof options.queueRev !== "string" || !QUEUE_ITEM_REVISION_PATTERN.test(options.queueRev)
    || typeof options.fileRev !== "string" || !QUEUE_ITEM_REVISION_PATTERN.test(options.fileRev)) {
    throw new TypeError("Export uložené kopie vyžaduje GUID, název a platné revize");
  }

  ensureNewActivityIsAllowed("export kopie nahrávky");
  validateUploadRecordingName(options.recordingName);
  if (authOriginChangeInFlight) {
    throw new RecordingExportUserError("Handover nelze zahájit během změny prostředí");
  }
  const operation = registerRecordingCopyOperation(
    event,
    clientRecordingId,
    ["panel", "settings"],
  );
  try {
    await awaitRecordingCopyOperation(outboundQueueRetentionReady, operation);
    if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
    ensureNewActivityIsAllowed("export kopie nahrávky");
    const context = await awaitRecordingCopyOperation(readRecordingVerificationContext(), operation);
    if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
    if (!context) {
      throw new RecordingExportUserError("Pro export kopie ověř přihlášený účet a prostředí LuDone");
    }
    const guard = async () => {
      if (!recordingCopyOperationIsCurrent(operation)
        || authOriginChangeInFlight || authLogoutsInFlight !== 0
        || authSessionTransitionPromise !== null || !recordingFileActionGuard(event)) return false;
      const current = await awaitRecordingCopyOperation(
        isRecordingVerificationContextCurrent(context),
        operation,
      );
      return current === true && recordingCopyOperationIsCurrent(operation);
    };
    if (await guard() !== true) {
      throw new RecordingExportUserError("Akci exportu už nelze bezpečně potvrdit");
    }
    const store = await awaitRecordingCopyOperation(getOutboundQueueStore(), operation);
    if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
    const target = await awaitRecordingCopyOperation(store.resolveRecordingExportCopyTarget({
      clientRecordingId,
      expectedRevision: options.queueRev,
      expectedFileRevision: options.fileRev,
      currentOwnerFingerprint: context.ownerFingerprint,
      guard,
    }), operation);
    if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
    if (target?.outcome === "missing") {
      return {
        ok: false,
        recordingExported: false,
        message: "Soubor delivery už není dostupný (mohl být odstraněn retencí). Nic nebylo smazáno.",
      };
    }
    if (target?.outcome !== "ready") {
      return {
        ok: false,
        recordingExported: false,
        message: "Stereo kopie ještě není připravená. Obnov detail nahrávky a zkus to znovu.",
      };
    }
    if (await guard() !== true || !recordingCopyOperationIsCurrent(operation)) {
      throw new RecordingExportUserError("Přihlášení nebo stav nahrávky se změnil; export nebyl zahájen");
    }
    const copyPromise = exportRecordingCopy({
      downloadsDirectory: app.getPath("downloads"),
      expectedDelivery: target.deliveryIdentity,
      manifest: target.manifest,
      openExternal: (url) => shell.openExternal(url),
      openUploadPage: false,
      origin: context.issuer,
      recordingName: options.recordingName,
      signal: operation.controller.signal,
      stagePath: target.filePath,
      stereoTiming: target.stereoTiming,
      canPublish: async () => {
        if (!recordingCopyOperationIsCurrent(operation)) return false;
        const identityCurrent = await isRecordingVerificationContextCurrent(context);
        return identityCurrent === true && recordingCopyOperationIsCurrent(operation);
      },
      onPublicationSubmitted: ({ fileName }) => {
        if (!recordingCopyOperationIsCurrent(operation)) throw recordingCopyAbortError(operation);
        operation.publicationSubmitted = true;
        operation.publishedFileName = fileName;
      },
      onPublicationSettled: ({ created }) => {
        if (!created) {
          operation.publicationSubmitted = false;
          operation.publishedFileName = null;
        }
      },
    });
    const result = await awaitRecordingCopyOperation(copyPromise, operation);
    const identityCurrent = await awaitRecordingCopyOperation(
      isRecordingVerificationContextCurrent(context),
      operation,
    );
    if (identityCurrent !== true || !recordingCopyOperationIsCurrent(operation)) {
      return {
        ok: false,
        recordingExported: true,
        fileName: result.fileName,
        message: "Kopie byla uložena, ale přihlášení nebo stav nahrávky se změnil. Zkontroluj kopii ve Stažených.",
      };
    }
    requireTrustedSender(event, ["panel", "settings"]);
    console.log(`[recording-export] Výslovně uložena kopie ${result.clientRecordingId}.`);
    return { ok: true, clientRecordingId, fileName: result.fileName };
  } catch (error) {
    if (error?.recordingExported === true) {
      return {
        ok: false,
        recordingExported: true,
        fileName: error.fileName ?? operation.publishedFileName,
        message: "Kopie je uložená ve Stažených, ale stav účtu nebo aplikace se změnil. Zkontroluj ji tam.",
      };
    }
    if (error?.recordingExported === null || operation.publicationSubmitted) {
      return {
        ok: false,
        recordingExported: null,
        fileName: error.fileName ?? operation.publishedFileName,
        publicationPending: true,
        message: "Export byl přerušen při atomickém zveřejnění. Úplná kopie se může objevit ve Stažených; ověř její stav.",
      };
    }
    if (operation.cancelReason === "EXPORT_TIMEOUT") {
      return {
        ok: false,
        recordingExported: false,
        message: "Export kopie překročil časový limit. Zkuste to znovu.",
      };
    }
    if (operation.controller.signal.aborted) {
      return {
        ok: false,
        recordingExported: false,
        message: "Export kopie byl přerušen. Nahrávka zůstala zachovaná.",
      };
    }
    const detail = error instanceof RecordingExportUserError || error instanceof RecordingNameValidationError
      ? error.message
      : error?.code === "EXPORT_TIMEOUT"
        ? "Export kopie překročil časový limit. Zkuste to znovu."
      : RECORDING_EXPORT_SYSTEM_ERRORS.get(recordingExportSystemCode(error))
        ?? RECORDING_EXPORT_GENERIC_ERROR;
    return {
      ok: false,
      recordingExported: false,
      message: `${detail} Nahrávka ani ostatní soubory nebyly touto akcí smazány.`,
    };
  } finally {
    unregisterRecordingCopyOperation(operation);
  }
}

async function exportRecordingCopyRequest(event, clientRecordingId, options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Export kopie očekává platný payload");
  }
  const keys = Object.keys(options).sort().join("|");
  if (keys === "fileRev|queueRev|recordingName") {
    return exportStoredRecordingCopy(event, clientRecordingId, options);
  }
  return exportCompletedRecordingCopy(event, clientRecordingId, options);
}

async function finishRecordingAndEnqueue(event, sessionId, trackTimings) {
  const recordingSession = ownedRecordingSession(event, sessionId);
  recordingCompletionsInFlight.add(sessionId);
  try {
    let result;
    try {
      result = await finalizeRecordingSession(sessionId, "complete", trackTimings);
    } catch (error) {
      noteDeferredQuitFailure(`Čistá finalizace nahrávky selhala: ${error.message}`);
      showPanel();
      const exportStage = recordingExportStages.get(sessionId);
      if (exportStage) {
        requestRecordingExportStageRelease(exportStage, { preserveFile: true });
      }
      throw error;
    }

    try {
      const store = await getOutboundQueueStore();
      const exportStage = recordingExportStages.get(sessionId);
      const queued = await store.enqueueRecording({
        initialUploadVisibility: "company",
        manifest: recordingSession.manifest,
        manifestPath: recordingSession.manifestPath,
        ownerFingerprint: recordingSession.ownerFingerprint,
        trackPaths: Object.fromEntries(
          [...recordingSession.tracks].map(([source, track]) => [source, track.filePath]),
        ),
      });
      updateOutboundQueueTrayFact(queued);
      if (queued.added) {
        console.log(`[queue] Zařazeno ${queued.item.clientRecordingId} (recording).`);
      }
      if (exportStage) {
        exportStage.recordingFinishSucceeded = true;
        if (exportStage.result?.ok) await persistLiveMeetingDelivery(exportStage);
        releaseConfirmedRecordingExportFailure(exportStage);
      }
    } catch (error) {
      console.error(`[queue] Zařazení nahrávky selhalo: ${error.stack || error.message}`);
      const exportStage = recordingExportStages.get(sessionId);
      noteDeferredQuitFailure(
        `Lokální zařazení nahrávky selhalo: ${error.message}`,
        {
          requiresUserConfirmation: true,
          confirmationReason: `recording-queue:${sessionId}`,
        },
      );
      showPanel();
      if (exportStage) {
        requestRecordingExportStageRelease(exportStage, { preserveFile: true });
      }
      throw error;
    }
    return { ...result, automaticUpload: recordingSession.automaticUpload };
  } finally {
    // Quit smí pokračovat až po dokončení manifestu i lokálního enqueue. Samostatná
    // evidence kryje mezeru, kdy už session zmizela z mapy, ale enqueue ještě běží.
    recordingCompletionsInFlight.delete(sessionId);
    refreshTray();
    void maybeCompleteDeferredQuit();
    void tryInstallDownloadedUpdate();
  }
}

handleValidated("recording:finish", ["panel"], finishRecordingAndEnqueue);
handleValidated("recording:confirm-export-failure", ["panel"], async (
  event,
  sessionId,
  ...extraPayload
) => {
    if (
      extraPayload.length > 0
      || typeof sessionId !== "string"
      || sessionId.length === 0
    ) {
      throw new TypeError("Potvrzení chyby exportu přijímá právě jeden identifikátor session");
    }
    const exportStage = recordingExportStages.get(sessionId);
    const request = deferredQuitRequest;
    if (
      !exportStage
      || exportStage.owner !== event.sender
      || !request
      || request.committed
      || !exportStage.quitFailureConfirmationRequired
      || exportStage.result?.ok !== false
      || !exportStage.recordingFinishSucceeded
      || !request.confirmationReasons.has(recordingExportConfirmationReason(sessionId))
    ) {
      return { confirmed: false };
    }

    exportStage.quitFailureConfirmationRequired = false;
    exportStage.quitFailureConfirmed = true;
    request.confirmationReasons.delete(recordingExportConfirmationReason(sessionId));
    request.userConfirmationRequired = request.confirmationReasons.size > 0;
    releaseConfirmedRecordingExportFailure(exportStage);
    await maybeCompleteDeferredQuit();
    return { confirmed: true };
});
handleValidated("recording:save-decision", ["panel"], (
  event,
  clientRecordingId,
  options,
  ...extraPayload
) => {
  if (extraPayload.length > 0 || !options || typeof options !== "object"
    || Array.isArray(options)
    || ![
      "decision|recordingName", "decision|recordingName|uploadPreferences",
      "decision|recordingName|transcribeAfterUpload",
      "decision|recordingName|transcribeAfterUpload|uploadPreferences",
    ].includes(Object.keys(options).sort().join("|"))
    || (options.transcribeAfterUpload !== undefined
      && (options.transcribeAfterUpload !== true || options.decision !== "send"))) {
    throw new TypeError("Save decision přijímá právě GUID, název a rozhodnutí");
  }
  if (options.uploadPreferences !== undefined) validateRecordingUploadPreferences(options.uploadPreferences);
  return exportCompletedRecording(event, clientRecordingId, options);
});
handleValidated("recording:export", ["panel"], async (event, clientRecordingId, options) => {
  if (!options || typeof options.openUploadPage !== "boolean") {
    throw new TypeError("openUploadPage musí být výslovně boolean");
  }
  return exportCompletedRecording(event, clientRecordingId, {
    recordingName: options?.recordingName,
    decision: options?.openUploadPage === true ? "send" : "keep",
  });
});
handleValidated("recording:export-copy", ["panel", "settings"], (event, clientRecordingId, options, ...extraPayload) => {
  if (extraPayload.length > 0) throw new TypeError("Export kopie přijímá právě GUID a název nahrávky");
  return exportRecordingCopyRequest(event, clientRecordingId, options);
});
handleValidated("queue:list", ["panel", "settings"], async () => {
  await waitForOutboundQueueRecovery();
  const currentOwnerFingerprint = await readCurrentValidQueueOwnerFingerprint();
  const items = await addQueueSendingAvailability(
    await (await getOutboundQueueStore()).list(currentOwnerFingerprint),
  );
  updateOutboundQueueTrayFact(items);
  return items;
});
handleValidated("recordings:configure-upload", ["panel", "settings"], async (event, payload, ...extraPayload) => {
  if (extraPayload.length || !payload || typeof payload !== "object" || Array.isArray(payload)
    || Object.keys(payload).sort().join("|") !== "companyId|fileRev|id|offerToken|queueRev|visibility"
    || !QUEUE_ITEM_ID_PATTERN.test(payload.id ?? "")
    || !QUEUE_ITEM_REVISION_PATTERN.test(payload.queueRev ?? "")
    || !QUEUE_ITEM_REVISION_PATTERN.test(payload.fileRev ?? "")) throw new TypeError("Neplatná konfigurace nahrávky");
  const preferences = { companyId: payload.companyId, offerToken: payload.offerToken, visibility: payload.visibility };
  return resolveRecordingUploadPreferences(event, preferences, ["panel", "settings"], async ({ context, uploadPreferences, guard }) => {
    const store = await getOutboundQueueStore();
    try {
      return await store.configureRecordingUpload({ clientRecordingId: payload.id, expectedRevision: payload.queueRev,
        expectedFileRevision: payload.fileRev, currentOwnerFingerprint: context.ownerFingerprint, uploadPreferences,
        guard: async () => !recordingSessions.has(payload.id) && !recordingCompletionsInFlight.has(payload.id)
          && await guard() === true,
      });
    } catch (error) {
      if (error?.message === "Preference nelze změnit; načtěte aktuální nahrávku") throw new Error("stale_snapshot");
      throw error;
    }
  });
});
// Jen pro projekci akcí v přehledu: stejný primární zdroj firmy jako resolveUploadCompanyId
// (uložená volba v relaci), bez síťového dotazu. Nejistota = null; akce si firmu stejně ověří sama.
async function readStoredUploadCompanyIdForDashboard() {
  try {
    const storedSession = await readStoredAuthSession();
    if (!storedSessionMatchesCurrentAuth(storedSession)) return null;
    const companyId = storedSession.companyTabidooId ?? storedSession.identity?.companyTabidooId;
    return typeof companyId === "string" && COMPANY_ID_PATTERN.test(companyId) ? companyId : null;
  } catch {
    return null;
  }
}

handleValidated("recordings:list-local", ["panel", "settings"], async () => {
  const currentOwnerFingerprint = await readCurrentValidQueueOwnerFingerprint();
  const currentCompanyId = currentOwnerFingerprint === null ? null : await readStoredUploadCompanyIdForDashboard();
  const snapshot = await (await getOutboundQueueStore())
    .listLocalRecordings(currentOwnerFingerprint, { currentCompanyId });
  const items = await addQueueSendingAvailability(snapshot.items);
  // Recovery manifest běžící session je na disku záměrně neúplný. UI smí
  // tento stav odlišit pouze podle živé session hlavního procesu, ne podle stáří souboru.
  return { ...snapshot, items: items.map((item) => {
    if (!recordingSessions.has(item.id) && !recordingCompletionsInFlight.has(item.id)) return item;
    return { ...item, recordingInProgress: true,
      allowedActions: Object.fromEntries(Object.keys(item.allowedActions ?? {})
        .map((action) => [action, false])),
      // Běžící nahrávka nemá žádnou akci; důvod nese i nový tvar actions.
      ...(item.actions ? { actions: Object.fromEntries(Object.keys(item.actions)
        .map((action) => [action, { allowed: false, reason: "Nahrávání ještě běží." }])) } : {}) };
  }) };
});
async function runRecordingQueueAction(event, payload, mode) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || Object.keys(payload).sort().join("|") !== "fileRev|id|queueRev"
    || typeof payload.id !== "string" || !QUEUE_ITEM_ID_PATTERN.test(payload.id)
    || typeof payload.queueRev !== "string" || !QUEUE_ITEM_REVISION_PATTERN.test(payload.queueRev)
    || typeof payload.fileRev !== "string" || !QUEUE_ITEM_REVISION_PATTERN.test(payload.fileRev)) {
    throw new TypeError("Akce nahrávky očekává GUID a platné revize");
  }
  // Ruční send/retry smí před lokálním stabilním snapshotem jednou obnovit token.
  // Samotný claim zůstává čistě lokální a tuto cestu nepoužívá.
  requireTrustedSender(event, ["panel", "settings"]);
  const usableOwnerFingerprint = await readUsableQueueOwnerFingerprint();
  requireTrustedSender(event, ["panel", "settings"]);
  if (usableOwnerFingerprint === null) {
    throw new Error("Pro odeslání je nutné platné přihlášení");
  }
  const owner = await readStableClaimOwnerSnapshot();
  const companyGeneration = uploadCompanyGeneration;
  if (owner.ownerFingerprint !== usableOwnerFingerprint) {
    throw new Error("Přihlášení se během přípravy odeslání změnilo");
  }
  const guard = async () => {
    try {
      requireTrustedSender(event, ["panel", "settings"]);
      const latest = await readStableClaimOwnerSnapshot();
      return sameClaimOwnerSnapshot(owner, latest) && companyGeneration === uploadCompanyGeneration;
    } catch {
      return false;
    }
  };
  const result = await (await getOutboundQueueStore()).actOnRecording({
    clientRecordingId: payload.id,
    expectedRevision: payload.queueRev,
    expectedFileRevision: payload.fileRev,
    currentOwnerFingerprint: owner.ownerFingerprint,
    mode,
    killswitches: queueKillswitches(),
    guard,
    getCurrentCompany: async () => {
      const context = await recordingUploadContext();
      requireTrustedSender(event, ["panel", "settings"]);
      if (context?.ownerFingerprint !== owner.ownerFingerprint
        || typeof context.companyTabidooId !== "string"
        || !COMPANY_ID_PATTERN.test(context.companyTabidooId)
        || companyGeneration !== uploadCompanyGeneration) {
        throw new Error("Pro opravu není vybraná platná firma stejného účtu");
      }
      return context.companyTabidooId;
    },
  });
  updateOutboundQueueTrayFact(result);
  await refreshOutboundQueueRetrySchedule();
  return result;
}
handleValidated("recordings:send", ["panel", "settings"], (event, payload, ...extraPayload) => {
  if (extraPayload.length > 0) throw new TypeError("Kanál recordings:send přijímá jeden payload");
  return runRecordingQueueAction(event, payload, "send");
});
handleValidated("recordings:retry", ["panel", "settings"], (event, payload, ...extraPayload) => {
  if (extraPayload.length > 0) throw new TypeError("Kanál recordings:retry přijímá jeden payload");
  return runRecordingQueueAction(event, payload, "retry");
});
function validRecordingFileActionPayload(payload) {
  return payload && typeof payload === "object" && !Array.isArray(payload)
    && Object.keys(payload).sort().join("|") === "fileRev|id|queueRev"
    && typeof payload.id === "string" && QUEUE_ITEM_ID_PATTERN.test(payload.id)
    && (payload.queueRev === null
      || (typeof payload.queueRev === "string" && QUEUE_ITEM_REVISION_PATTERN.test(payload.queueRev)))
    && typeof payload.fileRev === "string" && QUEUE_ITEM_REVISION_PATTERN.test(payload.fileRev);
}
function recordingFileActionGuard(event, deletingStage = null) {
  try {
    requireTrustedSender(event, ["panel", "settings"]);
    return recordingOwnersPreparing.size === 0 && recordingSessions.size === 0
      && recordingCompletionsInFlight.size === 0
      && (recordingExportStages.size === 0 || (
        deletingStage !== null && recordingExportStages.size === 1
        && recordingExportStages.get(deletingStage.sessionId) === deletingStage
        && deletingStage.owner === event.sender
        && deletingStage.recordingFinishSucceeded && deletingStage.finalizationSettled
        && deletingStage.result?.ok === true && !deletingStage.exportInFlight
      )) && outboundQueueSendsInFlight === 0;
  } catch { return false; }
}
handleValidated("recordings:delete", ["panel", "settings"], async (event, payload, ...extraPayload) => {
  if (extraPayload.length > 0 || !validRecordingFileActionPayload(payload)) {
    throw new TypeError("Kanál recordings:delete očekává GUID a platné revize");
  }
  ensureNewActivityIsAllowed("mazání nahrávky");
  const snapshot = await (await getOutboundQueueStore()).listLocalRecordings(null);
  const row = snapshot.items.find((item) => item.id === payload.id
    && item.revision === payload.queueRev && item.fileRevision === payload.fileRev);
  if (!row || row.allowedActions?.delete !== true) {
    const current = snapshot.items.find((item) => item.id === payload.id);
    if (current?.state === "odesila") throw new Error("Nahrávka se právě odesílá");
    if (current?.uploadLocked) throw new Error("Odesílání už začalo; nahrávku nelze smazat");
    if (current?.localState === "invalid-manifest") throw new Error("Manifest nahrávky nelze bezpečně přečíst");
    throw new Error("Nahrávka se změnila nebo už není v přehledu dostupná; obnov přehled");
  }
  const response = await dialog.showMessageBox(event.sender === panelWindow?.webContents ? panelWindow : settingsWindow, {
    type: "warning",
    title: "Přesunout nahrávku do koše?",
    message: "Přesunout tuto nahrávku do koše?",
    detail: `${typeof row.title === "string" && row.title.trim() ? row.title.trim().slice(0, 160) + "\n" : ""}`
      + `${claimRecordingDialogLabel(row)}`
      + `${Number.isSafeInteger(row.sizeBytes) && row.sizeBytes >= 0
        ? ` · ${new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 1 }).format(row.sizeBytes / 1_000_000)} MB` : ""}`
      + "\n\nPřesuneš místní zvukové soubory do koše. Tato akce nemaže nic na serveru. "
      + "Dostupnost serverové kopie zde není ověřena; pokud ji potřebuješ, nejdřív ji ověř v přehledu.",
    buttons: ["Zrušit", "Přesunout do koše"], cancelId: 0, defaultId: 0, noLink: true,
  });
  if (response.response !== 1) return { outcome: "cancelled" };
  cancelRecordingCopyOperations("trash-confirmed", { clientRecordingId: payload.id });
  const deletingStage = recordingExportStages.get(payload.id) ?? null;
  if (!recordingFileActionGuard(event, deletingStage) || deletingStage?.deleteInFlight) {
    throw new Error("Akci už nelze bezpečně potvrdit");
  }
  // Výjimka patří pouze potvrzenému GUID. Fáze zůstává evidovaná až do
  // úspěchu koše; při chybě lze rozhodnutí opakovat bez odemčení exportu.
  if (deletingStage) deletingStage.deleteInFlight = true;
  try {
    const result = await (await getOutboundQueueStore()).deleteRecording({
      clientRecordingId: payload.id,
      expectedRevision: payload.queueRev,
      expectedFileRevision: payload.fileRev,
      trashItem: (filePath) => shell.trashItem(filePath),
      guard: async () => recordingFileActionGuard(event, deletingStage),
    });
    if (result.outcome === "deleted" && deletingStage) {
      deletingStage.releaseRequested = true;
      completeRecordingExportStageRelease(deletingStage);
    }
    return result;
  } finally {
    if (deletingStage) deletingStage.deleteInFlight = false;
  }
});
// Ruční úklid už odeslaných nahrávek (ludone-desktop#209, bod 5). Nic na pozadí, retenci
// nemění. Vybírá výhradně funkce selectSentRecordings (potvrzené odeslání, vlastní účet),
// po jednom potvrzovacím dialogu s počtem a velikostí maže stejnou bezpečnou cestou jako
// recordings:delete (revize manifestu, koš, guard). Chyba jedné nahrávky úklid nezastaví.
let sentCleanupInFlight = false;
function sentCleanupAuthIsStable(generation) {
  return authSessionGeneration === generation && authAttemptsInFlight === 0 && authLogoutsInFlight === 0
    && !authOriginChangeInFlight && authSessionTransitionPromise === null;
}
handleValidated("recordings:cleanup-sent", ["panel", "settings"], async (event, ...extraPayload) => {
  requireNoPayload("recordings:cleanup-sent", extraPayload);
  ensureNewActivityIsAllowed("úklid odeslaných nahrávek");
  if (sentCleanupInFlight || !recordingFileActionGuard(event)) return { outcome: "busy" };
  sentCleanupInFlight = true;
  try {
    const { selectSentRecordings, summarizeRecordingSpace } = await import("../src/lib/recordings-cleanup.js");
    const generation = authSessionGeneration;
    const ownerFingerprint = await readCurrentValidQueueOwnerFingerprint();
    if (ownerFingerprint === null || !sentCleanupAuthIsStable(generation)) return { outcome: "unconfirmed" };
    const store = await getOutboundQueueStore();
    const snapshot = await store.listLocalRecordings(ownerFingerprint, {
      currentCompanyId: await readStoredUploadCompanyIdForDashboard(),
    });
    // Nahrávku, jejíž kopii právě někdo ukládá, úklid nechá být.
    const selected = selectSentRecordings(snapshot.items).filter((row) => !recordingCopyOperations.has(row.id));
    if (selected.length === 0) return { outcome: "nothing", deleted: 0, failed: 0, skipped: 0, freedBytes: 0 };
    const summary = summarizeRecordingSpace(selected);
    const response = await dialog.showMessageBox(event.sender === panelWindow?.webContents ? panelWindow : settingsWindow, {
      type: "warning",
      title: "Uklidit odeslané nahrávky?",
      message: `Přesunout do koše odeslané nahrávky (počet: ${selected.length})?`,
      detail: `Celkem ${new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 1 }).format(summary.sentBytes / 1_000_000)} MB`
        + `${summary.sentUnknownCount > 0 ? " (u části nahrávek velikost neznáme)" : ""}.`
        + "\n\nVybrané jsou jen nahrávky tohoto účtu, které aplikace odeslala a fronta je vede jako odeslané. "
        + "Dostupnost serverové kopie zde není znovu ověřena; pokud ji potřebuješ, nejdřív ji ověř v přehledu. "
        + "Místní zvukové soubory se přesunou do koše a místo se uvolní, až koš vysypeš. Nic se nemaže na serveru. "
        + "Ostatní nahrávky zůstanou.",
      buttons: ["Zrušit", "Přesunout do koše"], cancelId: 0, defaultId: 0, noLink: true,
    });
    if (response.response !== 1) return { outcome: "cancelled" };
    // Během dialogu se mohl změnit účet, prostředí nebo stav aplikace: výběr pak neplatí.
    ensureNewActivityIsAllowed("úklid odeslaných nahrávek");
    if (!sentCleanupAuthIsStable(generation)
      || await readCurrentValidQueueOwnerFingerprint() !== ownerFingerprint) return { outcome: "unconfirmed" };
    let deleted = 0;
    let failed = 0;
    let freedBytes = 0;
    let attempted = 0;
    for (const row of selected) {
      if (!recordingFileActionGuard(event) || !sentCleanupAuthIsStable(generation)
        || recordingCopyOperations.has(row.id)) continue;
      attempted += 1;
      try {
        const result = await store.deleteRecording({
          clientRecordingId: row.id,
          expectedRevision: row.revision,
          expectedFileRevision: row.fileRevision,
          trashItem: (filePath) => shell.trashItem(filePath),
          guard: async () => recordingFileActionGuard(event) && sentCleanupAuthIsStable(generation),
        });
        if (result?.outcome === "deleted") {
          deleted += 1;
          freedBytes += Number.isSafeInteger(row.sizeBytes) ? row.sizeBytes : 0;
        } else failed += 1;
      } catch (error) {
        failed += 1;
        console.warn(`[cleanup-sent] Nahrávku nešlo přesunout do koše: ${typeof error?.code === "string" ? error.code.slice(0, 16) : "IO_ERROR"}`);
      }
    }
    return { outcome: "done", deleted, failed, skipped: selected.length - attempted, freedBytes };
  } finally {
    sentCleanupInFlight = false;
  }
});
handleValidated("recordings:play", ["panel", "settings"], async (event, payload, ...extraPayload) => {
  try {
    if (extraPayload.length || !validRecordingFileActionPayload(payload)) throw new TypeError("Přehrávání vyžaduje GUID a revize");
    if (!recordingFileActionGuard(event)) {
      logRecordingPlaybackFailure("unconfirmed");
      return { outcome: "unconfirmed" };
    }
    const row = await (await getOutboundQueueStore()).resolveRecordingAudio({
      clientRecordingId: payload.id, expectedRevision: payload.queueRev, expectedFileRevision: payload.fileRev,
      guard: async () => recordingFileActionGuard(event),
    });
    if (row?.outcome !== "ready" || !recordingFileActionGuard(event)) {
      const outcome = row?.outcome === "ready" ? "unconfirmed" : recordingPlaybackOutcome(row?.outcome);
      logRecordingPlaybackFailure(outcome);
      return { outcome };
    }
    for (const [key, value] of playbackOffers) if (Date.now() > value.expiresAt || value.event.sender.isDestroyed()) playbackOffers.delete(key);
    const token = randomUUID();
    playbackOffers.set(token, { event, payload: { ...payload }, expiresAt: Date.now() + 60 * 60 * 1000 });
    return { outcome: "ready", url: `ludone://app/media/${token}`, label: row.label };
  } catch (error) {
    const outcome = recordingPlaybackErrorOutcome(error);
    logRecordingPlaybackFailure(outcome ?? "unconfirmed", error);
    if (outcome !== null) return { outcome };
    throw error;
  }
});
// Pouze pevná lokální složka; renderer neposílá cestu ani oprávnění.
handleValidated("recordings:folder", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("recordings:folder", extraPayload);
  const directory = path.join(app.getPath("userData"), "nahravky");
  fs.mkdirSync(directory, { recursive: true });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Složka nahrávek není bezpečně dostupná");
  shell.showItemInFolder(directory);
  return { outcome: "shown" };
});
handleValidated("settings:shortcuts", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("settings:shortcuts", extraPayload);
  return [...prijateZkratky].map(([action, accelerator]) => ({ action, accelerator }));
});
handleValidated("recordings:reveal", ["panel", "settings"], async (event, payload, ...extraPayload) => {
  if (extraPayload.length > 0 || !validRecordingFileActionPayload(payload)) {
    throw new TypeError("Kanál recordings:reveal očekává GUID a platné revize");
  }
  const result = await (await getOutboundQueueStore()).revealRecording({
    clientRecordingId: payload.id,
    expectedRevision: payload.queueRev,
    expectedFileRevision: payload.fileRev,
    guard: async () => recordingFileActionGuard(event),
  });
  if (!recordingFileActionGuard(event)) throw new Error("Akci už nelze bezpečně potvrdit");
  if (result.outcome === "shown") shell.showItemInFolder(result.filePath);
  return { outcome: result.outcome };
});
handleValidated("recordings:verify", ["panel", "settings"], async (
  event,
  clientRecordingId,
  expectedRevision,
  ...extraPayload
) => {
  if (
    extraPayload.length > 0
    || typeof clientRecordingId !== "string"
    || !QUEUE_ITEM_ID_PATTERN.test(clientRecordingId)
    || typeof expectedRevision !== "string"
    || !QUEUE_ITEM_REVISION_PATTERN.test(expectedRevision)
  ) throw new TypeError("Kanál recordings:verify očekává GUID a platnou revizi");
  const context = await readRecordingVerificationContext();
  if (!await isRecordingVerificationContextCurrent(context)) {
    throw new Error("Pro ověření je nutné platné přihlášení");
  }
  const target = await (await getOutboundQueueStore()).getRecordingVerificationTarget(
    clientRecordingId,
    expectedRevision,
    context.ownerFingerprint,
  );
  requireTrustedSender(event, ["panel", "settings"]);
  if (!await isRecordingVerificationContextCurrent(context)) {
    throw new Error("Přihlášení se během ověření změnilo");
  }
  const result = await getRecordingVerifier().verify(target);
  requireTrustedSender(event, ["panel", "settings"]);
  if (!await isRecordingVerificationContextCurrent(context)) {
    throw new Error("Přihlášení se během ověření změnilo");
  }
  return result;
});
handleValidated("recordings:open-web", ["panel", "settings"], async (
  event,
  clientRecordingId,
  expectedRevision,
  track,
  ...extraPayload
) => {
  if (
    extraPayload.length > 0
    || typeof clientRecordingId !== "string"
    || !QUEUE_ITEM_ID_PATTERN.test(clientRecordingId)
    || typeof expectedRevision !== "string"
    || !QUEUE_ITEM_REVISION_PATTERN.test(expectedRevision)
    || !["delivery", "microphone", "system"].includes(track)
  ) throw new TypeError("Kanál recordings:open-web očekává GUID, revizi a známou stopu");
  const context = await readRecordingVerificationContext();
  if (!await isRecordingVerificationContextCurrent(context)) {
    throw new Error("Pro otevření je nutné platné přihlášení");
  }
  const target = await (await getOutboundQueueStore()).getRecordingVerificationTarget(
    clientRecordingId,
    expectedRevision,
    context.ownerFingerprint,
  );
  requireTrustedSender(event, ["panel", "settings"]);
  if (!await isRecordingVerificationContextCurrent(context)) {
    throw new Error("Přihlášení se během otevírání změnilo");
  }
  const recordingId = target.tracks[track]?.recordingId;
  if (typeof recordingId !== "string" || !QUEUE_ITEM_ID_PATTERN.test(recordingId)) {
    throw new Error("Stopa nemá známý serverový detail");
  }
  const detailUrl = new URL(`/nahravky/${recordingId}`, context.issuer);
  await shell.openExternal(detailUrl.href);
  requireTrustedSender(event, ["panel", "settings"]);
  if (!await isRecordingVerificationContextCurrent(context)) {
    throw new Error("Přihlášení se během otevírání změnilo");
  }
  return { opened: true };
});
handleValidated("queue:claim-recording", ["panel", "settings"], async (
  event,
  clientRecordingId,
  expectedRevision,
  ...extraPayload
) => {
  if (
    extraPayload.length > 0
    || typeof clientRecordingId !== "string"
    || !QUEUE_ITEM_ID_PATTERN.test(clientRecordingId)
    || typeof expectedRevision !== "string"
    || !QUEUE_ITEM_REVISION_PATTERN.test(expectedRevision)
  ) {
    throw new TypeError("Kanál queue:claim-recording očekává GUID a platnou revizi");
  }

  await waitForOutboundQueueRecovery();
  const dialogGeneration = ++claimDialogGeneration;
  const confirmedOwner = await readStableClaimOwnerSnapshot();
  const store = await getOutboundQueueStore();
  const currentItems = await store.list(confirmedOwner.ownerFingerprint);
  const currentItem = currentItems.find((item) => item.id === clientRecordingId);
  if (
    !currentItem
    || currentItem.kind !== "recording"
    || currentItem.revision !== expectedRevision
    || !["ceka", "selhalo"].includes(currentItem.state)
    || !["unknown", "other"].includes(currentItem.ownership)
  ) {
    throw new Error("Nahrávku už nelze převzít; načtěte seznam znovu");
  }
  const confirmation = await dialog.showMessageBox(event.sender === panelWindow?.webContents ? panelWindow : settingsWindow, {
    type: "warning",
    title: "Převzít nahrávku?",
    message: "Převzít tuto nahrávku pod svůj účet?",
    detail: `Nahrávka ${claimRecordingDialogLabel(currentItem)} vznikla pod jiným nebo neověřeným účtem. Převzetí ji neodešle.`,
    buttons: ["Zrušit", "Převzít"],
    cancelId: 0,
    defaultId: 0,
    noLink: true,
  });
  if (confirmation.response !== 1 || dialogGeneration !== claimDialogGeneration) {
    return {
      claimed: false,
      items: await addQueueSendingAvailability(currentItems),
    };
  }

  // Modal dovolí rendereru navigovat i účtu se mezitím změnit. Ověřujeme obojí
  // znovu těsně před serializovaným zápisem a ještě jednou uvnitř jeho guardu.
  requireTrustedSender(event, ["panel", "settings"]);
  const currentOwner = await readStableClaimOwnerSnapshot();
  if (!sameClaimOwnerSnapshot(currentOwner, confirmedOwner)) {
    throw new Error("Účet se během potvrzení změnil; načtěte seznam znovu");
  }
  const storeResult = await store.claimRecording(
    clientRecordingId,
    expectedRevision,
    confirmedOwner.ownerFingerprint,
    {
      guard: async () => {
        if (dialogGeneration !== claimDialogGeneration) return false;
        try {
          requireTrustedSender(event, ["panel", "settings"]);
          const latestOwner = await readStableClaimOwnerSnapshot();
          requireTrustedSender(event, ["panel", "settings"]);
          return sameClaimOwnerSnapshot(latestOwner, confirmedOwner);
        } catch {
          return false;
        }
      },
    },
  );
  const result = {
    ...storeResult,
    items: await addQueueSendingAvailability(storeResult.items),
  };
  updateOutboundQueueTrayFact(result.items);
  return result;
});
handleValidated("queue:retry", ["panel"], async () => {
  await waitForOutboundQueueRecovery();
  const currentOwnerFingerprint = await readUsableQueueOwnerFingerprint();
  const storeResult = await (await getOutboundQueueStore()).retry(
    queueKillswitches(),
    currentOwnerFingerprint,
  );
  const result = {
    ...storeResult,
    items: await addQueueSendingAvailability(storeResult.items),
  };
  updateOutboundQueueTrayFact(result);
  console.log(`[queue] ${result.reason ?? result.outcome}`);
  return result;
});

function readDiagnosticsPermissionStatus(mediaType) {
  try {
    return systemPreferences.getMediaAccessStatus(mediaType);
  } catch {
    return "unknown";
  }
}

async function readDiagnosticsQueueItems() {
  try {
    await waitForOutboundQueueRecovery();
    // list() je serializační bariéra. Teprve po ní čteme atomický soubor, aby
    // poslední potvrzené sentAt ani čerstvé položky nezůstaly jen v rozpracované operaci.
    const reducedItems = await (await getOutboundQueueStore()).list();
    updateOutboundQueueTrayFact(reducedItems);
    const queue = await loadQueue(outboundQueueFilePath());
    return Array.isArray(queue.items) ? queue.items : null;
  } catch {
    // Chyba může nést absolutní cestu. Do logu ani IPC proto neposíláme její text.
    console.warn("[diagnostics] Stav fronty není dostupný.");
    return null;
  }
}

async function createCurrentDiagnosticsSnapshot() {
  const { createDiagnosticsSnapshot } = await diagnosticsModulePromise;
  return createDiagnosticsSnapshot({
    appVersion: app.getVersion(),
    architecture: process.arch,
    microphoneStatus: readDiagnosticsPermissionStatus("microphone"),
    queueItems: await readDiagnosticsQueueItems(),
    // Onboarding pro ostatní zvuk používá tentýž stav Záznamu obrazovky.
    systemAudioStatus: readDiagnosticsPermissionStatus("screen"),
  });
}

async function exportCurrentDiagnostics() {
  const snapshot = await createCurrentDiagnosticsSnapshot();
  const { writeDiagnosticsExport } = await diagnosticsModulePromise;
  return writeDiagnosticsExport({
    downloadsDirectory: app.getPath("downloads"),
    exportedAt: new Date(),
    snapshot,
  });
}

const TRACKING_STORE_OWNER_ID = "main-process-timer";
let trackingStore;
let trackingStoreReady;

/**
 * Jediné místo v hlavním procesu, které se ptá prostředí na časový vypínač.
 *
 * Ptají se na něj tři cesty — konstrukce úložiště v `getTrackingStore()`, zařazení
 * uzavřeného úseku do odchozí fronty v `runTrackingMutation()` a soupis vypínačů pro
 * frontu v `queueKillswitches()`. Do 8. 9. 2026 sahala do prostředí každá zvlášť, tedy
 * tři nezávislá čtení téže proměnné. V produkci se prostředí za běhu nemění, takže se
 * nerozcházela — ale rozejít se mohla kdykoli a tiše, protože je u sebe nic nedrželo.
 *
 * 🔴 Čte se POKAŽDÉ, ne jednou, a je to rozhodnutí, ne opomenutí. Memoizace v téhle
 * agendě smysl má, ale o patro níž: `createTrackingStore()` hodnotu přebírá jako
 * argument a zmrazí si ji u sebe, protože úložiště se konstruuje jednou za běh
 * aplikace. Kdyby ji zmrazila tahle funkce, přišel by `runTrackingMutation()` o živé
 * čtení, které dnes má — to by bylo sjednocení, které MĚNÍ chování. Opačným směrem to
 * nejde vůbec: úložiště hodnotu dostává konstrukcí a jinou cestu k ní nemá. Sjednocené
 * je tedy čtení, ne životnost hodnoty: prostředí se ptá jediná funkce a jak dlouho si
 * volající odpověď podrží, zůstává jeho věcí.
 */
function timeTrackingKillswitch() {
  return process.env.DESKTOP_TIME_ENABLED;
}

function getTrackingStore() {
  if (!trackingStore) {
    trackingStore = createTrackingStore({
      filePath: path.join(app.getPath("userData"), "cas", "casovac.json"),
      timeEnabled: timeTrackingKillswitch(),
      processStartedAt: PROCESS_STARTED_AT,
    });
  }
  return trackingStore;
}

function syncTrackingTray(store) {
  const currentEntry = store.getState().aktualni;
  const trackingStartedAtByOwner = appState.trackingStartedAtByOwner
    ?? (appState.trackingStartedAtByOwner = new Map());
  if (currentEntry?.state === TRACKING_STATES.RUNNING) {
    appState.trackingOwners.add(TRACKING_STORE_OWNER_ID);
    const rawStartedAt = currentEntry.startedAtRaw ?? currentEntry.startedAt;
    const parsedStartedAt = typeof rawStartedAt === "number" ? rawStartedAt : Date.parse(rawStartedAt);
    trackingStartedAtByOwner.set(
      TRACKING_STORE_OWNER_ID,
      Number.isFinite(parsedStartedAt) ? parsedStartedAt : Date.now(),
    );
  } else {
    appState.trackingOwners.delete(TRACKING_STORE_OWNER_ID);
    trackingStartedAtByOwner.delete(TRACKING_STORE_OWNER_ID);
  }
  refreshTray();
}

async function getReadyTrackingStore() {
  const store = getTrackingStore();
  if (!trackingStoreReady) {
    trackingStoreReady = store.load().then(() => {
      syncTrackingTray(store);
      return store;
    });
  }
  return trackingStoreReady;
}

async function runTrackingMutation(method, payload) {
  const store = await getReadyTrackingStore();
  const result = await store[method](payload);
  syncTrackingTray(store);
  if (
    timeTrackingKillswitch() === "true"
    && result.closed
    && result.closed.closedReason !== "zahozeno-clovekem"
  ) {
    try {
      const queueStore = await getOutboundQueueStore();
      const queued = await queueStore.enqueueTimeEntry({
        clientTimeEntryId: result.closed.clientTimeEntryId,
        projectId: result.closed.projectId,
        startedAt: result.closed.startedAt,
        endedAt: result.closed.endedAt,
      });
      updateOutboundQueueTrayFact(queued);
      if (queued.added) {
        console.log(`[queue] Zařazeno ${queued.item.clientRecordingId} (time).`);
      }
    } catch (error) {
      console.error(`[queue] Zařazení času selhalo: ${error.stack || error.message}`);
      noteDeferredQuitFailure(
        `Lokální zařazení časového záznamu do fronty selhalo: ${error.message}`,
        {
          requiresUserConfirmation: true,
          confirmationReason: `time-queue:${result.closed.clientTimeEntryId}`,
        },
      );
      // `noteDeferredQuitFailure` je za běhu aplikace no-op: vrací se hned, když
      // neexistuje `deferredQuitRequest`, a ten vzniká jedině v `beginDeferredQuit()`,
      // tedy až při Cmd+Q. Bez tohohle řádku zůstal po selhání zařazení mimo ukončování
      // jen `console.error` a uživatel se o ztrátě nedozvěděl. Panel otevíráme touž
      // cestou, jakou pro selhání zařazení používá nahrávka (`finishRecordingAndEnqueue`)
      // — jiný kanál z hlavního procesu k uživateli aplikace nemá a zavádět nový kvůli
      // tomuhle by bylo víc, než je potřeba. Volá se bezpodmínečně: při ukončování
      // `noteDeferredQuitFailure` otevře totéž okno, takže druhé volání nic nemění.
      showPanel();
    }
  }
  return result;
}

function trackTrackingMutation(promise, method) {
  const trackedMutation = { method, promise: undefined };
  trackedMutation.promise = Promise.resolve(promise).finally(() => {
    trackingMutationsInFlight.delete(trackedMutation);
    void maybeCompleteDeferredQuit();
  });
  trackingMutationsInFlight.add(trackedMutation);
  return trackedMutation.promise;
}

function recordingInterruptionIsBlocked() {
  return recordingOwnersPreparing.size > 0
    || recordingSessions.size > 0
    || recordingCompletionsInFlight.size > 0
    || recordingExportStages.size > 0;
}

function recordingExportAwaitsUserDecision() {
  return [...recordingExportStages.values()].some((stage) => (
    !stage.releaseRequested
    && !stage.ownerGone
    && (
      stage.quitFailureConfirmationRequired
      || stage.quitFailureConfirmed
      || stage.recordingFinishSucceeded
    )
  ));
}

function trackingWorkBlocksQuit() {
  return trackingMutationsInFlight.size > 0 || appState.trackingOwners.size > 0;
}

function quitActivitySnapshot() {
  const pendingExports = recordingExportStages.size;
  return `přípravy=${recordingOwnersPreparing.size}, session=${recordingSessions.size}, `
    + `dokončení=${recordingCompletionsInFlight.size}, finalizace-exportu=${pendingExports}, `
    + `mutace-lutrack=${trackingMutationsInFlight.size}, lutrack=${appState.trackingOwners.size}`;
}

function recordingExportConfirmationReason(sessionId) {
  return `recording-export:${sessionId}`;
}

function clearRecordingExportQuitConfirmation(exportStage) {
  const request = deferredQuitRequest;
  if (!request || request.committed) return;
  request.confirmationReasons.delete(
    recordingExportConfirmationReason(exportStage.sessionId),
  );
  request.userConfirmationRequired = request.confirmationReasons.size > 0;
  exportStage.quitFailureConfirmationRequired = false;
}

function releaseConfirmedRecordingExportFailure(exportStage) {
  if (
    !exportStage.quitFailureConfirmed
    || !exportStage.recordingFinishSucceeded
    || exportStage.releaseRequested
  ) return;
  requestRecordingExportStageRelease(exportStage);
}

function requireRecordingExportQuitConfirmation(exportStage, reason) {
  const request = deferredQuitRequest;
  if (!request || request.committed || exportStage.releaseRequested) return false;
  exportStage.quitFailureConfirmationRequired = true;
  noteDeferredQuitFailure(reason, {
    requiresUserConfirmation: true,
    confirmationReason: recordingExportConfirmationReason(exportStage.sessionId),
  });
  showPanel();
  return true;
}

function recordingExportFailureNeedsPanelConfirmation() {
  const request = deferredQuitRequest;
  if (!request || request.committed) return false;
  const hasPendingFailure = [...recordingExportStages.values()].some((stage) => (
    stage.quitFailureConfirmationRequired && !stage.releaseRequested
  ));
  if (!hasPendingFailure) return false;

  // Další Cmd+Q může přijít ještě předtím, než renderer stihl výsledek IPC
  // vykreslit. Ztrátu stereo souboru proto potvrzuje jen viditelné tlačítko.
  showPanel();
  console.warn("[quit] Ztrátu stereo exportu je nutné potvrdit v panelu; ukončení zůstává odložené.");
  return true;
}

function noteDeferredQuitFailure(
  reason,
  { requiresUserConfirmation = false, confirmationReason = "other" } = {},
) {
  const request = deferredQuitRequest;
  if (!request || request.committed) return;
  const isNewFailure = !request.failureReason;
  if (isNewFailure) request.failureReason = reason;
  const hadRequiredConfirmation = request.userConfirmationRequired;
  if (requiresUserConfirmation) {
    request.confirmationReasons.add(confirmationReason);
    request.userConfirmationRequired = true;
  }
  const upgradesConfirmation = requiresUserConfirmation && !hadRequiredConfirmation;
  if (upgradesConfirmation) {
    request.userConfirmationRequired = true;
    console.error(`[quit] ${reason}; ukončení čeká na výslovné potvrzení uživatele.`);
    showPanel();
    return;
  }
  if (!isNewFailure) return;
  console.error(`[quit] ${reason}; po dokončení zbývající práce se aplikace přesto ukončí.`);
}

function ensureNewActivityIsAllowed(activity) {
  if (authOriginChangeInFlight) {
    throw new Error(`Prostředí se mění; nové ${activity} teď nelze spustit`);
  }
  if (!isQuitting && (!deferredQuitRequest || deferredQuitRequest.committed)) return;
  throw new Error(`Aplikace se ukončuje; nové ${activity} už nelze spustit`);
}

function commitDeferredQuit({ forced = false, reason = "" } = {}) {
  const request = deferredQuitRequest;
  if (!request || request.committed) return;
  request.committed = true;
  clearTimeout(request.timeoutId);
  isQuitting = true;
  if (forced) {
    console.error(
      `[quit] ${reason}; následuje vynucené ukončení. ${quitActivitySnapshot()}`,
    );
  } else {
    console.log("[quit] Aktivní agendy jsou čistě zastavené a zapsané; pokračuji v ukončení.");
  }
  app.quit();
}

async function maybeCompleteDeferredQuit() {
  const request = deferredQuitRequest;
  if (!request || request.committed || request.completionCheckInFlight) return;
  if (!request.trackingSettled) return;

  if (request.recordingStopDeliveryFailed) {
    commitDeferredQuit({ forced: true, reason: request.failureReason });
    return;
  }
  if (request.userConfirmationRequired) return;
  if (recordingInterruptionIsBlocked() || trackingMutationsInFlight.size > 0) return;
  if (request.failureReason) {
    commitDeferredQuit({ forced: true, reason: request.failureReason });
    return;
  }
  if (appState.trackingOwners.size > 0) {
    commitDeferredQuit({
      forced: true,
      reason: "LuTrack po pokusu o čisté zastavení stále hlásí běh",
    });
    return;
  }

  request.completionCheckInFlight = true;
  try {
    // `list()` je serializační bariéra stejná jako u updateru: nedovolí quitu
    // předběhnout enqueue, které navazuje na zápis kompletního manifestu.
    await (await getOutboundQueueStore()).list();
    if (deferredQuitRequest !== request || request.committed) return;
    if (
      !request.trackingSettled
      || recordingInterruptionIsBlocked()
      || trackingMutationsInFlight.size > 0
    ) return;
    if (appState.trackingOwners.size > 0) {
      commitDeferredQuit({
        forced: true,
        reason: "LuTrack se znovu rozběhl během kontroly bezpečného ukončení",
      });
      return;
    }
    commitDeferredQuit();
  } catch (error) {
    if (deferredQuitRequest !== request || request.committed) return;
    commitDeferredQuit({
      forced: true,
      reason: `Bezpečný zápis před ukončením nelze ověřit: ${error.message}`,
    });
  } finally {
    request.completionCheckInFlight = false;
  }
}

function armDeferredQuitTimeout(request) {
  if (
    !request
    || request !== deferredQuitRequest
    || request.committed
    || request.timeoutId !== undefined
  ) return;

  request.timeoutId = setTimeout(() => {
    request.timeoutId = undefined;
    if (request !== deferredQuitRequest || request.committed) return;
    if (request.userConfirmationRequired || recordingExportAwaitsUserDecision()) {
      console.warn("[quit] Ukončení zůstává odložené, dokud uživatel nerozhodne o uložené nahrávce.");
      return;
    }
    commitDeferredQuit({
      forced: true,
      reason: `Čisté zastavení se nedokončilo do ${GRACEFUL_QUIT_TIMEOUT_MS} ms`,
    });
  }, GRACEFUL_QUIT_TIMEOUT_MS);
}

function beginDeferredQuit() {
  if (deferredQuitRequest) return;
  const hasRecording = recordingInterruptionIsBlocked();
  const hasTracking = trackingWorkBlocksQuit();
  const request = {
    committed: false,
    completionCheckInFlight: false,
    failureReason: "",
    recordingStopDeliveryFailed: false,
    timeoutId: undefined,
    trackingSettled: !hasTracking,
    userConfirmationRequired: false,
    confirmationReasons: new Set(),
  };
  deferredQuitRequest = request;

  // 15 sekund odpovídá existujícímu limitu stereo finalizace. Chunky jsou průběžně
  // fsyncnuté, takže zbývá flush, hash, manifest a lokální enqueue; po této lhůtě
  // je důležitější nezamknout uživatele v aplikaci a quit se hlasitě vynutí.
  armDeferredQuitTimeout(request);

  if (hasRecording && hasLiveRecording() && !queueTrayCommand("stop-recording")) {
    request.recordingStopDeliveryFailed = true;
    request.failureReason = "Příkaz k čistému zastavení nahrávání se nepodařilo předat";
    console.error(`[quit] ${request.failureReason}; aplikace se přesto ukončí.`);
  }

  if (hasTracking) {
    void Promise.resolve()
      // TDD_OPRAVA_QUIT_ZAVODY_20260903: nejprve doběhnou mutace, které začaly před
      // žádostí o quit. Start se tak nemůže zapsat až za naším stopem.
      .then(() => Promise.allSettled(
        [...trackingMutationsInFlight].map((mutation) => mutation.promise),
      ))
      .then(() => {
        if (request.committed || appState.trackingOwners.size === 0) return null;
        return trackTrackingMutation(runTrackingMutation("stop"), "stop");
      })
      .then((result) => {
        if (request.committed || result === null) return;
        if (result?.outcome !== "stopped") {
          throw new Error(`hlavní proces vrátil výsledek „${result?.outcome ?? "neznámý"}“`);
        }
        // Rendererový report může ještě obsahovat starý fakt. Perzistentní store je po
        // úspěšném stopu autorita a aplikace se stejně bezprostředně ukončí.
        appState.trackingOwners.clear();
        appState.trackingStartedAtByOwner.clear();
        refreshTray();
      })
      .catch((error) => {
        noteDeferredQuitFailure(`Čisté zastavení LuTracku selhalo: ${error.message}`);
      })
      .finally(() => {
        request.trackingSettled = true;
        void maybeCompleteDeferredQuit();
      });
  }

  void maybeCompleteDeferredQuit();
}

handleValidated("tracking:start", ["panel"], (_event, payload) => {
  ensureNewActivityIsAllowed("měření času");
  return trackTrackingMutation(runTrackingMutation("start", payload), "start");
});
handleValidated("tracking:switch-project", ["panel"], (_event, payload) => {
  ensureNewActivityIsAllowed("přepnutí měření času");
  return trackTrackingMutation(
    runTrackingMutation("switchProject", payload),
    "switchProject",
  );
});
handleValidated("tracking:stop", ["panel"], () => (
  trackTrackingMutation(runTrackingMutation("stop"), "stop")
));
handleValidated("tracking:get-state", ["panel", "settings"], async () => {
  const store = await getReadyTrackingStore();
  return store.getState();
});
handleValidated("tracking:resolve-recovered", ["panel"], (_event, payload) => {
  ensureNewActivityIsAllowed("obnovení měření času");
  return trackTrackingMutation(
    runTrackingMutation("resolveRecovered", payload),
    "resolveRecovered",
  );
});

// Automatické aktualizace jsou schválně uzavřené v jednom bloku. Updater se načítá až
// v zabalené aplikaci, takže vývoj, unit testy ani GUI měřidla nemohou sáhnout na síť.
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const UPDATE_INSTALL_RETRY_MS = 30_000;
const UPDATE_MANUAL_CHECK_COOLDOWN_MS = 30_000;
const UPDATE_BENEFIT_MAX_LENGTH = 180;
// Tři po sobě selhané kontroly při šestihodinovém intervalu znamenají nejméně
// 12 hodin potíží v jednom běhu aplikace. Jednorázový výpadek tak uživatele neruší.
const UPDATE_CHECK_FAILURE_THRESHOLD = 3;
let consecutiveUpdateCheckFailures = 0;
const designE2eDownloadedUpdate = IS_TEST_RUN
  && !app.isPackaged
  && process.env.LUDONE_DESIGN_E2E === "1"
  && process.env.LUDONE_E2E_UPDATE_FIXTURE === "downloaded";
let updateStatus = {
  revision: designE2eDownloadedUpdate ? 1 : 0,
  availableVersion: null,
  downloading: false,
  downloadPercent: null,
  downloadedVersion: designE2eDownloadedUpdate ? "0.1.7" : null,
  benefit: designE2eDownloadedUpdate ? "Přehled nahrávek a sjednocený vzhled." : null,
  checkFailed: false,
  manualCheckAvailable: false,
  manualCheckState: "idle",
  installRequested: false,
  installDeferred: false,
};

handleValidated("updater:get-state", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("updater:get-state", extraPayload);
  return { ...updateStatus };
});

function publishUpdateStatus(changes) {
  if (Object.entries(changes).every(([key, value]) => updateStatus[key] === value)) return;
  updateStatus = { ...updateStatus, ...changes, revision: updateStatus.revision + 1 };
  const panelContents = panelWindow?.webContents;
  try {
    if (!panelContents || panelContents.isDestroyed() || !isTrustedPanelFrame(panelContents.mainFrame)) return;
    panelContents.send("updater:state-changed", { ...updateStatus });
  } catch (error) {
    // Selhání oznámení nesmí změnit průchod bezpečnostní branou restartu.
    console.error(`[updater] Stav se nepodařilo předat panelu: ${error.message}`);
  }
}

function normalizeUpdateVersion(value) {
  if (typeof value !== "string") return null;
  const version = value.trim();
  // Hodnota přichází z metadat vydání a končí v UI i logu. Propustíme jen běžný
  // tvar verze, aby metadata nemohla podstrčit řídicí znaky nebo libovolný text.
  return /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(version) ? version : null;
}

function normalizeUpdatePercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(Math.min(100, Math.max(0, value)));
}

function normalizeUpdateBenefit(releaseNotes, version) {
  let value = null;
  if (typeof releaseNotes === "string") value = releaseNotes;
  else if (Array.isArray(releaseNotes)) {
    const matching = releaseNotes.find((entry) => (
      normalizeUpdateVersion(entry?.version) === version && typeof entry?.note === "string"
    ));
    value = matching?.note ?? null;
  }
  if (typeof value !== "string") return null;
  const withoutControls = Array.from(value).map((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint < 32 || (codePoint >= 127 && codePoint <= 159) ? " " : character;
  }).join("");
  const plainText = withoutControls
    .replace(/<[^>]*>/gu, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`~]/gu, "")
    .replace(/(?:^|\s)[#>+-]+(?=\s|$)/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!plainText) return null;
  const characters = Array.from(plainText);
  return characters.length <= UPDATE_BENEFIT_MAX_LENGTH
    ? plainText
    : `${characters.slice(0, UPDATE_BENEFIT_MAX_LENGTH - 1).join("")}…`;
}

let autoUpdateClient;
let updateCheckInFlight = false;
let manualUpdateCheckInFlight = false;
let manualUpdateCheckOutcomeObserved = false;
let lastManualUpdateCheckAt = Number.NEGATIVE_INFINITY;
let updateInstallAttemptInFlight = false;
let updateInstallCommitted = false;
let downloadedUpdatePending = false;
let updateInstallRetryTimer;
let updateRelevantActivityGeneration = 0;
let updateInstallRequestGeneration = 0;
let installRequestedForVersion = null;
const notifiedUpdateVersions = new Set(applicationSettingsStore.get("notifiedUpdateVersions"));

function noteUpdateRelevantActivity(channel) {
  if (
    channel === "tray:report-facts"
    || channel.startsWith("recording:")
    || (channel.startsWith("tracking:") && channel !== "tracking:get-state")
  ) {
    updateRelevantActivityGeneration += 1;
  }
}

function updateBlockingActivityIsRunning() {
  // Session zůstává v mapě až do fsync a zápisu manifestu; následné zařazení chrání
  // serializační bariéra fronty níž. Export stage se smaže až po potvrzeném
  // `recording:export`, takže zahrnuje i uloženou nahrávku čekající na pojmenování.
  return recordingInterruptionIsBlocked()
    || detailCloseGuard?.dirty === true
    || appState.trackingOwners.size > 0;
}

function ensureUpdateInstallRetry() {
  if (updateInstallRetryTimer) return;
  updateInstallRetryTimer = setInterval(() => {
    void tryInstallDownloadedUpdate();
  }, UPDATE_INSTALL_RETRY_MS);
  updateInstallRetryTimer.unref?.();
}

function clearUpdateInstallRetry() {
  if (!updateInstallRetryTimer) return;
  clearInterval(updateInstallRetryTimer);
  updateInstallRetryTimer = undefined;
}

async function updateRestartIsSafe() {
  await waitForOutboundQueueRecovery();
  if (updateBlockingActivityIsRunning()) return false;
  const observedActivityGeneration = updateRelevantActivityGeneration;

  try {
    // Perzistentní LuTrack se musí načíst dřív, než prohlásíme aplikaci za neaktivní.
    const store = await getReadyTrackingStore();
    // `load()` je zároveň bariéra interní fronty start/stop/switch a vrací stav z disku.
    await store.load();
    syncTrackingTray(store);
  } catch (error) {
    console.error(
      `[updater] Stav LuTracku nelze ověřit; restart se odkládá: ${error.message}`,
    );
    return false;
  }
  if (
    updateBlockingActivityIsRunning()
    || updateRelevantActivityGeneration !== observedActivityGeneration
  ) return false;

  try {
    // `list()` je serializační bariéra: počká i na právě dokončované zařazení nahrávky.
    await (await getOutboundQueueStore()).list();
  } catch (error) {
    console.error(`[updater] Frontu nelze ověřit; restart se odkládá: ${error.message}`);
    return false;
  }
  return !updateBlockingActivityIsRunning()
    && updateRelevantActivityGeneration === observedActivityGeneration;
}

async function tryInstallDownloadedUpdate() {
  const requestedVersion = installRequestedForVersion;
  const requestGeneration = updateInstallRequestGeneration;
  if (
    !downloadedUpdatePending
    || !requestedVersion
    || requestedVersion !== updateStatus.downloadedVersion
    || updateInstallAttemptInFlight
    || updateInstallCommitted
    || !autoUpdateClient
  ) return;

  updateInstallAttemptInFlight = true;
  try {
    if (!(await updateRestartIsSafe())) return;
    // Uživatel může během asynchronní bariéry zvolit „Později“ nebo může dorazit
    // jiná verze. Starý souhlas proto po awaitu znovu ověříme.
    if (
      requestGeneration !== updateInstallRequestGeneration
      || installRequestedForVersion !== requestedVersion
      || updateStatus.downloadedVersion !== requestedVersion
    ) return;
    updateInstallCommitted = true;
    downloadedUpdatePending = false;
    clearUpdateInstallRetry();
    console.log("[updater] Stažená aktualizace se instaluje; aplikace se restartuje.");
    // electron-updater zavírá okna ještě před Electron událostí before-quit. Flag proto
    // nastavujeme sami a IPC od této chvíle nepřijme novou nahrávku ani LuTrack.
    cancelRecordingCopyOperations("update-install");
    isQuitting = true;
    autoUpdateClient.quitAndInstall(false, true);
  } catch (error) {
    isQuitting = false;
    updateInstallCommitted = false;
    downloadedUpdatePending = true;
    ensureUpdateInstallRetry();
    console.error(`[updater] Instalaci nelze spustit; zkusím ji později: ${error.message}`);
  } finally {
    updateInstallAttemptInFlight = false;
  }
}

async function checkForApplicationUpdate({ manual = false } = {}) {
  if (!autoUpdateClient || updateCheckInFlight) return { ...updateStatus };
  updateCheckInFlight = true;
  manualUpdateCheckInFlight = manual;
  manualUpdateCheckOutcomeObserved = false;
  publishUpdateStatus({ manualCheckState: manual ? "checking" : "idle" });
  try {
    const result = await autoUpdateClient.checkForUpdates();
    await result?.downloadPromise;
    consecutiveUpdateCheckFailures = 0;
    publishUpdateStatus({ checkFailed: false });
  } catch (error) {
    // electron-updater tutéž chybu také emituje jako „error“. Počítáme ji jen zde,
    // jednou za kontrolu včetně jejího stahování, nikoli podruhé v listeneru.
    consecutiveUpdateCheckFailures += 1;
    if (!downloadedUpdatePending) {
      publishUpdateStatus({ downloading: false, downloadPercent: null });
    }
    if (consecutiveUpdateCheckFailures >= UPDATE_CHECK_FAILURE_THRESHOLD) {
      publishUpdateStatus({ checkFailed: true });
    }
    if (manualUpdateCheckInFlight) publishUpdateStatus({ manualCheckState: "failed" });
    console.error(`[updater] Kontrola aktualizace selhala: ${error.message}`);
  } finally {
    if (
      manualUpdateCheckInFlight
      && !manualUpdateCheckOutcomeObserved
      && updateStatus.manualCheckState === "checking"
    ) {
      publishUpdateStatus({ manualCheckState: "failed" });
    }
    updateCheckInFlight = false;
    manualUpdateCheckInFlight = false;
  }
  return { ...updateStatus };
}

handleValidated("updater:check-now", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("updater:check-now", extraPayload);
  if (!autoUpdateClient) return { ...updateStatus };
  const now = Date.now();
  if (now - lastManualUpdateCheckAt < UPDATE_MANUAL_CHECK_COOLDOWN_MS) {
    return { ...updateStatus };
  }
  lastManualUpdateCheckAt = now;
  if (updateCheckInFlight) {
    manualUpdateCheckInFlight = true;
    manualUpdateCheckOutcomeObserved = false;
    publishUpdateStatus({ manualCheckState: "checking" });
    return { ...updateStatus };
  }
  return checkForApplicationUpdate({ manual: true });
});

handleValidated("updater:install", ["panel", "settings"], (_event, payload, ...extraPayload) => {
  if (
    extraPayload.length > 0
    || !payload
    || typeof payload !== "object"
    || Array.isArray(payload)
    || Object.keys(payload).join("|") !== "expectedVersion"
    || typeof payload.expectedVersion !== "string"
    || normalizeUpdateVersion(payload.expectedVersion) !== payload.expectedVersion
  ) throw new TypeError("Instalace vyžaduje právě jednu platnou očekávanou verzi");
  if (
    !downloadedUpdatePending
    || !updateStatus.downloadedVersion
    || payload.expectedVersion !== updateStatus.downloadedVersion
  ) return { ...updateStatus };
  updateInstallRequestGeneration += 1;
  installRequestedForVersion = payload.expectedVersion;
  publishUpdateStatus({ installRequested: true, installDeferred: false });
  ensureUpdateInstallRetry();
  void tryInstallDownloadedUpdate();
  return { ...updateStatus };
});

handleValidated("updater:defer", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("updater:defer", extraPayload);
  updateInstallRequestGeneration += 1;
  installRequestedForVersion = null;
  clearUpdateInstallRetry();
  if (updateStatus.downloadedVersion) {
    publishUpdateStatus({ installRequested: false, installDeferred: true });
  }
  return { ...updateStatus };
});

async function notifyAboutAvailableUpdate(version, benefit) {
  if (notifiedUpdateVersions.has(version) || !Notification?.isSupported?.()) return;
  try {
    const notification = new Notification({
      title: `Je dostupná nová verze LuDone ${version}`,
      body: benefit || "Novou verzi můžeš nainstalovat z panelu LuDone.",
    });
    notification.on("click", showPanel);
    notification.show();
    // Paměť brání duplicitě i při chybě disku; atomický store ji drží přes restart.
    notifiedUpdateVersions.add(version);
    await applicationSettingsStore.set("notifiedUpdateVersions", [...notifiedUpdateVersions]);
  } catch (error) {
    console.error(`[updater] Oznámení aktualizace se nepodařilo zobrazit nebo uložit: ${error.message}`);
  }
}

async function initializeAutoUpdates() {
  if (IS_TEST_RUN) {
    console.log("[updater] V E2E běhu jsou automatické aktualizace vypnuté.");
    return;
  }
  if (!app.isPackaged) {
    console.log("[updater] Ve vývojovém běhu jsou automatické aktualizace vypnuté.");
    return;
  }

  try {
    ({ autoUpdater: autoUpdateClient } = require("electron-updater"));
  } catch (error) {
    console.error(`[updater] Modul se nepodařilo načíst: ${error.message}`);
    return;
  }

  autoUpdateClient.autoDownload = true;
  // Aktualizaci nikdy nenecháme vynutit při quit události mimo naši kontrolu aktivity.
  autoUpdateClient.autoInstallOnAppQuit = false;
  publishUpdateStatus({ manualCheckAvailable: true });
  autoUpdateClient.on("update-available", (info) => {
    const version = normalizeUpdateVersion(info?.version) || "neznámá";
    const benefit = version === "neznámá" ? null : normalizeUpdateBenefit(info?.releaseNotes, version);
    if (manualUpdateCheckInFlight) manualUpdateCheckOutcomeObserved = true;
    const sameDownloadedVersion = updateStatus.downloadedVersion === version;
    if (updateStatus.downloadedVersion && !sameDownloadedVersion) {
      updateInstallRequestGeneration += 1;
      installRequestedForVersion = null;
      downloadedUpdatePending = false;
      clearUpdateInstallRetry();
    }
    if (sameDownloadedVersion) {
      publishUpdateStatus({
        benefit: benefit || updateStatus.benefit,
        manualCheckState: "idle",
      });
      if (version !== "neznámá") void notifyAboutAvailableUpdate(version, benefit);
      return;
    }
    console.log(`[updater] Verze ${version} je dostupná; začíná stahování.`);
    publishUpdateStatus({
      availableVersion: version,
      downloadedVersion: null,
      benefit,
      downloading: false,
      downloadPercent: null,
      manualCheckState: "idle",
      installRequested: false,
      installDeferred: false,
    });
    if (version !== "neznámá") void notifyAboutAvailableUpdate(version, benefit);
  });
  autoUpdateClient.on("download-progress", (progress) => {
    publishUpdateStatus({
      downloading: true,
      downloadPercent: normalizeUpdatePercent(progress?.percent),
    });
  });
  autoUpdateClient.on("update-not-available", () => {
    if (manualUpdateCheckInFlight) manualUpdateCheckOutcomeObserved = true;
    if (downloadedUpdatePending) return;
    publishUpdateStatus({
      availableVersion: null,
      downloading: false,
      downloadPercent: null,
      manualCheckState: manualUpdateCheckInFlight ? "current" : "idle",
    });
  });
  autoUpdateClient.on("update-downloaded", (info) => {
    const version = normalizeUpdateVersion(info?.version) || "neznámá";
    const sameDownloadedVersion = updateStatus.downloadedVersion === version;
    const existingBenefit = updateStatus.availableVersion === version
      || updateStatus.downloadedVersion === version
      ? updateStatus.benefit
      : null;
    const benefit = version === "neznámá"
      ? existingBenefit
      : normalizeUpdateBenefit(info?.releaseNotes, version) || existingBenefit;
    console.log(`[updater] Verze ${version} je stažená; čekám na potvrzení instalace.`);
    publishUpdateStatus({
      availableVersion: null,
      downloading: false,
      downloadPercent: null,
      downloadedVersion: version,
      benefit,
      installRequested: sameDownloadedVersion ? updateStatus.installRequested : false,
      installDeferred: sameDownloadedVersion ? updateStatus.installDeferred : false,
      manualCheckState: "idle",
    });
    if (!sameDownloadedVersion) {
      updateInstallRequestGeneration += 1;
      installRequestedForVersion = null;
    }
    downloadedUpdatePending = true;
    if (installRequestedForVersion === version) ensureUpdateInstallRetry();
    else clearUpdateInstallRetry();
  });
  autoUpdateClient.on("error", (error) => {
    console.error(`[updater] Chyba aktualizace: ${error?.message || "neznámá chyba"}`);
    if (updateInstallCommitted) {
      updateInstallCommitted = false;
      downloadedUpdatePending = true;
      isQuitting = false;
      ensureUpdateInstallRetry();
    }
  });

  void checkForApplicationUpdate();
  const checkTimer = setInterval(() => {
    void checkForApplicationUpdate();
  }, UPDATE_CHECK_INTERVAL_MS);
  checkTimer.unref?.();

  try {
    await getReadyTrackingStore();
  } catch (error) {
    // Kontroly a stažení smějí pokračovat, jen bezpečnostní brána restart nepovolí.
    console.error(`[updater] Stav LuTracku se při startu nenačetl: ${error.message}`);
  }
}

// Běžný tok clientId nepředává: auth.cjs si veřejného klienta zaregistruje přes
// registration_endpoint právě zvoleného issueru. Volitelný override zůstává pro
// cílené testy a provozní konfiguraci, ale prázdná hodnota DCR nevypíná.
function resolveAuthClientId(env) {
  const value = env?.LUDONE_OAUTH_CLIENT_ID;
  if (value === undefined || (typeof value === "string" && value.trim().length === 0)) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("Identifikátor klienta OAuth má neplatný typ");
  }
  return value.trim();
}

// 🔴 JEDEN přepínač řídí DVĚ věci najednou, a to schválně: appka žádá scope
// `nahravky:upload` A identitu si vezme z userinfo místo z MCP. Rozdělit je nesmíme —
// upload-only token do MCP nesmí (403), takže scope bez userinfo by nechal e-mail natrvalo
// null, otisk vlastníka prázdný a KAŽDÁ nahrávka by se při odeslání pauzla na
// `session_owner_unknown`. Userinfo i nový scope už byly ověřené naostro 11. 9.; proto je
// nenastavená hodnota produkční default. Přesné "false" zůstává jako řízený vývojový návrat
// ke starému MCP přihlášení, nikdy však nevzniká samo při spuštění packaged .app z Finderu.
function resolveUploadScopeEnabled(env) {
  const value = env?.LUDONE_UPLOAD_SCOPE_ENABLED;
  if (value === undefined || (typeof value === "string" && value.trim().length === 0)) {
    return true;
  }
  if (typeof value !== "string") {
    throw new Error("Přepínač LUDONE_UPLOAD_SCOPE_ENABLED má neplatný typ");
  }
  const normalized = value.trim();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error("Přepínač LUDONE_UPLOAD_SCOPE_ENABLED má neplatnou hodnotu");
}

// Cesta userinfo je pevná součást kontraktu se serverem (potvrzeno serverovou session
// 11. 9. 2026). Leží na originu issueru, takže projde trustedRemoteEndpoint bez úpravy
// allowlisty; když se origin přepne na labs přes LUDONE_ORIGIN, jde userinfo automaticky tam.
function uploadIdentityEndpoint(issuer) {
  return `${issuer}/api/mcp/oauth/userinfo`;
}

function resolveAuthIssuer(env, storedOrigin = "https://app.ludone.cz") {
  const value = env?.LUDONE_ORIGIN ?? storedOrigin;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Adresa přihlášení není nastavená");
  }

  let issuer;
  try {
    issuer = new URL(value);
  } catch {
    throw new Error("Adresa přihlášení není platná");
  }
  if (
    issuer.protocol !== "https:"
    || issuer.username
    || issuer.password
    || issuer.pathname !== "/"
    || issuer.search
    || issuer.hash
  ) {
    throw new Error("Adresa přihlášení musí být čistý HTTPS origin");
  }
  // Seznam bydlí v auth.cjs, protože ho potřebuje i cesta odhlášení. Vlastní kopie tady
  // by se s ní jednoho dne rozešla — přesně jako se rozešel výčet bran ve dvou workflow.
  if (!POVOLENI_HOSTITELE_ISSUERU.includes(issuer.host)) {
    throw new Error("Adresa přihlášení míří na nepovoleného hostitele");
  }
  return issuer.origin;
}

function resolveCurrentAuthIssuer() {
  return resolveAuthIssuer(process.env, authOriginStore.get());
}

function currentAuthContext() {
  const issuer = resolveCurrentAuthIssuer();
  return {
    issuer,
    resource: `${issuer}/api/mcp`,
    scope: resolveUploadScopeEnabled(process.env) ? UPLOAD_SCOPE : "mcp:read",
  };
}

function storedSessionMatchesCurrentAuth(storedSession) {
  return sessionMatchesAuthContext(storedSession, currentAuthContext());
}

function createAuthBeginHandler(createController) {
  return function configureAuthBegin({
    app,
    coordinator,
    env,
    getStoredOrigin,
    isTestRun,
    logger,
    publishAuthorizationUrl,
    safeStorage,
    shell,
  }) {
    // TDD_OPRAVA_AUTH_GENERACE_20260903: pouze nejnovější souběžný pokus smí
    // zveřejnit nebo smazat svou URL. Cancel staršího pokusu může doběhnout později.
    let authorizationUrlGeneration = 0;

    function publishAuthorizationUrlFor(generation, url) {
      if (generation === authorizationUrlGeneration) publishAuthorizationUrl?.(url);
    }

    function writeAuthLog(level, line) {
      try {
        const pending = logger?.[level]?.(line);
        pending?.catch?.(() => {});
      } catch {
        // Selhání diagnostiky nesmí změnit výsledek přihlášení.
      }
    }

    function authErrorClassName(error) {
      try {
        if (!(error instanceof Error)) return typeof error;
        const name = Object.getPrototypeOf(error)?.constructor?.name;
        const isSafeName = typeof name === "string"
          && /^[A-Za-z_$][A-Za-z0-9_$]{0,79}(?:Error|Exception)$/.test(name)
          && !/token|bearer|code|verifier|e-?mail|name|user/i.test(name);
        return isSafeName ? name : "Error";
      } catch {
        return "Error";
      }
    }

    function authErrorMessage(error) {
      try {
        const value = error instanceof Error ? error.message : error;
        return typeof value === "string" ? value : String(value);
      } catch {
        return "Chybovou zprávu se nepodařilo přečíst";
      }
    }

    function authErrorMessageForLog(message) {
      try {
        const normalized = Array.from(String(message), (character) => {
          const codePoint = character.codePointAt(0);
          const isControl = codePoint <= 0x1f
            || (codePoint >= 0x7f && codePoint <= 0x9f)
            || (codePoint >= 0x2028 && codePoint <= 0x202e)
            || (codePoint >= 0x2066 && codePoint <= 0x2069);
          return isControl ? " " : character;
        })
          .join("")
          .replace(/ +/g, " ")
          .trim();
        const containsSensitiveValue = [
          /token/i,
          /\bbearer\b/i,
          /\b(?:pkce[ _-]?)?verifier\b/i,
          /code[_ -]?verifier/i,
          /(?:authorization|authorisation|auth)[_ -]?code/i,
          /autorizační(?:ho)?[ _-]*k[oó]d(?:u)?/i,
          /(?:^|[^A-Za-z0-9_])["']?code["']?\s*[:=]/i,
          /["']?code["']?\s+(?:is|was|je|byl)\b/i,
          /[^\s@]+@[^\s@]+/u,
          /(?:^|[^A-Za-z0-9_])["']?(?:e-?mail|display[_ -]?name|full[_ -]?name|first[_ -]?name|last[_ -]?name|given[_ -]?name|family[_ -]?name|preferred[_ -]?username|username|user[_ -]?name|name|jméno|user)["']?\s*[:=]/i,
          /\b(?:client[_ -]?secret|password|heslo)\b/i,
          /\b[A-Za-z0-9_-]{32,}\b/,
        ].some((pattern) => pattern.test(normalized));
        if (containsSensitiveValue) return "[citlivý obsah skryt]";
        return normalized.length > 500 ? `${normalized.slice(0, 500)}…` : normalized;
      } catch {
        return "[zprávu se nepodařilo bezpečně přečíst]";
      }
    }

    return async function beginAuth({ signal } = {}) {
      const publicationGeneration = authorizationUrlGeneration + 1;
      authorizationUrlGeneration = publicationGeneration;
      // První pokus začíná nad procesním `null`; retry navíc synchronně smaže URL
      // předchozího pokusu ještě před asynchronním `controller.start()`.
      if (publicationGeneration > 1) publishAuthorizationUrlFor(publicationGeneration, null);
      if (isTestRun && app?.isPackaged !== true) {
        return {
          ok: true,
          user: { name: "Testovací uživatel", email: "test@ludone.cz" },
        };
      }

      try {
        const issuer = resolveAuthIssuer(env, getStoredOrigin?.());
        const clientId = resolveAuthClientId(env);

        writeAuthLog("log", "[auth] Přihlášení zahájeno");
        const controllerOptions = {
          issuer,
          app,
          coordinator,
          safeStorage,
          shell,
        };
        if (clientId !== undefined) controllerOptions.clientId = clientId;
        // Scope a identityEndpoint jdou spolu, nebo vůbec — viz komentář u resolveUploadScopeEnabled.
        if (resolveUploadScopeEnabled(env)) {
          controllerOptions.scope = UPLOAD_SCOPE;
          controllerOptions.identityEndpoint = uploadIdentityEndpoint(issuer);
        }
        const controller = createController(controllerOptions);
        const attempt = await controller.start();
        // Čekací obrazovka potřebuje URL, dokud pokus běží — když se prohlížeč neotevře,
        // je to jediná cesta uživatele dál. Po skončení pokusu MUSÍ zmizet: stará URL
        // už nikam nevede a otevřít ji podruhé znamená přihlášení, které nikdo nečeká.
        publishAuthorizationUrlFor(publicationGeneration, attempt.authorizationUrl ?? null);
        const cancel = () => attempt.cancel();
        if (signal?.aborted) {
          cancel();
        } else {
          signal?.addEventListener?.("abort", cancel, { once: true });
        }

        try {
          const result = await attempt.result;
          const rawName = result?.user?.name;
          const rawEmail = result?.user?.email;
          const name = typeof rawName === "string" && rawName.length > 0 ? rawName : null;
          const email = typeof rawEmail === "string" && rawEmail.length > 0 ? rawEmail : null;
          writeAuthLog("log", "[auth] Přihlášení dokončeno úspěšně");
          return { ok: true, user: { name, email } };
        } finally {
          signal?.removeEventListener?.("abort", cancel);
          publishAuthorizationUrlFor(publicationGeneration, null);
        }
      } catch (error) {
        const message = authErrorMessage(error);
        let duvod = "neznama";
        if (/časovém limitu/i.test(message)) {
          duvod = "vyprselo";
        } else if (/access_denied|Chybí autorizační kód|zrušeno/i.test(message)) {
          duvod = "odmitnuto";
        } else if (/Bezpečné úložiště|cílové úložiště/i.test(message)) {
          duvod = "uloziste";
        } else if (
          // 🔴 Klasifikuje se podle VĚT, které sami házíme, ne podle volného podřetězce.
          // Dřív tu stálo i holé `clientId`, a to je natolik volné, že se do „konfigurace"
          // trefila i programátorská chyba `ReferenceError: resolveAuthClientId is not
          // defined` — uživatel by dostal „doplní správce" u vady, kterou žádný správce
          // neopraví. Chyba, kterou neumíme zařadit, musí zůstat „neznama".
          /Adresa přihlášení|HTTPS origin|Identifikátor klienta OAuth|OAuth issuer|MCP resource|MCP scopy|Chybí Electron/i.test(message)
        ) {
          duvod = "konfigurace";
        } else if (error instanceof TypeError || /fetch failed|net::ERR_|ENOTFOUND|ECONNREFUSED/i.test(message)) {
          duvod = "bez-site";
        }
        const response = { ok: false, duvod };
        const detail = duvod === "neznama"
          ? `; ${authErrorClassName(error)}: ${authErrorMessageForLog(message)}`
          : "";
        writeAuthLog("warn", `[auth] Přihlášení skončilo: ${JSON.stringify(response)}${detail}`);
        return response;
      }
    };
  };
}

const authSessionCoordinator = createAuthSessionCoordinator();
// Drží se jen po dobu běžícího pokusu; `beginAuth` ji sám nuluje ve svém finally.
let pendingAuthorizationUrl = null;

function verifiedPendingAuthorizationUrl() {
  if (authAttemptsInFlight < 1 || typeof pendingAuthorizationUrl !== "string") return null;
  try {
    const url = new URL(pendingAuthorizationUrl);
    if (
      url.protocol !== "https:"
      || url.username
      || url.password
      || url.origin !== resolveCurrentAuthIssuer()
    ) return null;
    return pendingAuthorizationUrl;
  } catch {
    return null;
  }
}

function copyPendingAuthorizationUrl() {
  const authorizationUrl = verifiedPendingAuthorizationUrl();
  if (authorizationUrl === null) return false;
  try {
    clipboard.writeText(authorizationUrl);
    return true;
  } catch {
    // URL obsahuje OAuth state a PKCE challenge; chyba ani obsah nesmějí do logu.
    return false;
  }
}

const beginAuth = createAuthBeginHandler(createAuthController)({
  app,
  coordinator: authSessionCoordinator,
  env: process.env,
  getStoredOrigin: () => authOriginStore.get(),
  isTestRun: IS_TEST_RUN,
  logger: console,
  publishAuthorizationUrl: (url) => {
    pendingAuthorizationUrl = typeof url === "string" && url.length > 0 ? url : null;
  },
  safeStorage,
  shell,
});

async function readStoredAuthSession() {
  const generation = authSessionGeneration;
  if (authLogoutsInFlight > 0) return null;

  // Prázdný profil nemá identitu k dešifrování; Keychain oslovujeme až po načtení blobu.
  let encrypted;
  try {
    encrypted = await fs.promises.readFile(tokenSessionFilePath(app));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error("Uloženou identitu se nepodařilo načíst");
  }

  let encryptionAvailable;
  try {
    encryptionAvailable = safeStorage?.isEncryptionAvailable?.() === true;
  } catch {
    throw new Error("Bezpečné úložiště identity není dostupné");
  }
  if (!encryptionAvailable) {
    throw new Error("Bezpečné úložiště identity není dostupné");
  }

  let storedSession;
  try {
    const sessionValue = safeStorage.decryptString(encrypted);
    storedSession = JSON.parse(sessionValue);
  } catch {
    throw new Error("Uloženou identitu se nepodařilo přečíst");
  }
  if (!storedSession || typeof storedSession !== "object" || Array.isArray(storedSession)) {
    throw new Error("Uložená session identity má neplatný formát");
  }
  const hasAccessToken = typeof storedSession.accessToken === "string"
    && storedSession.accessToken.length > 0;
  const hasRefreshToken = typeof storedSession.refreshToken === "string"
    && storedSession.refreshToken.length > 0;
  const hasRequiredMetadata = [
    storedSession.clientId,
    storedSession.resource,
    storedSession.scope,
  ].every((value) => typeof value === "string" && value.length > 0);
  let hasValidIssuer = false;
  try {
    const issuer = new URL(storedSession.issuer);
    hasValidIssuer = issuer.protocol === "https:"
      && issuer.username === ""
      && issuer.password === ""
      && issuer.pathname === "/"
      && issuer.search === ""
      && issuer.hash === ""
      && storedSession.issuer === issuer.origin;
  } catch {
    hasValidIssuer = false;
  }
  if (
    authLogoutsInFlight > 0
    || generation !== authSessionGeneration
  ) {
    return null;
  }
  if (
    storedSession.v !== 1
    || !hasRequiredMetadata
    || !hasValidIssuer
  ) {
    throw new Error("Uložená session identity má neplatný formát");
  }
  if (!hasAccessToken && !hasRefreshToken) {
    return null;
  }
  return storedSession;
}

async function hasStoredAuthSession() {
  try {
    const storedSession = await readStoredAuthSession();
    return storedSessionMatchesCurrentAuth(storedSession);
  } catch {
    return false;
  }
}

// Přítomnost šifrované relace není doklad platnosti; stejnou podmínku používá UI
// i odesílání, a to i po pokusu o obnovu.
function storedAuthSessionState(storedSession) {
  if (!storedSessionMatchesCurrentAuth(storedSession)) return "none";
  return typeof storedSession.accessToken === "string"
    && storedSession.accessToken.trim().length > 0
    && Number.isFinite(storedSession.accessExpiresAt)
    && storedSession.accessExpiresAt > Date.now()
    ? "valid"
    : "expired";
}

async function readStoredAuthSessionState() {
  try {
    return storedAuthSessionState(await readUsableAuthSession());
  } catch {
    return "none";
  }
}

async function readUsableAuthSession() {
  const generation = authSessionGeneration;
  const storedSession = await readStoredAuthSession();
  if (storedAuthSessionState(storedSession) !== "expired"
    || typeof storedSession.refreshToken !== "string"
    || !storedSession.refreshToken.trim()
    || !Number.isFinite(storedSession.accessExpiresAt)
    || storedSession.accessExpiresAt > Date.now()) return storedSession;
  const refreshedSession = await refreshStoredAuthSession({ app, safeStorage, storedSession });
  // Odhlášení může přijít během HTTP nebo fsync. Starý čtenář pak nesmí vydat token.
  if (authLogoutsInFlight > 0 || generation !== authSessionGeneration) return null;
  // Neúspěšná obnova vrací PŮVODNÍ relaci, ne null: stav tím zůstane "expired"
  // (ne "none") a uložené tokeny přežijí pro pozdější pokus, až se vrátí síť.
  return refreshedSession ?? storedSession;
}

async function hasStableStoredAuthSession(readSession = hasStoredAuthSession) {
  for (;;) {
    const transition = authSessionTransitionPromise;
    if (transition !== null) {
      await transition;
      continue;
    }
    const generation = authSessionGeneration;
    const result = await readSession();
    if (
      authSessionTransitionPromise !== null
      || generation !== authSessionGeneration
    ) continue;
    return result;
  }
}

function normalizedIdentityPart(value) {
  if (typeof value !== "string") return "";
  const normalized = value.trim();
  return /^(?:undefined|null)$/iu.test(normalized) ? "" : normalized;
}

async function readStoredAuthIdentity() {
  if (authAttemptsInFlight > 0) {
    throw new Error("Identitu právě ověřuje probíhající přihlášení");
  }
  const storedSession = await readStoredAuthSession();
  if (storedSession === null) return null;
  if (authAttemptsInFlight > 0) {
    throw new Error("Identitu právě ověřuje probíhající přihlášení");
  }

  if (!storedSessionMatchesCurrentAuth(storedSession)) return null;

  const name = normalizedIdentityPart(storedSession.identity?.name);
  const email = normalizedIdentityPart(storedSession.identity?.email);
  if (!/^[^\s@]+@[^\s@]+$/u.test(email)) {
    throw new Error("Uložená session neobsahuje ověřitelnou identitu");
  }

  // IPC projekce je záměrně nový objekt se dvěma poli. Session, tokeny ani interní ID
  // se do rendereru Nastavení nesmějí dostat ani omylem přes spread.
  return { name: name || null, email };
}

handleValidated(AUTH_SESSION_STATUS_CHANNEL, ["panel"], async (_event, ...extraPayload) => {
  requireNoPayload(AUTH_SESSION_STATUS_CHANNEL, extraPayload);
  return (await hasStableStoredAuthSession()) === true;
});

handleValidated("auth:session-state", ["panel", "settings"], async (_event, ...extraPayload) => {
  requireNoPayload("auth:session-state", extraPayload);
  return hasStableStoredAuthSession(readStoredAuthSessionState);
});

handleValidated("auth:identity", ["panel", "settings"], () => {
  // Vizuální E2E nikdy nesmí číst přihlášení hostitelského Macu. Ostatní testy
  // i produkční běh dál používají stejné ověření uložené identity.
  if (IS_TEST_RUN && process.env.LUDONE_DESIGN_E2E === "1") return null;
  return readStoredAuthIdentity();
});

handleValidated("upload-companies:default", ["panel", "settings"], async (event, ...extraPayload) => {
  requireNoPayload("upload-companies:default", extraPayload);
  const generation = authSessionGeneration;
  const selectionEpoch = uploadCompanySelectionEpoch;
  const guard = uploadCompanyGuard(event, generation, selectionEpoch);
  if (!guard()) return { companyId: null, pending: true };
  const storedSession = await readStoredAuthSession();
  requireTrustedSender(event, ["panel", "settings"]);
  const email = normalizedIdentityPart(storedSession?.identity?.email);
  if (!guard() || !storedSessionMatchesCurrentAuth(storedSession) || storedSession.scope !== UPLOAD_SCOPE
    || !/^[^\s@]+@[^\s@]+$/u.test(email)) {
    return { companyId: null, pending: true };
  }
  const companyId = typeof storedSession.companyTabidooId === "string" && COMPANY_ID_PATTERN.test(storedSession.companyTabidooId)
    ? storedSession.companyTabidooId : null;
  const identity = companyIdentity(storedSession);
  let identityBinding = null;
  if (identity) {
    if (uploadCompanyIdentityBinding?.issuer !== identity.issuer || uploadCompanyIdentityBinding?.subject !== identity.subject) {
      uploadCompanyIdentityBinding = { ...identity, value: randomUUID() };
    }
    identityBinding = uploadCompanyIdentityBinding.value;
  }
  return { companyId, ...(companyId && validCompanyName(storedSession.companyTabidooName)
    ? { companyName: storedSession.companyTabidooName } : {}), ...(identityBinding ? { identityBinding } : {}) };
});

handleValidated("upload-companies:list", ["settings", "panel"], (event, ...extraPayload) => {
  requireNoPayload("upload-companies:list", extraPayload);
  const generation = authSessionGeneration;
  const selectionEpoch = uploadCompanySelectionEpoch;
  return getUploadCompanySelectionController().load({
    requesterKey: uploadCompanyRequester(event),
    guard: uploadCompanyGuard(event, generation, selectionEpoch, ["settings", "panel"]),
  });
});

handleValidated("upload-companies:select", ["panel", "settings"],
  async (event, offerToken, companyId, ...extraPayload) => {
    if (extraPayload.length > 0 || typeof offerToken !== "string"
      || !OFFER_TOKEN_PATTERN.test(offerToken) || typeof companyId !== "string"
      || !COMPANY_ID_PATTERN.test(companyId)) {
      throw new TypeError("Výběr firmy přijímá právě platný token nabídky a GUID firmy");
    }
    const generation = authSessionGeneration;
    const selectionEpoch = uploadCompanySelectionEpoch;
    const result = await getUploadCompanySelectionController().select({
      requesterKey: uploadCompanyRequester(event),
      offerToken,
      companyId,
      guard: uploadCompanyGuard(event, generation, selectionEpoch),
    });
    uploadCompanyGeneration += 1;
    invalidateUploadCompanySelection();
    return result;
  });

handleValidated("auth:origin", ["panel", "settings"], (_event, ...extraPayload) => {
  requireNoPayload("auth:origin", extraPayload);
  return resolveCurrentAuthIssuer();
});

function requireIdleAuthOriginChange({ allowSignedIn = false } = {}) {
  if (hasLiveRecording()) {
    throw new Error("Prostředí nelze změnit během nahrávání");
  }
  if (trackingWorkBlocksQuit()) {
    throw new Error("Prostředí nelze změnit, dokud běží LuTrack");
  }
  if (hasRecordingExportInFlight()) {
    throw new Error("Prostředí nelze změnit během handover exportu");
  }
  if (outboundQueueSendsInFlight > 0) {
    throw new Error("Prostředí nelze změnit během odesílání fronty");
  }
  if (
    authAttemptsInFlight > 0
    || authLogoutsInFlight > 0
    || (!allowSignedIn && appState.signedIn)
  ) {
    throw new Error("Před změnou prostředí je nutné dokončit přihlášení a odhlásit tento Mac");
  }
}

handleValidated("auth:set-origin", ["panel", "settings"], async (_event, authOrigin, ...extraPayload) => {
  requireAuthOriginPayload("auth:set-origin", authOrigin, extraPayload);
  if (authOriginChangeInFlight) {
    throw new Error("Změna prostředí už probíhá");
  }
  authOriginChangeInFlight = true;
  try {
    requireIdleAuthOriginChange();
    cancelRecordingCopyOperations("environment-change");

    // Renderer vždy nejdřív volá auth:logout. Tahle kontrola drží stejné pořadí i
    // proti přímému invoke z okna Nastavení a nepolyká poškozenou session jako
    // hasStoredAuthSession(), protože ani nečitelný token nesmí přetéct mezi originy.
    const sessionGeneration = authSessionGeneration;
    const storedSession = await readStoredAuthSession();
    if (sessionGeneration !== authSessionGeneration) {
      throw new Error("Během změny prostředí se změnil stav odhlášení");
    }
    if (storedSession !== null) {
      throw new Error("Před změnou prostředí je nutné odhlásit uloženou session");
    }
    requireIdleAuthOriginChange();

    await authOriginStore.set(authOrigin);
    authSessionGeneration += 1;
    invalidateRecordingVerifier();
    invalidateUploadCompanySelection();
    return resolveCurrentAuthIssuer();
  } finally {
    authOriginChangeInFlight = false;
  }
});

handleValidated("diagnostics:get", ["panel", "settings"], async (_event, ...extraPayload) => {
  requireNoPayload("diagnostics:get", extraPayload);
  try {
    return await createCurrentDiagnosticsSnapshot();
  } catch {
    // Import i systémová chyba mohou nést lokální cestu. Renderer dostane jen
    // nepřítomná data a sám je zobrazí jako neznámý stav.
    console.error("[diagnostics] Stav diagnostiky není dostupný.");
    return null;
  }
});

handleValidated("diagnostics:export", ["panel", "settings"], async (_event, ...extraPayload) => {
  requireNoPayload("diagnostics:export", extraPayload);
  try {
    return await exportCurrentDiagnostics();
  } catch {
    // Renderer nedostane error.message: systémová chyba může obsahovat domovskou cestu.
    console.error("[diagnostics] Export se nepodařilo uložit.");
    return { ok: false, fileName: null };
  }
});

handleValidated("auth:pending-url", ["panel"], () => pendingAuthorizationUrl);

handleValidated(AUTH_COPY_PENDING_URL_CHANNEL, ["panel"], (_event, ...extraPayload) => {
  requireNoPayload(AUTH_COPY_PENDING_URL_CHANNEL, extraPayload);
  return copyPendingAuthorizationUrl();
});

handleValidated("auth:begin", ["panel"], async () => {
  if (authOriginChangeInFlight) {
    throw new Error("Přihlášení nelze zahájit během změny prostředí");
  }
  const attempt = new AbortController();
  activeAuthAttempts.add(attempt);
  authAttemptsInFlight += 1;
  let result;
  try {
    result = await beginAuth({ signal: attempt.signal });
  } finally {
    authAttemptsInFlight -= 1;
    activeAuthAttempts.delete(attempt);
  }
  if (result?.ok === true) {
    cancelRecordingCopyOperations("identity-transition");
    authSessionGeneration += 1;
    invalidateRecordingVerifier();
    invalidateUploadCompanySelection();
    appState.acceptRendererSignIn = true;
    appState.signedIn = true;
    refreshTray();
    void waitForOutboundQueueRecovery().then(() => pumpOutboundQueue());
  }
  return result;
});

handleValidated(AUTH_CANCEL_CHANNEL, ["panel"], () => {
  const cancelled = activeAuthAttempts.size;
  for (const attempt of activeAuthAttempts) attempt.abort();
  return { ok: true, cancelled };
});

const { createLogoutController } = require("./auth.cjs");
const logoutAuthController = createLogoutController({
  app,
  coordinator: authSessionCoordinator,
  safeStorage,
  logger: console,
});

function blockedAuthLogoutResult() {
  if (hasLiveRecording()) {
    return {
      signedOutLocally: false,
      serverRevoked: false,
      reason: "recording-active",
    };
  }
  if (trackingWorkBlocksQuit()) {
    return {
      signedOutLocally: false,
      serverRevoked: false,
      reason: "tracking-active",
    };
  }
  if (hasRecordingExportInFlight()) {
    return {
      signedOutLocally: false,
      serverRevoked: false,
      reason: "recording-export-active",
    };
  }
  return null;
}

async function executeAuthLogout() {
  const blocked = blockedAuthLogoutResult();
  if (blocked !== null) return blocked;
  cancelRecordingCopyOperations("logout");
  authSessionGeneration += 1;
  invalidateRecordingVerifier();
  invalidateUploadCompanySelection();
  authLogoutsInFlight += 1;
  try {
    const result = await logoutAuthController.logout();
    if (result.signedOutLocally) {
      try {
        // Hlavní proces po B3 stav lišty NENASTAVUJE, jen mění fakt a nechá ho odvodit.
        // Kdyby se tu ikona přepsala natvrdo, přebila by běžící nahrávku a lišta by
        // tvrdila „odhlášeno" nad session, která pořád píše na disk.
        appState.acceptRendererSignIn = false;
        appState.signedIn = false;
        refreshTray();
      } catch (error) {
        try {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[auth] Stav ikony po odhlášení se nepodařilo změnit: ${message}`);
        } catch {
          // Diagnostika stavu ikony nesmí změnit hodnotový výsledek odhlášení.
        }
      }
    }
    return result;
  } finally {
    authLogoutsInFlight -= 1;
  }
}

function authOriginSwitchResponse(logoutResult, origin) {
  return {
    signedOutLocally: logoutResult?.signedOutLocally === true,
    serverRevoked: logoutResult?.serverRevoked === true,
    reason: typeof logoutResult?.reason === "string" ? logoutResult.reason : null,
    origin,
  };
}

handleValidated("auth:switch-origin", ["panel", "settings"], async (_event, authOrigin, ...extraPayload) => {
  requireAuthOriginPayload("auth:switch-origin", authOrigin, extraPayload);
  if (authOriginChangeInFlight) {
    throw new Error("Změna prostředí už probíhá");
  }
  const blocked = blockedAuthLogoutResult();
  if (blocked !== null) return authOriginSwitchResponse(blocked, resolveCurrentAuthIssuer());
  requireIdleAuthOriginChange({ allowSignedIn: true });
  cancelRecordingCopyOperations("environment-change");

  return runAuthSessionTransition(async () => {
    authOriginChangeInFlight = true;
    try {
      const logoutResult = await executeAuthLogout();
      if (logoutResult?.signedOutLocally !== true) {
        return authOriginSwitchResponse(logoutResult, resolveCurrentAuthIssuer());
      }

      try {
        requireIdleAuthOriginChange();
        const generation = authSessionGeneration;
        const storedSession = await readStoredAuthSession();
        if (generation !== authSessionGeneration) {
          throw new Error("Během změny prostředí se změnil stav odhlášení");
        }
        if (storedSession !== null) {
          throw new Error("Odhlášení neodstranilo uloženou session");
        }
        await authOriginStore.set(authOrigin);
        return authOriginSwitchResponse(logoutResult, resolveCurrentAuthIssuer());
      } catch {
        console.error("[auth] Tento Mac je odhlášený, ale prostředí se nepodařilo změnit.");
        return authOriginSwitchResponse(logoutResult, null);
      }
    } finally {
      authOriginChangeInFlight = false;
    }
  });
});

handleValidated("auth:logout", ["panel", "settings"], async (_event, ...extraPayload) => {
  requireNoPayload("auth:logout", extraPayload);
  if (authOriginChangeInFlight) {
    return {
      signedOutLocally: false,
      serverRevoked: false,
      reason: "environment-change-active",
    };
  }
  // Není rozhodnuto, zda má odhlášení aktivní agendy samo ukončovat. Do té doby
  // je bezpečný výchozí stav akci odmítnout: nahrávka nezůstane běžet pod
  // odhlášenou ikonou a minuty LuTracku nepřejdou na další účet.
  const blocked = blockedAuthLogoutResult();
  if (blocked !== null) return blocked;
  return runAuthSessionTransition(executeAuthLogout);
});

const getPermissionStatus = createPermissionStatusHandler({ systemPreferences });
handleValidated("permission:status", ["panel"], (_event, permission, ...extraPayload) => {
  if (extraPayload.length > 0) {
    throw new TypeError("Kanál stavu oprávnění přijímá právě jedno oprávnění");
  }
  return getPermissionStatus(permission);
});

const requestPermission = createPermissionRequestHandler({ systemPreferences, shell });
handleValidated("permission:request", ["panel"], async (_event, permission) => {
  permissionPromptsInFlight += 1;
  try {
    return await requestPermission(permission);
  } finally {
    permissionPromptsInFlight -= 1;
    // Po zavření systémového dialogu nemusí panel dostat fokus zpátky sám.
    if (!IS_TEST_RUN && panelWindow && !panelWindow.isDestroyed()) {
      if (!panelWindow.isVisible()) panelWindow.show();
      panelWindow.focus();
    }
  }
});

// Snímek pouze vlastního důvěryhodného okna v nezabaleném izolovaném E2E.
handleValidated("test:capture-window", ["panel", "settings"], async (event, ...extraPayload) => {
  requireNoPayload("test:capture-window", extraPayload);
  if (app.isPackaged || !IS_TEST_RUN || process.env.LUDONE_DESIGN_E2E !== "1") return null;
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed()) return null;
  window.show();
  const image = await event.sender.capturePage();
  return image.toDataURL();
});

handleValidated("test:quit", ["panel"], (event) => {
  requireTrustedRecordingSender(event);
  if (!IS_TEST_RUN) return { allowed: false };
  setImmediate(() => app.quit());
  return { allowed: true };
});

// ⚠️ POJISTKA, NE OPRAVA VADY. Renderer dnes žádné `window.open`, `target="_blank"` ani
// `<webview>` nemá a IPC by takový pokus stejně odmítlo — z rendereru se sem tedy nedá
// dostat. `specs/E3-vady-a-identita.md` (krok 4) tuhle plošnou pojistku přesto předepisuje
// a je levná: brána má stát dřív, než vznikne důvod ji potřebovat. Až do rendereru přibude
// první odkaz nebo vložený obsah, platí sama od sebe.
app.on("web-contents-created", (_event, contents) => {
  contents.on("will-navigate", (event, url) => {
    // Vlastní dokumenty se načítají programově (loadFile/loadURL) a ty `will-navigate`
    // nespouštějí. Co sem dojde, iniciovala stránka — a ven z aplikace nesmí.
    if (!isTrustedAppUrl(url) && url !== TRAY_SPACE_WARNING_URL) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    // Nové okno Electronu by zdědilo preload i oprávnění svého otvírače. Neotvíráme ho
    // nikdy; běžný https odkaz patří do systémového prohlížeče, tedy mimo dosah aplikace.
    if (isExternalHttpsUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-attach-webview", (event) => {
    // <webview> je celý druhý renderer s vlastními oprávněními. Aplikace žádný nemá.
    event.preventDefault();
  });
});

app.on("second-instance", () => {
  showPanel();
});

app.whenReady().then(async () => {
  // 🔴 Bez téhle pojistky rozjede start i instance, která zámek NEZÍSKALA. `app.quit()` výš
  // je asynchronní ŽÁDOST o ukončení, ne okamžitý konec — druhá instance proto stihne projet
  // obnovu fronty i pumpu. A dvě instance nad jedním úložištěm tokenů si obnovou vzájemně
  // zneplatní přihlášení: obě přečtou tentýž refresh token, obě zavolají obnovu a rotace
  // zneplatní ten poražený. Zámky obnovy jsou totiž jen proměnné v paměti procesu, přes
  // procesy neplatí nic.
  //
  // ⚠️ OPRAVA TÉHOŽ DNE: na tomhle místě stálo „Změřeno naostro 11. 9. 2026: server z toho
  // viděl 10× `GET /uploads/firmy → 401`". **To neplatí a je to odvoláno.** Souběh dvou
  // instancí nebyl nikdy pozorován — `pgrep -f` tehdy chytal i můj vlastní shell skript,
  // který má tuhle cestu v příkazové řádce jako obyčejný text.
  //
  // Co platí: vada popsaná výš je skutečná a je doložená ČTENÍM KÓDU, ne pozorováním, a
  // pojistka je proto správná. Co neplatí: její spojení s tehdejšími 401. Příčina těch 401
  // je k 11. 9. 2026 NEZNÁMÁ (server mezitím změřil, že jejich 401 znamená `invalid_client`,
  // tedy neznámé `client_id`, nikoli obsazený refresh token).
  //
  // 🔴 Nechávám to tu napsané schválně: ten odvolaný závěr už jednou posloužil jako „důkaz"
  // tomu, kdo si ho přečetl právě v tomhle komentáři. Nedoložená domněnka zapsaná do kódu
  // se začne chovat jako fakt — a hůř než v chatu, protože v kódu vypadá prověřeně.
  if (!gotSingleInstanceLock) return;
  try {
    const dockVisibleAtStartup = dockVisibilityStore.get();
    if (dockVisibleAtStartup) {
      await queueDockVisibility(true);
    } else {
      // hide() je synchronní. Nevkládáme před vytvoření panelu zbytečný mikroúkol;
      // show() je naopak Promise a výš se na něj kvůli pořadí čeká.
      void applyDockVisibility(false);
    }
  } catch (error) {
    // Selhání nativního Dock API nesmí připravit uživatele i o ikonu v liště.
    console.error(`[settings] Viditelnost Docku se při startu nepodařila uplatnit: ${error.message}`);
  }
  registerAppProtocol();
  installMediaHandlers();
  tray = new Tray(osaTrayImage(trayState));
  nativeTheme.on("updated", refreshTray);
  tray.on("click", togglePanel);
  tray.on("right-click", showTrayContextMenu);
  registerGlobalShortcuts();
  scheduleTrayVisibilityCheck();
  refreshTray();
  const panelStartup = createPanelWindow();
  // Otevřený panel nesmí po změně rozlišení, pracovního prostoru ani monitoru
  // zůstat přes okraj. positionPanel zároveň znovu uplatní uloženou výšku obsahu.
  screen.on("display-metrics-changed", positionPanel);
  const retentionResult = await applyOutboundQueueRetention(panelStartup);
  // Retence právě načetla autoritativní persistovanou frontu a případně ji atomicky
  // zúžila. Její výsledný snapshot proto můžeme ukázat bez další store operace, která
  // by obešla bariéru obnovy osiřelých nahrávek.
  updateOutboundQueueTrayFact(retentionResult.keptItems);
  markOutboundQueueRetentionReady();
  retentionTimer = setInterval(scheduleRuntimeRetention, 60 * 60 * 1000);
  retentionTimer.unref();
  void recoverOutboundRecordings()
    .catch(() => {
      console.error("[queue] Obnova nahrávek neočekávaně selhala; start pokračuje.");
    })
    .finally(markOutboundQueueRecoveryReady)
    .then(async () => {
      await pumpOutboundQueue();
      await refreshOutboundQueueRetrySchedule();
    });
  await initializeAutoUpdates();
  const hardStop = Number.parseInt(process.env.LUDONE_E2E_HARD_STOP_MS || "", 10);
  if (IS_TEST_RUN && Number.isFinite(hardStop) && hardStop > 0) {
    setTimeout(() => {
      console.error(`[test] Bezpečnostní ukončení po ${hardStop} ms.`);
      app.quit();
    }, hardStop);
  }
});

app.on("activate", () => {
  if (!panelWindow || panelWindow.isDestroyed()) {
    createPanelWindow();
  } else {
    showPanel();
  }
});

app.on("before-quit", (event) => {
  cancelRecordingCopyOperations("quit");
  if (detailCloseGuard?.dirty) {
    event.preventDefault();
    void detailCloseGuard.request(() => app.quit());
    return;
  }
  clearInterval(retentionTimer);
  outboundQueueScheduler?.stop();
  clearTimeout(trayVisibilityTimer);
  trayVisibilityTimer = undefined;
  stopTrayTitleUpdates();
  // Jediná brána platí pro menu, Cmd+Q, Dock i systémové ukončení. Při druhém
  // before-quit po našem vlastním app.quit() už Electron nezastavujeme.
  if (isQuitting || deferredQuitRequest?.committed) return;
  if (deferredQuitRequest?.userConfirmationRequired) {
    event.preventDefault();
    if (recordingExportFailureNeedsPanelConfirmation()) return;
    commitDeferredQuit({
      forced: true,
      reason: "Uživatel po zobrazení chyby ukončení výslovně zopakoval",
    });
    return;
  }
  if (!recordingInterruptionIsBlocked() && !trackingWorkBlocksQuit()) {
    isQuitting = true;
    return;
  }

  event.preventDefault();
  beginDeferredQuit();
});

app.on("will-quit", stopTrayTitleUpdates);
// Globální zkratky drží systém, ne aplikace. Bez uvolnění by je LuDone po ukončení
// zabíral dál a další spuštění by je už nezískalo — z „funguje" by se stalo
// „fungovalo jednou po restartu".
app.on("will-quit", () => {
  try {
    globalShortcut.unregisterAll();
  } catch (error) {
    console.error(`[tray] Zkratky se nepodařilo uvolnit: ${error.message}`);
  }
  prijateZkratky.clear();
});

app.on("window-all-closed", () => {
  // Menu-bar aplikace zůstává aktivní, dokud ji uživatel výslovně neukončí.
});

// Historický kontrakt zůstává dostupný čtecím nástrojům; runtime používá F Osa.
module.exports = { deriveTrayState, trayImage, TRAY_LABELS };
