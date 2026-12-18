import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`Funkce ${name} nebyla nalezena`);

  const openingBrace = source.indexOf("{", start);
  let depth = 0;
  for (let index = openingBrace; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`Funkce ${name} nemá uzavřené tělo`);
}

const mainSource = readFileSync(new URL("../electron/main.cjs", import.meta.url), "utf8");
const reportedFactKeys = Function(
  `"use strict"; ${/const REPORTED_FACT_KEYS = \[[^\]]*\];/.exec(mainSource)[0]}; return REPORTED_FACT_KEYS;`,
)();
const distRoot = path.resolve(fileURLToPath(new URL("../dist", import.meta.url)));
const trustedUrl = pathToFileURL(path.join(distRoot, "index.html")).toString();
const traySpaceWarningUrl = "ludone://tray-warning/index.html#tray-space-warning";
const createGuard = Function(
  "path",
  "fileURLToPath",
  "DIST_ROOT",
  `"use strict";
  ${functionSource(mainSource, "isTrustedAppUrl")}
  ${functionSource(mainSource, "isTrustedWebContents")}
  ${functionSource(mainSource, "isTrustedRecordingSender")}
  return isTrustedRecordingSender;`,
);
const isTrustedRecordingSender = createGuard(path, fileURLToPath, distRoot);

const createPermissionGuard = Function(
  "path",
  "fileURLToPath",
  "DIST_ROOT",
  "TRAY_SPACE_WARNING_URL",
  `"use strict";
  let panelWindow;
  let settingsWindow;
  let traySpaceWarningWindow;
  ${functionSource(mainSource, "isTrustedAppUrl")}
  ${functionSource(mainSource, "isTrustedWebContents")}
  ${functionSource(mainSource, "isTrustedRecordingSender")}
  ${functionSource(mainSource, "trustedSenderKind")}
  ${functionSource(mainSource, "requireTrustedSender")}
  ${functionSource(mainSource, "isAllowedMediaPermission")}
  return {
    isAllowedMediaPermission,
    requireTrustedSender,
    setWindows(panel, settings, traySpaceWarning) {
      panelWindow = panel;
      settingsWindow = settings;
      traySpaceWarningWindow = traySpaceWarning;
    },
  };`,
);
const permissionGuard = createPermissionGuard(
  path,
  fileURLToPath,
  distRoot,
  traySpaceWarningUrl,
);

function createWebContents(url = trustedUrl, destroyed = false) {
  const mainFrame = {};
  return {
    mainFrame,
    isDestroyed: () => destroyed,
    getURL: () => url,
  };
}

describe("ochrana odesílatele nahrávacího IPC", () => {
  it("povolí očekávané okno a jeho hlavní rám", () => {
    const expected = createWebContents();
    expect(isTrustedRecordingSender(
      { sender: expected, senderFrame: expected.mainFrame },
      expected,
    )).toBe(true);
  });

  it("odmítne jiné webContents", () => {
    const expected = createWebContents();
    const foreign = createWebContents();
    expect(isTrustedRecordingSender(
      { sender: foreign, senderFrame: foreign.mainFrame },
      expected,
    )).toBe(false);
  });

  it("odmítne iframe očekávaného okna", () => {
    const expected = createWebContents();
    expect(isTrustedRecordingSender(
      { sender: expected, senderFrame: {} },
      expected,
    )).toBe(false);
  });

  it("odmítne chybějící senderFrame", () => {
    const expected = createWebContents();
    expect(isTrustedRecordingSender(
      { sender: expected },
      expected,
    )).toBe(false);
  });

  it("odmítne senderFrame s hodnotou null", () => {
    const expected = createWebContents();
    expect(isTrustedRecordingSender(
      { sender: expected, senderFrame: null },
      expected,
    )).toBe(false);
  });

  it("odmítne zničené webContents bez výjimky", () => {
    const destroyed = createWebContents(trustedUrl, true);
    expect(() => isTrustedRecordingSender(
      { sender: destroyed, senderFrame: destroyed.mainFrame },
      destroyed,
    )).not.toThrow();
    expect(isTrustedRecordingSender(
      { sender: destroyed, senderFrame: destroyed.mainFrame },
      destroyed,
    )).toBe(false);
  });

  it("odmítne souborovou URL, která jen začíná povolenou cestou", () => {
    const malicious = createWebContents(`${trustedUrl}.evil`);
    expect(isTrustedRecordingSender(
      { sender: malicious, senderFrame: malicious.mainFrame },
      malicious,
    )).toBe(false);
  });

  it("odmítne HTTPS doménu, která jen začíná povoleným názvem", () => {
    const malicious = createWebContents("https://app.ludone.cz.utocnik.cz");
    expect(isTrustedRecordingSender(
      { sender: malicious, senderFrame: malicious.mainFrame },
      malicious,
    )).toBe(false);
  });

  it("odmítne jiný dokument na interním protokolu ludone", () => {
    const malicious = createWebContents("ludone://app/neco-jineho");
    expect(isTrustedRecordingSender(
      { sender: malicious, senderFrame: malicious.mainFrame },
      malicious,
    )).toBe(false);
  });

  // 🔴 Tenhle test se dřív jmenoval „odmítne žádost okna nastavení o mikrofon" a od
  // 40f17f2 (opakovatelná zkouška zvuku v Nastavení) tvrdil něco, co produkce nedělá:
  // allowlist je `["panel", "settings"]`, takže Nastavení mikrofon DOSTANE. Zelený zůstal
  // jen proto, že fixture zapomněla `#settings` v URL — měřil tedy jinou hranici, než jak
  // se jmenoval. Teď měří tu skutečnou, a to v OBOU směrech: bez druhé poloviny by stačilo
  // zahodit kontrolu hashe a test by zůstal zelený.
  it("pustí mikrofon Nastavení jen v jeho vlastním dokumentu #settings", () => {
    const panel = createWebContents();
    const settingsVeSvem = createWebContents(`${trustedUrl}#settings`);
    const zadost = { isMainFrame: true, requestingUrl: trustedUrl, mediaTypes: ["audio"] };

    permissionGuard.setWindows({ webContents: panel }, { webContents: settingsVeSvem });
    expect(permissionGuard.isAllowedMediaPermission(settingsVeSvem, "media", zadost)).toBe(true);

    // Totéž okno po navigaci na jinou část aplikace už mikrofon nedostane.
    const settingsJinde = createWebContents(trustedUrl);
    permissionGuard.setWindows({ webContents: panel }, { webContents: settingsJinde });
    expect(permissionGuard.isAllowedMediaPermission(settingsJinde, "media", zadost)).toBe(false);
  });

  it("povolí panelu zachytávání obrazovky se systémovým zvukem hlášené jako prázdné mediaTypes", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: true,
      requestingUrl: trustedUrl,
      mediaTypes: [],
    })).toBe(true);
  });

  it("ponechá zakázanou kameru", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: true,
      requestingUrl: trustedUrl,
      mediaTypes: ["video"],
    })).toBe(false);
  });

  it("ponechá zakázanou kombinaci mikrofonu a kamery", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: true,
      requestingUrl: trustedUrl,
      mediaTypes: ["audio", "video"],
    })).toBe(false);
  });

  it("odmítne prázdné mediaTypes z nedůvěryhodné URL", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: true,
      requestingUrl: "https://utocnik.example/",
      mediaTypes: [],
    })).toBe(false);
  });

  it("odmítne prázdné mediaTypes od nedůvěryhodného odesílatele", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    const foreign = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(foreign, "media", {
      isMainFrame: true,
      requestingUrl: trustedUrl,
      mediaTypes: [],
    })).toBe(false);
  });

  it("ponechá povolený mikrofon", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: true,
      requestingUrl: trustedUrl,
      mediaTypes: ["audio"],
    })).toBe(true);
  });

  it("povolí panelu pouze žádost o zvuk", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: true,
      requestingUrl: trustedUrl,
      mediaTypes: ["audio"],
    })).toBe(true);
    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: true,
      requestingUrl: trustedUrl,
      mediaTypes: ["video"],
    })).toBe(false);
  });

  it("odmítne žádost o média z podrámu panelu", () => {
    const panel = createWebContents();
    const settings = createWebContents();
    permissionGuard.setWindows({ webContents: panel }, { webContents: settings });

    expect(permissionGuard.isAllowedMediaPermission(panel, "media", {
      isMainFrame: false,
      requestingUrl: trustedUrl,
      mediaTypes: ["audio"],
    })).toBe(false);
  });

  it("všechny IPC kanály z produkčního kódu registruje přes validační wrapper", () => {
    // 🔴 Jméno kanálu NEMUSÍ být řetězcový literál. Dokud tenhle výraz uměl jen literál,
    // byl kanál registrovaný konstantou pro inventuru NEVIDITELNÝ — a inventura je jediné
    // měřidlo, které hlídá, že se nikdo nezaregistruje syrovým ipcMain bez ověření
    // odesílatele. Doloženo nezávislým review: `handleValidated(AUTH_CANCEL_CHANNEL, …)`
    // do seznamu nespadl a dvanáctipoložkový výčet prošel beze změny.
    // Definice obou wrapperů obsahují jedinou POVOLENOU syrovou registraci
    // (`ipcMain.handle(channel, …)` uvnitř `handleValidated`). Že jdou přes
    // `requireTrustedSender`, hlídají samostatné asserce níž — z inventury je proto
    // vyřízneme, jinak by se hlásily jako kanál, jehož jméno neumíme rozluštit.
    // 🔴 Inventura se dívá na KÓD, ne na prózu. Bez tohohle kroku ji rozbil obyčejný
    // komentář, který ukazuje registraci kanálu — sabotáž `// handleValidated("auth:begin", …)`
    // shodila test, přestože v kódu se nic nezměnilo. Odstraňujeme jen CELOŘÁDKOVÉ
    // komentáře: kdo by mazal každé `//`, rozřízne i `"https://app.ludone.cz"` uvnitř řetězce.
    const kodBezKomentaru = mainSource
      .split("\n")
      .map((radek) => (radek.trim().startsWith("//") ? "" : radek))
      .join("\n");

    const zdrojBezWrapperu = [
      functionSource(kodBezKomentaru, "handleValidated"),
      functionSource(kodBezKomentaru, "onValidated"),
    ].reduce((text, telo) => text.replace(telo, ""), kodBezKomentaru);

    const konstanty = Object.fromEntries(
      [...kodBezKomentaru.matchAll(/^const\s+([A-Z0-9_]+)\s*=\s*["']([^"']+)["'];/gm)]
        .map((m) => [m[1], m[2]]),
    );
    const registrations = [...zdrojBezWrapperu.matchAll(
      /\b(ipcMain\.(?:on|handle)|(?:on|handle)Validated)\(\s*(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))/g,
    )].map((match) => {
      const channel = match[2] ?? konstanty[match[3]];
      // Kanál pojmenovaný něčím, co neumíme rozluštit, je NÁLEZ, ne důvod ho přeskočit.
      expect(channel, `kanál registrovaný výrazem, který neumím rozluštit: ${match[3]}`)
        .toBeTruthy();
      return { registration: match[1], channel };
    });

    // Dvojí registrace téhož kanálu je v Electronu výjimka při startu. Porovnání
    // seřazených polí ji chytne taky, ale hlásí ji jako nesrovnalost dvou seznamů —
    // tahle asserce řekne rovnou, o který kanál jde. Vzniklo při slučování dvou linií,
    // kde jedna nesla atrapu `auth:begin` a druhá skutečný handler.
    const jmena = registrations.map(({ channel }) => channel);
    const dvakrat = [...new Set(jmena.filter((j, i) => jmena.indexOf(j) !== i))];
    expect(dvakrat, `kanál registrovaný dvakrát: ${dvakrat.join(", ")}`).toEqual([]);

    expect(jmena.sort()).toEqual([
      "auth:begin",
      "auth:cancel",
      "auth:copy-pending-url",
      "auth:has-session",
      "auth:identity",
      "auth:logout",
      "auth:origin",
      "auth:pending-url",
      "auth:session-state",
      "auth:set-origin",
      "auth:switch-origin",
      "detail:set-dirty",
      "detail:saved-before-close",
      "diagnostics:export",
      "diagnostics:get",
      "panel:hide",
      "panel:set-page",
      "panel:set-content-height",
      "permission:request",
      "permission:status",
      "queue:claim-recording",
      "queue:list",
      "queue:retry",
      "recording:get-activity",
      "recording:append",
      "recording:begin",
      "recording:confirm-export-failure",
      // Payload: (clientRecordingId, { recordingName, openUploadPage: boolean }).
      // openUploadPage je povinný bez defaultu; volbu i průchod preloadem spouští
      // tests/queue-wiring.test.js v „výslovná volba stránky přes exportní IPC“.
      "recording:export",
      // Výslovný export kopie má oddělený IPC, který nemění rozhodnutí fronty.
      "recording:export-copy",
      "recording:finish",
      "recording:finish-export",
      "recording:request-stop",
      "recording:save-decision",
      // D9: výslovná konfigurace jedné nahrávky; přesný CAS/payload měří queue-wiring.
      "recordings:configure-upload",
      // #209: ruční úklid odeslaných; výběr řeší src/lib/recordings-cleanup.js.
      "recordings:cleanup-sent",
      "recordings:delete",
      "recordings:folder",
      "recordings:storage",
      "recordings:list-local",
      "recordings:open-detail",
      "recordings:play",
      "recordings:open-web",
      "recordings:retry",
      "recordings:reveal",
      "recordings:send",
      "recordings:verify",
      "settings:close",
      "settings:get-dock-visible",
      "settings:get-device-name",
      "settings:get-open-at-login",
      "settings:get-upload-enabled",
      "settings:get-retention",
      "settings:open",
      "settings:return-to-panel",
      "settings:set-dock-visible",
      "settings:set-open-at-login",
      "settings:set-upload-enabled",
      "settings:set-retention",
      "settings:shortcuts",
      "test:capture-window",
      "test:click-tray",
      "test:quit",
      "tracking:get-state",
      "tracking:resolve-recovered",
      "tracking:start",
      "tracking:stop",
      "tracking:switch-project",
      "tray:command",
      "tray:get-state",
      "tray:report-facts",
      "tray-space-warning:enable-dock",
      "updater:check-now",
      "updater:defer",
      // Nové čtení stavu; odmítnutí cizího rámu i payloadu měří queue-wiring.test.js.
      "updater:get-state",
      "updater:install",
      // D9: pouze lokální čtení zapamatované firmy, bez síťového požadavku.
      "upload-companies:default",
      "upload-companies:list",
      "upload-companies:select",
    ].sort());
    expect(registrations.filter(({ registration }) => registration.startsWith("ipcMain."))).toEqual([]);
    expect(functionSource(mainSource, "handleValidated")).toContain("requireTrustedSender");
    expect(functionSource(mainSource, "onValidated")).toContain("requireTrustedSender");
    expect(functionSource(mainSource, "installMediaHandlers")).toContain("isAllowedMediaPermission");
    expect(functionSource(mainSource, "installMediaHandlers")).toContain("isTrustedPanelFrame");
  });

  it("🔴 výběr firmy přijímá jen hlavní rám vlastního panelu či detailu", () => {
    expect(mainSource).toContain(
      'handleValidated("upload-companies:select", ["panel", "settings"],',
    );
    expect(mainSource).toContain("requireTrustedSender(event, [\"panel\", \"settings\"])");
  });

  it("preference nahrávky a čtení výchozí firmy mají jen oprávnění vlastního panelu a detailu", () => {
    expect(mainSource).toContain(
      'handleValidated("recordings:configure-upload", ["panel", "settings"],',
    );
    expect(mainSource).toContain(
      'handleValidated("upload-companies:default", ["panel", "settings"],',
    );
    expect(mainSource).toContain('requireNoPayload("upload-companies:default", extraPayload)');
  });

  it("inventarizuje přesně čtyři boolean fakta přijímaná tray kanálem", () => {
    // Nový fakt není nový IPC kanál. Patří ale do bezpečnostní inventury stejné hranice:
    // renderer smí hlásit jen tyto skutečnosti, nikdy jméno ikony ani volný objekt.
    expect([...reportedFactKeys].sort()).toEqual([
      "panelActionsAvailable",
      "signedIn",
      "systemAudioLost",
      "tracking",
    ]);
  });
});

// Nová role panelu neznamená libovolné důvěryhodně vypadající okno.
describe("F role patří skutečně vlastněným oknům", () => {
  it.each(["panel", "settings"])("%s vyžaduje vlastní mainFrame a odmítne cizí okno", (kind) => {
    const panel = createWebContents();
    const detail = createWebContents(`${trustedUrl}#settings`);
    const foreign = createWebContents(`${trustedUrl}#settings`);
    permissionGuard.setWindows({ webContents: panel }, { webContents: detail });
    const owner = kind === "panel" ? panel : detail;
    expect(() => permissionGuard.requireTrustedSender({ sender: owner, senderFrame: owner.mainFrame }, ["panel", "settings"])).not.toThrow();
    expect(() => permissionGuard.requireTrustedSender({ sender: owner, senderFrame: {} }, ["panel", "settings"])).toThrow();
    expect(() => permissionGuard.requireTrustedSender({ sender: foreign, senderFrame: foreign.mainFrame }, ["panel", "settings"])).toThrow();
    expect(() => permissionGuard.requireTrustedSender({ sender: owner }, ["panel", "settings"])).toThrow();
    expect(() => permissionGuard.requireTrustedSender({ sender: owner, senderFrame: owner.mainFrame }, [kind === "panel" ? "settings" : "panel"])).toThrow();
  });
});
