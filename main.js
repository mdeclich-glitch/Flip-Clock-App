const { app, BrowserWindow, Menu, dialog, ipcMain, screen, shell, net, powerMonitor, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const pkg = require('./package.json');
const { autoUpdater } = require('electron-updater');

/* Versione dell'"involucro" (questo file). Aumentala SOLO se cambi main.js in modo che
   i vecchi index.html/mini.html/screensaver.html non funzionino più: in quel caso serve rifare npm run dist. */
const SHELL_API = 14; // 14: volume generale di Windows (vol-get, vol-set)
                     // 13: avviso pre-pausa, finestra Impostazioni, avvio manuale screensaver (cfg-get, open-settings, saver-now)
                     // 12: login Spotify in finestra isolata (spotify-auth) + pausa 20-20-20 senza uscita anticipata
                     // 11: 20-20-20 automatico (nuovi canali IPC eye-get, eye-toggle, eye-skip; usa powerMonitor)
                     // 10: icone di avvio Spotify/Pear + pillola batteria/Wi-Fi/Bluetooth (nuovi canali IPC apps-running, sys-status, open-quick-settings)
                     // 9: screensaver parte anche con musicPass/focus bloccati (dopo 10 min) + log saver-debug.log
                     // 8: finestra UniMiB (nuovo canale IPC open-uni, solo domini *.unimib.it)
                     // 7: eccezione schermo intero per Spotify/Pear (nuovo canale IPC music-pass)
                     // 6: mini ridimensionabile + click-through fisso (nuovi canali IPC mini-resize, mini-hot, mini-near)

/* Modalità di avvio: app normale, screensaver (/s o --screensaver) oppure anteprima (/p) */
const argv = process.argv.map(s => s.toLowerCase());
const MODE = (argv.includes('--screensaver') || argv.includes('/s')) ? 'saver'
           : argv.some(x => x.startsWith('/p')) ? 'preview'
           : argv.some(x => x.startsWith('/c')) ? 'config'  // pulsante "Impostazioni" di Windows
           : 'app';


let mainWindow;
let isForceClosing = false;
let miniWindow = null; // mini orologio sempre in primo piano
let locked = false; // vero quando lo schermo intero protetto è attivo
let musicPass = false; // vero mentre l'orologio lascia passare Spotify/Pear davanti a sé
let musicPassTimer = null;
let passExtra = false; // vero mentre l'orologio lascia passare anche il pannello rapido di Windows (Win+A)
let quickTimer = null;
const MUSIC_FALLBACK_MS = 3 * 60 * 1000; // piano B: se il controllo della finestra attiva non parte, l'orologio torna davanti dopo questo tempo
let lastMiniState = []; // timer e pomodoro correnti, pubblicati dalla finestra principale
let miniTarget = { mode: 'clock' }; // cosa mostra il mini: { mode: 'clock' } oppure { mode: 'timer', id }
let updateReady = null; // { version, needsInstall } quando c'è un aggiornamento pronto

/* ---------- Aggiornamento automatico dei file dell'interfaccia ----------
   index.html, mini.html e screensaver.html vengono scaricati da pkg.liveUpdate.baseUrl e salvati in
   userData/live. Al prossimo avvio l'app li usa al posto di quelli inclusi nell'installer,
   senza bisogno di npm run dist. */
const LIVE_FILES = ['index.html', 'mini.html', 'screensaver.html'];
const liveDir = () => path.join(app.getPath('userData'), 'live');

function cmpVer(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
function liveManifest() {
  try { return JSON.parse(fs.readFileSync(path.join(liveDir(), 'manifest.json'), 'utf8')); }
  catch (e) { return null; }
}
/* Hash calcolato dopo aver uniformato i fine riga, così Git su Windows (CRLF) non lo altera */
function hashOf(buf) {
  return crypto.createHash('sha256').update(buf.toString('utf8').replace(/\r\n/g, '\n')).digest('hex');
}
/* Impronta del main.js in esecuzione (confrontata con shellHash del manifest per capire se serve un nuovo installer) */
function myShellHash() {
  try { return hashOf(fs.readFileSync(__filename)); } catch (e) { return null; }
}
function pagePath(name) {
  if (app.isPackaged) {
    const m = liveManifest();
    if (m && cmpVer(m.version, app.getVersion()) > 0 && (m.shellApi || 1) <= SHELL_API) {
      const p = path.join(liveDir(), name);
      if (fs.existsSync(p)) return p;
    }
  }
  return path.join(__dirname, name);
}
function notifyUpdate(u) {
  updateReady = u;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-ready', u);
}
async function checkLiveUpdate() {
  if (!app.isPackaged) return; // in sviluppo (npm start) si usano sempre i file locali
  const base = (pkg.liveUpdate && pkg.liveUpdate.baseUrl) || '';
  if (!/^https:\/\//.test(base) || /TUO_UTENTE/.test(base)) return;
  try {
    const bust = '?t=' + Date.now();
    const r = await net.fetch(base + 'manifest.json' + bust, { cache: 'no-store' });
    if (!r.ok) return;
    const m = await r.json();
    if (!m || typeof m.version !== 'string') return;

    /* Se main.js è cambiato (impronta diversa) e c'è una versione più nuova, scarica l'installer dalla Release,
       a prescindere da SHELL_API. Va prima del controllo sui file html: anche con le pagine già aggiornate
       l'installer può ancora mancare. Non si ripete in loop: dopo l'installazione la versione coincide. */
    const mine = myShellHash();
    if (cmpVer(m.version, app.getVersion()) > 0 && ((m.shellApi || 1) > SHELL_API || (m.shellHash && mine && m.shellHash !== mine))) checkShellUpdate();

    let have = app.getVersion();
    const cur = liveManifest();
    if (cur && cmpVer(cur.version, have) > 0) have = cur.version;
    if (cmpVer(m.version, have) <= 0) return;

    if ((m.shellApi || 1) > SHELL_API) { checkShellUpdate(); return; } // serve un nuovo involucro: lo scarica electron-updater

    const tmp = liveDir() + '.tmp';
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const name of LIVE_FILES) {
      const fr = await net.fetch(base + name + bust, { cache: 'no-store' });
      if (!fr.ok) throw new Error(name + ' HTTP ' + fr.status);
      const buf = Buffer.from(await fr.arrayBuffer());
      const want = m.files && m.files[name];
      if (want && hashOf(buf) !== want) throw new Error('hash non corrispondente: ' + name);
      if (buf.length < 500 || !/<html/i.test(buf.toString('utf8', 0, 2000))) throw new Error('file non valido: ' + name);
      fs.writeFileSync(path.join(tmp, name), buf);
    }
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({ version: m.version, shellApi: m.shellApi || 1 }));
    fs.rmSync(liveDir(), { recursive: true, force: true });
    fs.renameSync(tmp, liveDir());
    notifyUpdate({ version: m.version, needsInstall: false });
  } catch (e) {
    console.warn('Aggiornamento non riuscito:', e.message);
  }
}

/* ---------- Aggiornamento automatico dell'involucro (main.js, Electron, dipendenze) ----------
   Usa le Release di GitHub: scarica il nuovo installer in background e lo installa
   alla chiusura dell'app, oppure subito quando premi il pulsante di aggiornamento. */
let shellUpdate = false;     // vero quando un nuovo installer è stato scaricato
let shellChecking = false;
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.on('update-downloaded', (info) => {
  shellUpdate = true;
  notifyUpdate({ version: info.version, needsInstall: false });
});
autoUpdater.on('error', (e) => console.warn('Aggiornamento app non riuscito:', e && e.message));
async function checkShellUpdate() {
  if (!app.isPackaged || shellUpdate || shellChecking) return;
  shellChecking = true;
  try { await autoUpdater.checkForUpdates(); }
  catch (e) { console.warn('Controllo aggiornamento app non riuscito:', e && e.message); }
  finally { shellChecking = false; }
}

/* ---------- Impostazioni condivise tra app e screensaver (es. formato 12/24 ore) ---------- */
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (e) { return {}; }
}
ipcMain.on('set-pref', (e, p) => {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(Object.assign(readSettings(), p))); } catch (err) {}
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false, // timer e allarme precisi anche a finestra ridotta
      autoplayPolicy: 'no-user-gesture-required' // le sveglie possono suonare senza un clic precedente
    }
  });

  mainWindow.loadFile(pagePath('index.html'));

  // Schermo intero protetto: se la finestra viene minimizzata (gesture a 4 dita,
  // Win+D, Win+M...) la riporta subito davanti.
  const keepFront = () => {
    if (!locked || !mainWindow || mainWindow.isDestroyed()) return;
    endMusicPass();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.setKiosk(true);
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.show();
    mainWindow.focus();
  };
  // Se riapri l'app dalla barra delle applicazioni, il mini orologio si chiude
  mainWindow.on('restore', () => { if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close(); });
  mainWindow.on('closed', () => {
    if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
    closeSaverWindows();
    if (uniWindow && !uniWindow.isDestroyed()) uniWindow.close();
    if (authWindow && !authWindow.isDestroyed()) authWindow.close();
  });
  // Tornando sull'orologio (Alt+Tab, barra delle applicazioni...) il blocco davanti a tutto si ripristina
  mainWindow.on('focus', () => { if (musicPass) endMusicPass(); });
  mainWindow.on('minimize', () => setTimeout(keepFront, 50));
  mainWindow.on('hide', () => setTimeout(keepFront, 50));
  // Facoltativo (più rigido, blocca anche Alt+Tab): decommenta la riga sotto
  // mainWindow.on('blur', () => setTimeout(keepFront, 300));

  // Intercetta il tentativo di chiusura della finestra (incluso Alt+F4 e la "X")
  mainWindow.on('close', (e) => {
    if (!isForceClosing) {
      e.preventDefault();
      // Invia un messaggio alla finestra per mostrare l'overlay di blocco
      mainWindow.webContents.send('show-quit-overlay');
    }
  });
}

let miniKeepLock = false; // vero se il mini è stato aperto dalla finestra UniMiB: lo schermo intero protetto resta com'è
function openMini(target, opts) {
  const keepLock = !!(opts && opts.keepLock);
  miniTarget = target && target.mode === 'timer' && target.id ? { mode: 'timer', id: String(target.id) } : { mode: 'clock' };
  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.webContents.send('mini-target', miniTarget); // c'è già un mini: cambia solo ciò che mostra
    miniWindow.show();
    if (!miniKeepLock && mainWindow && !mainWindow.isMinimized()) mainWindow.minimize();
    if (miniKeepLock) raiseMini();
    return;
  }
  miniKeepLock = keepLock;
  // il blocco dello schermo intero non vale in modalità mini (tranne se il mini è aperto da UniMiB)
  if (!keepLock) {
    locked = false;
    mainWindow.setKiosk(false);
    mainWindow.setAlwaysOnTop(false);
  }

  const s0 = readSettings();
  const w = Math.min(MINI_MAX_W, Math.max(MINI_MIN_W, Math.round(Number(s0.miniW) || 280)));
  const h = Math.round(w / MINI_ASPECT);
  const wa = screen.getPrimaryDisplay().workArea;
  miniWindow = new BrowserWindow({
    width: w, height: h,
    x: wa.x + wa.width - w - 20, y: wa.y + wa.height - h - 20,
    frame: false, transparent: true, hasShadow: false,
    resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false }
  });
  // livello più alto: resta sopra anche alle altre app a schermo intero (non ai giochi in esclusiva)
  miniWindow.setAlwaysOnTop(true, 'screen-saver');
  try { miniWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}
  miniWindow.loadFile(pagePath('mini.html'));
  miniWindow.setIgnoreMouseEvents(true, { forward: true }); // click-through fisso: i clic attraversano il mini
  miniNearTimer = setInterval(pollMiniNear, 200);
  miniWindow.on('show', () => refreshUniMenu());
  miniWindow.on('hide', () => refreshUniMenu());
  miniWindow.on('closed', () => {
    miniWindow = null; miniNear = false; miniKeepLock = false; clearInterval(miniNearTimer);
    refreshUniMenu();
  });
  refreshUniMenu();
  if (keepLock) raiseMini(); else mainWindow.minimize();
}

/* ---------- Mini: ridimensionamento e click-through ---------- */
const MINI_ASPECT = 280 / 128, MINI_MIN_W = 140, MINI_MAX_W = 900;
let miniNear = false, miniNearTimer = null;
/* Con il click-through il mouse "attraversa" la finestra, quindi la sua posizione si legge da qui:
   il mini si schiarisce (trasparenza) solo mentre il cursore gli passa sopra */
function pollMiniNear() {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  const p = screen.getCursorScreenPoint(), b = miniWindow.getBounds();
  const near = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
  if (near !== miniNear) { miniNear = near; miniWindow.webContents.send('mini-near', near); }
}
/* Il mini è sempre click-through: torna cliccabile solo mentre il mouse è sull'angolo dei comandi */
ipcMain.on('mini-hot', (e, hot) => {
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.setIgnoreMouseEvents(!hot, { forward: true });
});
/* Sposta il mini (trascinamento dalla maniglia): la pagina manda lo spostamento dal punto di partenza */
let miniOrigin = null;
ipcMain.on('mini-move', (e, m) => {
  if (!miniWindow || miniWindow.isDestroyed() || !m) return;
  if (m.start) { miniOrigin = miniWindow.getBounds(); return; }
  if (!miniOrigin) return;
  const o = miniOrigin;
  let x = o.x + (Number(m.dx) || 0), y = o.y + (Number(m.dy) || 0);
  const wa = screen.getDisplayMatching({ x, y, width: o.width, height: o.height }).workArea;
  x = Math.max(wa.x - o.width + 40, Math.min(x, wa.x + wa.width - 40));
  y = Math.max(wa.y, Math.min(y, wa.y + wa.height - 40));
  miniWindow.setBounds({ x, y, width: o.width, height: o.height }); // stessa misura: evita derive con lo scaling di Windows
});
/* Ridimensiona mantenendo le proporzioni e senza uscire dall'area di lavoro */
ipcMain.on('mini-resize', (e, req) => {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  const w = Math.round(Math.min(MINI_MAX_W, Math.max(MINI_MIN_W, Number(req) || 0)));
  if (!w) return;
  const h = Math.round(w / MINI_ASPECT);
  const b = miniWindow.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  miniWindow.setBounds({
    x: Math.max(wa.x, Math.min(b.x, wa.x + wa.width - w)),
    y: Math.max(wa.y, Math.min(b.y, wa.y + wa.height - h)),
    width: w, height: h
  });
});

function closeMini() {
  if (miniKeepLock) { // mini aperto da UniMiB: l'orologio principale non era stato toccato, si torna a UniMiB
    miniKeepLock = false;
    if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
    if (uniWindow && !uniWindow.isDestroyed()) raiseUni();
    return;
  }
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.restore(); mainWindow.show(); mainWindow.focus();
  }
}

/* ---------- Screensaver: una finestra nera per monitor, l'orologio solo sul principale ---------- */
/* ---------- 20-20-20 automatico ----------
   Conta i minuti di utilizzo REALE del PC (anche fuori dall'app, con powerMonitor.getSystemIdleTime).
   Dopo 20 minuti compare un overlay a schermo intero di 20 secondi ("guarda lontano").
   Il contatore riparte da zero se: resti inattivo 5 minuti, blocchi lo schermo, il PC va in sospensione,
   parte lo screensaver, finisci (o salti) una pausa. "Non disturbare" (pulsante occhio) lo sospende. */
const EYE_IDLE_RESET_S = 5 * 60;      // inattività che vale come pausa già fatta
/* Tempi modificabili dalla finestra Impostazioni: [predefinito, minimo, massimo] */
const CFG = { eyeWorkMin: [20, 1, 120], eyeBreakS: [20, 5, 300], eyeWarnS: [30, 0, 120], saverIdleMin: [5, 1, 120] };
function readCfg() {
  const s = readSettings(), out = {};
  Object.keys(CFG).forEach(k => {
    const [def, lo, hi] = CFG[k], n = Math.round(Number(s[k] === undefined ? def : s[k]));
    out[k] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
  });
  return out;
}

/* Avviso discreto in alto al centro: non prende il focus e lascia passare i clic */
let warnWin = null;
const WARN_HTML = `<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;background:transparent;font-family:"Helvetica Neue",Helvetica,Arial,sans-serif}
div{margin:6px auto;width:max-content;display:flex;align-items:center;gap:10px;padding:7px 8px 7px 16px;background:#141414;
border:1px solid #2a2a2a;border-radius:999px;color:#bdb9ae;font-size:13px}
b{min-width:3.4ch;text-align:center;padding:3px 7px;border-radius:999px;background:#ece8dd;color:#111;font-variant-numeric:tabular-nums}
</style></head><body><div role="status">Tra poco pausa occhi <b id="n"></b></div><script>
const end = +new URLSearchParams(location.search).get('end');
const d = () => { document.getElementById('n').textContent = Math.max(0, Math.ceil((end - Date.now()) / 1000)) + ' s'; };
d(); setInterval(d, 250);
</script></body></html>`;
function warnClose() {
  if (warnWin && !warnWin.isDestroyed()) warnWin.destroy();
  warnWin = null;
}
function warnShow(ms) {
  if (warnWin) return;
  const file = path.join(app.getPath('userData'), 'eye-warn.html');
  try { fs.writeFileSync(file, WARN_HTML); } catch (e) { return; }
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const w = new BrowserWindow({
    width: 300, height: 48, x: wa.x + Math.round((wa.width - 300) / 2), y: wa.y + 8,
    frame: false, transparent: true, hasShadow: false, resizable: false, focusable: false, skipTaskbar: true, show: false,
    webPreferences: { sandbox: true, backgroundThrottling: false }
  });
  warnWin = w;
  w.setIgnoreMouseEvents(true);
  w.setAlwaysOnTop(true, 'screen-saver');
  w.loadFile(file, { query: { end: String(Date.now() + ms) } });
  w.once('ready-to-show', () => { if (!w.isDestroyed()) { w.showInactive(); w.moveTop(); } });
  w.on('closed', () => { if (warnWin === w) warnWin = null; });
}

/* Finestra Impostazioni (dall'app o dal pulsante del pannello screensaver di Windows) */
let cfgWin = null;
const cfgRow = (k, label, unit) => `<label>${label}<span><input type="number" id="${k}" min="${CFG[k][1]}" max="${CFG[k][2]}" required> ${unit}</span></label>`;
const CFG_HTML = `<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><title>Impostazioni Flip Clock</title><style>
*{box-sizing:border-box;margin:0}
body{background:#000;color:#ece8dd;font:14px "Helvetica Neue",Helvetica,Arial,sans-serif;padding:18px 22px;color-scheme:dark}
h2{font-size:15px;margin:6px 0}
label{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:9px 0;border-bottom:1px solid #1f1f1f}
span{color:#8a8a8a;width:120px}
input{width:72px;padding:7px;background:#141414;border:1px solid #2a2a2a;border-radius:8px;color:#fff;font:inherit;text-align:center}
p{font-size:12px;color:#8a8a8a;margin:10px 0 14px}
button{width:100%;padding:11px;border:0;border-radius:12px;background:#ece8dd;color:#111;font:inherit;font-weight:700;cursor:pointer}
</style></head><body><form id="f">
<h2>Pausa occhi</h2>
${cfgRow('eyeWorkMin', 'Pausa ogni', 'minuti')}
${cfgRow('eyeBreakS', 'Durata della pausa', 'secondi')}
${cfgRow('eyeWarnS', 'Avviso in anticipo di', 'secondi')}
<p>Con 0 secondi l\u2019avviso non compare.</p>
<h2>Screensaver</h2>
${cfgRow('saverIdleMin', 'Avvio dopo', 'minuti')}
<p>Vale quando Flip Clock \u00e8 aperto. L\u2019attesa del pannello di Windows si regola l\u00ec.</p>
<button>Salva</button></form><script>
const { ipcRenderer } = require('electron');
const keys = ${JSON.stringify(Object.keys(CFG))};
ipcRenderer.invoke('cfg-get').then(c => keys.forEach(k => { document.getElementById(k).value = c[k]; }));
document.getElementById('f').onsubmit = e => {
  e.preventDefault();
  const c = {}; keys.forEach(k => { c[k] = +document.getElementById(k).value; });
  ipcRenderer.invoke('cfg-set', c).then(ok => { if (ok) window.close(); else alert('Salvataggio non riuscito'); });
};
</script></body></html>`;
function openSettings() {
  if (cfgWin && !cfgWin.isDestroyed()) { cfgWin.focus(); return; }
  const file = path.join(app.getPath('userData'), 'settings.html');
  try { fs.writeFileSync(file, CFG_HTML); } catch (e) { return; }
  cfgWin = new BrowserWindow({
    width: 420, height: 500, useContentSize: true, resizable: false, maximizable: false, autoHideMenuBar: true, backgroundColor: '#000',
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  cfgWin.setMenu(null);
  if (locked) cfgWin.setAlwaysOnTop(true, 'screen-saver');
  cfgWin.loadFile(file);
  cfgWin.on('closed', () => { cfgWin = null; });
}
ipcMain.on('open-settings', openSettings);
ipcMain.handle('cfg-get', () => readCfg());
ipcMain.handle('cfg-set', (e, c) => {
  const clean = {};
  Object.keys(CFG).forEach(k => { if (c && Number.isFinite(c[k])) clean[k] = c[k]; });
  try { fs.writeFileSync(settingsFile(), JSON.stringify(Object.assign(readSettings(), clean))); } catch (err) { return false; }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('cfg-changed', readCfg());
  return true;
});

/* Avvio manuale dello screensaver: piccolo ritardo per non chiuderlo con lo stesso clic */
ipcMain.on('saver-now', () => {
  if (MODE !== 'app' || saverWins.length) return;
  setTimeout(() => {
    if (saverWins.length) return;
    saverRestoreFocus = true;
    startScreensaver(true, true);
  }, 600);
});

/* ---------- Volume generale di Windows (Core Audio) ----------
   Un solo processo PowerShell resta in ascolto: riceve "get" o "set N" e risponde con il volume attuale. */
const VOL_PS = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int f0(); int f1(); int f2(); int f3();
  int SetMasterVolumeLevelScalar(float v, Guid ctx);
  int f5();
  int GetMasterVolumeLevelScalar(out float v);
  int f7(); int f8(); int f9(); int f10();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, Guid ctx);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int f0(); int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice d); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
public static class Vol {
  static IAudioEndpointVolume Ep() {
    IMMDevice d;
    Marshal.ThrowExceptionForHR(((IMMDeviceEnumerator)(new MMDeviceEnumerator())).GetDefaultAudioEndpoint(0, 1, out d));
    Guid iid = typeof(IAudioEndpointVolume).GUID; object o;
    Marshal.ThrowExceptionForHR(d.Activate(ref iid, 23, IntPtr.Zero, out o));
    return (IAudioEndpointVolume)o;
  }
  public static int Get() { float v; Marshal.ThrowExceptionForHR(Ep().GetMasterVolumeLevelScalar(out v)); return (int)Math.Round(v * 100); }
  public static void Set(int v) {
    IAudioEndpointVolume e = Ep();
    Marshal.ThrowExceptionForHR(e.SetMasterVolumeLevelScalar(v / 100f, Guid.Empty));
    if (v > 0) e.SetMute(false, Guid.Empty);
  }
}
'@
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    if ($line.StartsWith('set ')) { [Vol]::Set([int]$line.Substring(4)) }
    [Console]::Out.WriteLine([Vol]::Get())
  } catch { [Console]::Out.WriteLine('err') }
}
`;
let volProc = null, volQueue = [];
function volStop() {
  if (volProc) volProc.kill();
  volProc = null;
  volQueue.splice(0).forEach(done => done(null));
}
function volStart() {
  const file = path.join(app.getPath('userData'), 'volume.ps1');
  fs.writeFileSync(file, VOL_PS);
  const p = require('child_process').spawn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true });
  volProc = p;
  let buf = '';
  p.stdout.on('data', d => {
    buf += d;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    lines.forEach(l => { const done = volQueue.shift(); if (done) done(/^\d+$/.test(l) ? +l : null); });
  });
  p.stderr.resume();
  p.stdin.on('error', () => {});
  const gone = () => { if (volProc === p) volStop(); };
  p.on('error', gone);
  p.on('exit', gone);
}
function volCmd(cmd) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    try { if (!volProc) volStart(); } catch (e) { return resolve(null); }
    const timer = setTimeout(volStop, 15000); // processo bloccato: si riavvia alla prossima richiesta
    volQueue.push(v => { clearTimeout(timer); resolve(v); });
    volProc.stdin.write(cmd + '\n');
  });
}
ipcMain.handle('vol-get', () => volCmd('get'));
ipcMain.handle('vol-set', (e, v) => volCmd('set ' + Math.min(100, Math.max(0, Math.round(+v) || 0))));
app.on('will-quit', volStop);

let eyeDnd = false;                   // "non disturbare" (salvato in settings.json)
let eyeActiveMs = 0, eyeLast = Date.now(), eyeWins = [], eyeEndTimer = null, eyeClosing = false;

const EYE_HTML = `<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><title>Guarda lontano</title>
<style>
*{box-sizing:border-box;margin:0}
html,body{height:100%;overflow:hidden;background:#000;color:#ece8dd;user-select:none;cursor:none;
  font-family:"Helvetica Neue",Helvetica,Arial,sans-serif}
body{display:flex;align-items:center;justify-content:center}
#box{display:flex;flex-direction:column;align-items:center;gap:3vh;text-align:center}
#num{font-size:min(34vh,30vw);font-weight:700;letter-spacing:-.03em;line-height:1;font-variant-numeric:tabular-nums;
  padding:.1em .26em;border-radius:.09em;color:#ece8dd;
  background:linear-gradient(180deg,#262626 0,#151515 50%,#101010 50%,#1c1c1c 100%);
  box-shadow:0 0 0 1px #050505,0 3vh 8vh rgba(0,0,0,.9)}
h1{font-size:max(22px,4.2vh);font-weight:600}
p{font-size:max(15px,2.6vh);color:#a8a49a}
</style></head><body>
<div id="box" hidden>
  <div id="num">20</div>
  <h1>Guarda lontano</h1>
  <p>Fissa qualcosa a circa 6 metri</p>
</div>
<script>
const q = new URLSearchParams(location.search), end = +q.get('end');
if (q.get('blank') !== '1') {
  document.getElementById('box').hidden = false;
  const num = document.getElementById('num');
  const draw = () => { num.textContent = String(Math.max(0, Math.ceil((end - Date.now()) / 1000))).padStart(2, '0'); };
  draw(); setInterval(draw, 200);
}
</script></body></html>`;

function eyeClose(reset) {
  warnClose();
  clearTimeout(eyeEndTimer); eyeEndTimer = null;
  eyeClosing = true;
  const ws = eyeWins; eyeWins = [];
  ws.forEach(w => { if (!w.isDestroyed()) w.close(); });
  eyeClosing = false;
  if (reset) { eyeActiveMs = 0; eyeLast = Date.now(); }
  if (ws.length) {
    if (uniWindow && !uniWindow.isDestroyed() && uniWindow.isVisible() && !uniWindow.isMinimized()) raiseUni();
    else if (locked && !musicPass && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(true, 'screen-saver');
      mainWindow.focus();
    }
  }
}
function eyeShow() {
  if (eyeWins.length) return;
  warnClose();
  const file = path.join(app.getPath('userData'), 'eye-break.html');
  try { fs.writeFileSync(file, EYE_HTML); } catch (e) { return; }
  const breakMs = readCfg().eyeBreakS * 1000;
  const end = Date.now() + breakMs;
  const primary = screen.getPrimaryDisplay().id;
  eyeClosing = false;
  screen.getAllDisplays().forEach(d => {
    const w = new BrowserWindow({
      x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
      frame: false, show: false, backgroundColor: '#000', skipTaskbar: true, fullscreen: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false }
    });
    w.setAlwaysOnTop(true, 'screen-saver');
    w.loadFile(file, { query: { end: String(end), blank: d.id === primary ? '0' : '1' } });
    w.once('ready-to-show', () => { w.show(); w.moveTop(); if (d.id === primary) w.focus(); });
    w.on('close', (e) => { if (!eyeClosing) e.preventDefault(); });
    w.on('closed', () => { eyeWins = eyeWins.filter(x => x !== w); });
    eyeWins.push(w);
  });
  eyeEndTimer = setTimeout(() => eyeClose(true), breakMs);
}
function eyeTick() {
  const now = Date.now(), dt = Math.min(now - eyeLast, 15000); // un salto lungo (sospensione) non conta come uso
  eyeLast = now;
  if (eyeWins.length) return;
  if (eyeDnd || saverWins.length || powerMonitor.getSystemIdleTime() >= EYE_IDLE_RESET_S) { eyeActiveMs = 0; warnClose(); return; }
  eyeActiveMs += dt;
  const c = readCfg(), left = c.eyeWorkMin * 60000 - eyeActiveMs;
  if (left <= 0) eyeShow();
  else if (left <= c.eyeWarnS * 1000) warnShow(left);
  else warnClose();
}
function startEyeWatch() {
  eyeDnd = readSettings().eyeDnd === true;
  ['suspend', 'resume', 'lock-screen', 'unlock-screen'].forEach(ev => powerMonitor.on(ev, () => { eyeActiveMs = 0; eyeLast = Date.now(); warnClose(); }));
  setInterval(eyeTick, 1000);
}
ipcMain.handle('eye-get', () => ({ dnd: eyeDnd }));
ipcMain.handle('eye-toggle', () => {
  eyeDnd = !eyeDnd;
  try { fs.writeFileSync(settingsFile(), JSON.stringify(Object.assign(readSettings(), { eyeDnd }))); } catch (err) {}
  eyeClose(true);
  return { dnd: eyeDnd };
});

let saverWins = []; // finestre dello screensaver aperte dall'app (in modalità /s restano vuote)
let saverRestoreFocus = false; // vero se all'avvio dello screensaver l'orologio era visibile e in primo piano
function startScreensaver(embedded, manual) {
  const primary = screen.getPrimaryDisplay().id;
  const s = readSettings();
  screen.getAllDisplays().forEach(d => {
    const w = new BrowserWindow({
      x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
      frame: false, show: false, backgroundColor: '#000', skipTaskbar: true, fullscreen: true,
      webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false }
    });
    w.setAlwaysOnTop(true, 'screen-saver');
    w.loadFile(pagePath('screensaver.html'), {
      query: { blank: d.id === primary ? '0' : '1', h24: s.h24 === false ? '0' : '1', embedded: embedded ? '1' : '0' }
    });
    w.once('ready-to-show', () => {
      if (embedded && !manual && powerMonitor.getSystemIdleTime() < 5) {
        closeSaverWindows();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('saver-closed');
        return;
      }
      w.show();
      w.moveTop(); // sopra a tutto, anche a una finestra UniMiB rimasta al livello più alto
      if (d.id === primary) w.focus(); // serve il focus perché i tasti chiudano lo screensaver (anche in modalità /s)
    });
    if (embedded) {
      saverWins.push(w);
      w.on('closed', () => { saverWins = saverWins.filter(x => x !== w); });
    }
  });
}
function closeSaverWindows() {
  const ws = saverWins; saverWins = [];
  ws.forEach(w => { if (!w.isDestroyed()) w.close(); });
}
/* Chiusura: in modalità /s (screensaver di Windows) chiude tutto; avviato dall'app torna allo stato precedente */
ipcMain.on('close-screensaver', () => {
  if (MODE === 'saver') { app.quit(); return; }
  closeSaverWindows();
  const restoreFocus = saverRestoreFocus;
  saverRestoreFocus = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('saver-closed');
    if (locked && !musicPass) mainWindow.setAlwaysOnTop(true, 'screen-saver');
    if (locked || restoreFocus) mainWindow.focus();
  }
});
/* Inattività nell'app: l'orologio chiede lo screensaver. Risposte: true = avviato, 'skip' = non ora (riprova),
   false = non disponibile (l'orologio ripiega sullo schermo nero).
   - Se l'orologio è in primo piano e in uso, parte dopo l'inattività interna (5 min).
   - Se l'app è minimizzata, nascosta, senza focus o con musicPass attivo, parte solo quando tutto il PC è inattivo
     da almeno SAVER_IDLE_S secondi (powerMonitor.getSystemIdleTime), evitando di comparire mentre usi altre app.
   - Il mini orologio e UniMiB attiva (visibile, non minimizzata e col focus) restano esclusi. */
let saverLogLast = '', saverLogAt = 0;
/* Diagnostica: scrive in userData/saver-debug.log perché lo screensaver non parte (una riga a ogni cambio di motivo, o ogni 60 s) */
function saverLog(why) {
  try {
    const now = Date.now();
    if (why === saverLogLast && now - saverLogAt < 60000) return;
    saverLogLast = why; saverLogAt = now;
    fs.appendFileSync(path.join(app.getPath('userData'), 'saver-debug.log'), new Date().toISOString() + '  ' + why + '\n');
  } catch (e) {}
}
ipcMain.handle('start-saver', () => {
  if (MODE !== 'app') return false;
  if (saverWins.length) { saverLog('gia-aperto'); return true; }
  if (!mainWindow || mainWindow.isDestroyed()) { saverLog('SKIP finestra principale assente'); return 'skip'; }
  if (miniWindow && !miniWindow.isDestroyed()) { saverLog('SKIP mini orologio aperto'); return 'skip'; }
  /* UniMiB blocca lo screensaver solo se la stai usando: visibile, non minimizzata e col focus (anche per una lezione
     in video, dove non ci sono input). Se è aperta ma in secondo piano o minimizzata, non è un motivo per non partire. */
  const uniOpen = !!(uniWindow && !uniWindow.isDestroyed());
  if (uniOpen && uniWindow.isVisible() && !uniWindow.isMinimized() && uniWindow.isFocused()) { saverLog('SKIP finestra UniMiB in uso (col focus)'); return 'skip'; }

  const minimizedOrHidden = mainWindow.isMinimized() || !mainWindow.isVisible();
  const unfocused = musicPass || !mainWindow.isFocused();
  const idleS = powerMonitor.getSystemIdleTime();
  if (idleS < readCfg().saverIdleMin * 60) {
    saverLog('SKIP PC attivo (' + (minimizedOrHidden ? 'finestra minimizzata/nascosta' : (unfocused ? 'altro programma davanti' : 'input recente')) + ')');
    return 'skip';
  }
  if (musicPass && !minimizedOrHidden) endMusicPass();

  saverRestoreFocus = !minimizedOrHidden && mainWindow.isFocused();
  saverLog('AVVIO screensaver (idle=' + idleS + 's' + (minimizedOrHidden ? ', finestra minimizzata' : (uniOpen ? ', UniMiB in secondo piano' : '')) + ')');
  startScreensaver(true);
  return true;
});

ipcMain.on('open-mini', (e, t) => openMini(t));
ipcMain.on('mini-close', closeMini);
ipcMain.on('force-quit', () => {
  isForceClosing = true;
  app.quit();
});

/* ---------- Eccezione per i siti dell'università (*.unimib.it) e risorse consentite ----------
   Un'altra app non può sapere quale sito è aperto in un browser, quindi i siti dell'ateneo (e-learning...)
   e i link esterni consentiti (Drive, GitHub...) si aprono in una finestra dedicata dell'app.
   Con lo schermo intero protetto la finestra sta davanti all'orologio; chiudendola si torna all'orologio.
   Il login resta salvato (sessione "persist:unimib" + archivio password cifrato locale).
   Se un link esterno utile viene bloccato, aggiungi il suo dominio a UNI_EXTRA_HOSTS (o in settings.json -> uniExtraHosts). */
const UNI_HOME = 'https://elearning.unimib.it/';
const UNI_EXTRA_HOSTS = [
  // Google Drive / Docs / Login Google
  'drive.google.com', 'docs.google.com', 'sheets.google.com', 'slides.google.com',
  'drive.usercontent.google.com', 'accounts.google.com', 'googleusercontent.com', 'gstatic.com', 'googleapis.com',
  // GitHub
  'github.com', 'gist.github.com', 'raw.githubusercontent.com', 'githubusercontent.com', 'github.io',
  // Microsoft SSO / OneDrive / SharePoint
  'login.microsoftonline.com', 'login.live.com', 'onedrive.live.com', 'sharepoint.com',
  // Documentazione / risorse didattiche comuni
  'developer.mozilla.org', 'wikipedia.org', 'arxiv.org', 'doi.org'
];
let uniWindow = null;
function isUniUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:') return false;
    const h = x.hostname.toLowerCase();
    if (h === 'unimib.it' || h.endsWith('.unimib.it')) return true;
    const extra = Array.isArray(readSettings().uniExtraHosts) ? readSettings().uniExtraHosts : [];
    return UNI_EXTRA_HOSTS.concat(extra).some(d => {
      const dom = String(d || '').trim().toLowerCase();
      return dom && (h === dom || h.endsWith('.' + dom));
    });
  } catch (e) { return false; }
}

/* ---------- Archivio password cifrato locale (safeStorage) per la finestra UniMiB ---------- */
const uniVaultFile = () => path.join(app.getPath('userData'), 'uni-vault.json');
function readUniVault() {
  try {
    const v = JSON.parse(fs.readFileSync(uniVaultFile(), 'utf8'));
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  } catch (e) { return {}; }
}
function writeUniVault(data) {
  try { fs.writeFileSync(uniVaultFile(), JSON.stringify(data, null, 2)); return true; } catch (e) { return false; }
}
function getUniCred(origin) {
  if (!origin || !safeStorage.isEncryptionAvailable()) return null;
  const entry = readUniVault()[origin];
  if (!entry || !entry.enc) return null;
  try {
    const plain = safeStorage.decryptString(Buffer.from(entry.enc, 'base64'));
    const parsed = JSON.parse(plain);
    if (parsed && typeof parsed.pass === 'string') return { user: String(parsed.user || ''), pass: parsed.pass };
  } catch (e) {}
  return null;
}
function saveUniCred(origin, user, pass) {
  if (!origin || !pass || !safeStorage.isEncryptionAvailable()) return false;
  try {
    const enc = safeStorage.encryptString(JSON.stringify({ user: String(user || ''), pass: String(pass) })).toString('base64');
    const all = readUniVault();
    all[origin] = { enc, updatedAt: Date.now() };
    const ok = writeUniVault(all);
    if (ok) refreshUniMenu();
    return ok;
  } catch (e) { return false; }
}
function deleteUniCred(origin) {
  const all = readUniVault();
  if (!all[origin]) return false;
  delete all[origin];
  const ok = writeUniVault(all);
  if (ok) refreshUniMenu();
  return ok;
}

let uniPending = null, uniPendingTimer = null, uniPendingUser = null;
function clearUniPending() {
  clearTimeout(uniPendingTimer);
  uniPendingTimer = null;
  uniPending = null;
}
function uniSenderOrigin(e) {
  if (!uniWindow || uniWindow.isDestroyed() || e.sender !== uniWindow.webContents) return null;
  const u = (e.senderFrame && e.senderFrame.url) || '';
  if (!isUniUrl(u)) return null;
  try { return new URL(u).origin; } catch (err) { return null; }
}
function sendUniVaultPrompt() {
  if (!uniPending || !uniWindow || uniWindow.isDestroyed()) return;
  if (Date.now() - uniPending.at > 30000) { clearUniPending(); return; }
  uniWindow.webContents.send('uni-vault-prompt', {
    host: uniPending.host,
    user: uniPending.user,
    hasExisting: uniPending.hasExisting
  });
}

ipcMain.handle('uni-vault-get', (e) => {
  const origin = uniSenderOrigin(e);
  return origin ? getUniCred(origin) : null;
});
ipcMain.on('uni-vault-pending-user', (e, user) => {
  const origin = uniSenderOrigin(e);
  if (!origin || typeof user !== 'string' || !user.trim()) return;
  uniPendingUser = { origin, user: user.trim(), at: Date.now() };
});
ipcMain.on('uni-vault-pending', (e, payload) => {
  const origin = uniSenderOrigin(e);
  if (!origin || !payload || typeof payload.pass !== 'string' || !payload.pass) return;
  if (!safeStorage.isEncryptionAvailable()) return;
  let user = typeof payload.user === 'string' ? payload.user.trim() : '';
  if (!user && uniPendingUser && uniPendingUser.origin === origin && Date.now() - uniPendingUser.at < 120000) {
    user = uniPendingUser.user;
  }
  uniPendingUser = null;
  const cur = getUniCred(origin);
  if (cur && cur.user === user && cur.pass === payload.pass) { clearUniPending(); return; }
  let host = origin;
  try { host = new URL(origin).host; } catch (err) {}
  uniPending = { origin, host, user, pass: payload.pass, hasExisting: !!cur, at: Date.now() };
  clearTimeout(uniPendingTimer);
  uniPendingTimer = setTimeout(() => sendUniVaultPrompt(), 1200);
});
ipcMain.handle('uni-vault-save', (e) => {
  const origin = uniSenderOrigin(e);
  if (!origin || !uniPending) return { ok: false };
  const ok = saveUniCred(uniPending.origin, uniPending.user, uniPending.pass);
  clearUniPending();
  return { ok };
});
ipcMain.on('uni-vault-discard', (e) => {
  if (uniSenderOrigin(e)) clearUniPending();
});
let refreshUniMenu = () => {}; // ricostruisce il menu della finestra UniMiB (impostata in openUni)
/* Il mini e la finestra UniMiB stanno entrambi al livello più alto: in quel livello vince chi è stato
   portato davanti per ultimo, e la finestra UniMiB (che prende il focus) copriva il mini.
   Dopo ogni suo passaggio in primo piano riporto il mini davanti, senza dargli il focus. */
function raiseMini() {
  if (!miniWindow || miniWindow.isDestroyed() || !miniWindow.isVisible()) return;
  miniWindow.setAlwaysOnTop(true, 'screen-saver');
  miniWindow.moveTop();
}
function raiseUni() {
  if (!uniWindow || uniWindow.isDestroyed()) return;
  if (uniWindow.isMinimized()) uniWindow.restore();
  uniWindow.show();
  if (locked) { uniWindow.setAlwaysOnTop(true, 'screen-saver'); uniWindow.moveTop(); }
  uniWindow.focus();
  raiseMini();
}
function openUni() {
  if (uniWindow && !uniWindow.isDestroyed()) { raiseUni(); return; }
  const w = new BrowserWindow({
    width: 1280, height: 860, autoHideMenuBar: false, title: 'UniMiB',
    webPreferences: {
      partition: 'persist:unimib',
      preload: path.join(__dirname, 'uni-preload.js'),
      nodeIntegration: false, contextIsolation: true, sandbox: true
    }
  });
  uniWindow = w;
  const wc = w.webContents;
  // ogni volta che la finestra UniMiB torna davanti (clic, focus, ripristino) il mini si rimette sopra
  const keepMiniOnTop = () => { raiseMini(); setTimeout(raiseMini, 120); };
  w.on('focus', keepMiniOnTop);
  w.on('show', keepMiniOnTop);
  w.on('restore', keepMiniOnTop);
  let blockTitleTimer = null;
  const notifyBlocked = (url) => {
    try {
      const x = new URL(url);
      if (x.protocol !== 'http:' && x.protocol !== 'https:') return;
      const baseTitle = wc.getTitle() || 'UniMiB';
      w.setTitle('Dominio bloccato: ' + x.hostname);
      clearTimeout(blockTitleTimer);
      blockTitleTimer = setTimeout(() => { if (!w.isDestroyed()) w.setTitle(wc.getTitle() || baseTitle); }, 3500);
    } catch (e) {}
  };
  // link che si aprono in una nuova scheda: restano nella stessa finestra se consentiti, altrimenti bloccati
  wc.setWindowOpenHandler(({ url }) => { if (isUniUrl(url)) wc.loadURL(url); else notifyBlocked(url); return { action: 'deny' }; });
  const guard = (event, url, _inPlace, isMainFrame) => { if (!isUniUrl(url)) { event.preventDefault(); if (isMainFrame !== false) notifyBlocked(url); } };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.on('did-finish-load', () => {
    if (uniPending) {
      clearTimeout(uniPendingTimer);
      uniPendingTimer = setTimeout(() => sendUniVaultPrompt(), 250);
    }
  });
  // Niente barra del browser: indietro / avanti / ricarica con tastiera e tasti laterali del mouse
  const hist = wc.navigationHistory;
  const goBack = () => { if (hist ? hist.canGoBack() : wc.canGoBack()) { hist ? hist.goBack() : wc.goBack(); } };
  const goFwd = () => { if (hist ? hist.canGoForward() : wc.canGoForward()) { hist ? hist.goForward() : wc.goForward(); } };
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const k = input.key;
    if ((input.alt && k === 'ArrowLeft') || k === 'BrowserBack') { event.preventDefault(); goBack(); }
    else if ((input.alt && k === 'ArrowRight') || k === 'BrowserForward') { event.preventDefault(); goFwd(); }
    else if (k === 'F5' || (input.control && (k === 'r' || k === 'R'))) { event.preventDefault(); wc.reload(); }
    else if (input.alt && k === 'Home') { event.preventDefault(); wc.loadURL(UNI_HOME); }
  });
  w.on('app-command', (e, cmd) => {              // tasti laterali del mouse (Windows)
    if (cmd === 'browser-backward') goBack();
    else if (cmd === 'browser-forward') goFwd();
  });
  // Barra con pulsanti sempre visibile in cima alla finestra (ogni voce è un pulsante)
  const buildMenu = () => {
    const tpl = [
      { label: '\u2190 Indietro', click: goBack },
      { label: 'Avanti \u2192', click: goFwd },
      { label: '\u27F3 Ricarica', click: () => wc.reload() },
      { label: '\u2302 Home e-learning', click: () => wc.loadURL(UNI_HOME) }
    ];
    // Sottomenu "Mini": sceglie cosa mostrare (orologio o uno dei timer) senza uscire dallo schermo intero
    const esc = t => String(t).replace(/&/g, '&&');
    const sub = [{ label: 'Orologio', click: () => openMini({ mode: 'clock' }, { keepLock: true }) }];
    lastMiniState.forEach(it => {
      if (!it || !it.id) return;
      sub.push({ label: '\u23F1 ' + esc(it.label || 'Timer'), click: () => openMini({ mode: 'timer', id: it.id }, { keepLock: true }) });
    });
    if (miniWindow && !miniWindow.isDestroyed()) {
      const vis = miniWindow.isVisible();
      sub.push({ type: 'separator' });
      sub.push({
        label: vis ? 'Nascondi mini' : 'Mostra mini',
        click: () => { if (!miniWindow || miniWindow.isDestroyed()) return; if (vis) miniWindow.hide(); else { miniWindow.showInactive(); raiseMini(); } }
      });
      sub.push({ label: 'Chiudi mini', click: closeMini });
    }
    tpl.push({ label: '\u25A3 Mini', submenu: sub });
    const pwSub = [{ label: 'Compila nella pagina', click: () => wc.send('uni-vault-fill') }];
    const savedOrigins = Object.keys(readUniVault());
    if (savedOrigins.length) {
      pwSub.push({ type: 'separator' });
      savedOrigins.forEach(orig => {
        const cred = getUniCred(orig);
        let label = orig.replace(/^https:\/\//, '');
        if (cred && cred.user) label += ' (' + cred.user + ')';
        pwSub.push({ label: 'Elimina ' + esc(label), click: () => deleteUniCred(orig) });
      });
    } else {
      pwSub.push({ label: 'Nessuna password salvata', enabled: false });
    }
    tpl.push({ label: 'Password', submenu: pwSub });
    w.setMenu(Menu.buildFromTemplate(tpl));
    w.setMenuBarVisibility(true);
  };
  refreshUniMenu = () => { if (!w.isDestroyed()) buildMenu(); };
  buildMenu();
  w.on('closed', () => {
    clearTimeout(blockTitleTimer);
    clearUniPending();
    uniPendingUser = null;
    uniWindow = null;
    miniKeepLock = false;
    refreshUniMenu = () => {};
    if (miniWindow && !miniWindow.isDestroyed() && !miniWindow.isVisible()) miniWindow.showInactive();
    if (locked && mainWindow && !mainWindow.isDestroyed()) { mainWindow.setAlwaysOnTop(true, 'screen-saver'); mainWindow.focus(); }
  });
  w.loadURL(UNI_HOME);
  if (locked) raiseUni();
}
ipcMain.on('open-uni', () => { if (mainWindow && !mainWindow.isDestroyed()) openUni(); });

/* ---------- Login OAuth di Spotify in finestra isolata ----------
   La pagina di accesso di Spotify non deve aprirsi in mainWindow (che ha nodeIntegration: true),
   quindi viene aperta in una finestra sandbox dedicata e il codice OAuth torna via IPC. */
let authWindow = null;
ipcMain.handle('spotify-auth', (e, authUrl) => new Promise((resolve) => {
  if (typeof authUrl !== 'string' || !authUrl.startsWith('https://accounts.spotify.com/authorize?')) {
    return resolve({ error: 'invalid-url' });
  }
  if (authWindow && !authWindow.isDestroyed()) authWindow.close();

  let settled = false;
  const finish = (res) => {
    if (settled) return;
    settled = true;
    if (w && !w.isDestroyed()) w.close();
    resolve(res);
  };

  const w = new BrowserWindow({
    width: 520, height: 720,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    autoHideMenuBar: true,
    title: 'Accedi a Spotify',
    webPreferences: { partition: 'persist:spotify', nodeIntegration: false, contextIsolation: true, sandbox: true }
  });
  authWindow = w;
  if (locked) { w.setAlwaysOnTop(true, 'screen-saver'); w.moveTop(); }

  const attachGuards = (wc) => {
    const checkRedirect = (event, url) => {
      if (!url.startsWith('https://127.0.0.1/')) return;
      event.preventDefault();
      try {
        const sp = new URL(url).searchParams;
        finish({ code: sp.get('code') || '', error: sp.get('error') || '' });
      } catch (err) {
        finish({ error: 'invalid-redirect' });
      }
    };
    wc.on('will-navigate', checkRedirect);
    wc.on('will-redirect', checkRedirect);
    wc.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://127.0.0.1/')) {
        try {
          const sp = new URL(url).searchParams;
          finish({ code: sp.get('code') || '', error: sp.get('error') || '' });
        } catch (err) {
          finish({ error: 'invalid-redirect' });
        }
        return { action: 'deny' };
      }
      if (!/^https:\/\//i.test(url)) return { action: 'deny' };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          parent: w,
          autoHideMenuBar: true,
          webPreferences: { partition: 'persist:spotify', nodeIntegration: false, contextIsolation: true, sandbox: true }
        }
      };
    });
    wc.on('did-create-window', (child) => {
      if (locked) child.setAlwaysOnTop(true, 'screen-saver');
      attachGuards(child.webContents);
    });
  };

  attachGuards(w.webContents);
  w.on('closed', () => {
    if (authWindow === w) authWindow = null;
    if (locked && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(true, 'screen-saver');
      mainWindow.focus();
    }
    finish({ canceled: true });
  });
  w.loadURL(authUrl);
}));

/* ---------- Eccezione per Spotify / Pear Desktop ----------
   A schermo intero l'orologio sta davanti a tutto. Cliccando il player di Spotify o Pear, l'orologio
   smette di stare "sempre in primo piano" (resta comunque a schermo intero) e la musica gli passa davanti.
   Mentre l'eccezione è attiva un piccolo processo PowerShell legge quale app è in primo piano:
   se per circa 1,5 secondi non è né Spotify né Pear né l'orologio, il blocco riprende subito.
   Il blocco riprende anche quando:
   - l'orologio riprende il focus (Alt+Tab, clic sulla barra delle applicazioni...),
   - scatta una sveglia/timer, o l'orologio viene minimizzato/nascosto,
   - il controllo non riesce a partire: in quel caso, dopo MUSIC_FALLBACK_MS (piano B). */
const exeName = (p) => path.basename(String(p)).replace(/\.exe$/i, '').toLowerCase();
function musicProcNames() {
  const names = new Set(['spotify', 'youtube music', 'pear desktop', 'pear', exeName(process.execPath)]);
  try { pearCandidates().forEach(p => names.add(exeName(p))); } catch (e) {}
  return names;
}
/* PowerShell: ogni 0,5 s scrive il nome del processo della finestra in primo piano */
const FG_SCRIPT = [
  'Add-Type @"',
  'using System; using System.Runtime.InteropServices;',
  'public class FG {',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '}',
  '"@',
  'while ($true) {',
  '  $n = ""',
  '  try { $p = [uint32]0; [void][FG]::GetWindowThreadProcessId([FG]::GetForegroundWindow(), [ref]$p); $n = [System.Diagnostics.Process]::GetProcessById($p).ProcessName } catch {}',
  '  [Console]::Out.WriteLine($n); [Console]::Out.Flush()',
  '  Start-Sleep -Milliseconds 500',
  '}'
].join('\n');

let fgProc = null, fgBad = 0, fgGotData = false, fgCheckTimer = null;

function stopFgWatcher() {
  clearTimeout(fgCheckTimer); fgCheckTimer = null;
  if (fgProc) { const p = fgProc; fgProc = null; try { p.kill(); } catch (e) {} }
}
function resetMusicPass() { // azzera lo stato senza toccare la finestra
  musicPass = false;
  passExtra = false;
  clearTimeout(quickTimer); quickTimer = null;
  clearTimeout(musicPassTimer); musicPassTimer = null;
  stopFgWatcher();
}
function endMusicPass() {
  const was = musicPass;
  resetMusicPass();
  if (was && locked && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
  }
}
function relockFromMusic() { // l'orologio torna davanti
  endMusicPass();
  if (locked && mainWindow && !mainWindow.isDestroyed()) { mainWindow.moveTop(); mainWindow.focus(); }
}
function startMusicFallback() {
  clearTimeout(musicPassTimer);
  musicPassTimer = setTimeout(() => { if (musicPass) relockFromMusic(); }, MUSIC_FALLBACK_MS);
}
function startFgWatcher() {
  if (fgProc) return;
  if (process.platform !== 'win32') { startMusicFallback(); return; }
  clearTimeout(musicPassTimer); musicPassTimer = null;
  fgBad = 0; fgGotData = false;
  const allowed = musicProcNames();
  let buf = '';
  try {
    const b64 = Buffer.from(FG_SCRIPT, 'utf16le').toString('base64');
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    fgProc = p;
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (chunk) => {
      fgGotData = true;
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const name = buf.slice(0, i).trim().toLowerCase();
        buf = buf.slice(i + 1);
        if (!musicPass || fgProc !== p) return;
        if (!name) continue;                        // nessuna finestra attiva (transizione): si ignora
        if (allowed.has(name) || (passExtra && QS_PROCS.has(name))) { fgBad = 0; continue; }
        if (++fgBad >= 3) { relockFromMusic(); return; } // ~1,5 s su un'altra app (non scatta con un Alt+Tab veloce)
      }
    });
    const gone = () => { if (fgProc === p) { fgProc = null; if (musicPass) startMusicFallback(); } };
    p.on('error', gone);
    p.on('exit', gone);
    // se dopo 10 s non è arrivato nulla, il controllo non funziona: piano B
    fgCheckTimer = setTimeout(() => {
      if (fgProc === p && !fgGotData) { stopFgWatcher(); if (musicPass) startMusicFallback(); }
    }, 10000);
  } catch (e) { fgProc = null; startMusicFallback(); }
}

ipcMain.on('music-pass', () => {
  if (!locked || !mainWindow || mainWindow.isDestroyed()) return;
  musicPass = true;
  fgBad = 0;
  mainWindow.setAlwaysOnTop(false);
  startFgWatcher();
});

/* ---------- App di musica in esecuzione, pannello rapido e stato di sistema ---------- */
/* Quali app di musica sono aperte (processi di Windows): l'orologio mostra l'icona di avvio solo per quelle chiuse */
ipcMain.handle('apps-running', () => new Promise((resolve) => {
  if (process.platform !== 'win32') return resolve(null);
  execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
    if (err || !out) return resolve(null);
    const set = new Set();
    out.split(/\r?\n/).forEach((l) => { const m = /^"([^"]+)"/.exec(l); if (m) set.add(m[1].toLowerCase()); });
    const pear = ['youtube music.exe', 'pear desktop.exe', 'pear.exe'];
    try { pearCandidates().forEach((p) => pear.push(path.basename(p).toLowerCase())); } catch (e) {}
    resolve({ spotify: set.has('spotify.exe'), pear: pear.some((n) => set.has(n)) });
  });
}));

/* Pannello rapido di Windows (Win+A): simula la scorciatoia. A schermo intero l'orologio si toglie un momento
   dal "sempre in primo piano" (stesso meccanismo di music-pass) e il blocco riprende quando il pannello si chiude. */
const QS_PROCS = new Set(['shellhost', 'shellexperiencehost']); // processi che ospitano il pannello rapido (Windows 11)
const WINA_SCRIPT = String.raw`Add-Type @"
using System; using System.Runtime.InteropServices;
public class KB {
  [DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, uint f, UIntPtr e);
}
"@
[KB]::keybd_event(0x5B,0,0,[UIntPtr]::Zero)
[KB]::keybd_event(0x41,0,0,[UIntPtr]::Zero)
[KB]::keybd_event(0x41,0,2,[UIntPtr]::Zero)
[KB]::keybd_event(0x5B,0,2,[UIntPtr]::Zero)`;
function sendWinA() {
  if (process.platform !== 'win32') return;
  try {
    const b64 = Buffer.from(WINA_SCRIPT, 'utf16le').toString('base64');
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
      { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } catch (e) {}
}
ipcMain.on('open-quick-settings', () => {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (locked && win) {
    musicPass = true; passExtra = true; fgBad = 0;
    win.setAlwaysOnTop(false);
    startFgWatcher();
    clearTimeout(quickTimer);
    quickTimer = setTimeout(() => { if (passExtra) relockFromMusic(); }, 45000); // sicurezza: dopo 45 s il blocco riprende comunque
  }
  setTimeout(sendWinA, locked ? 150 : 0);
});

/* Stato di sistema (batteria, Wi-Fi/Ethernet, Bluetooth) letto con un solo PowerShell, con cache.
   Wi-Fi: connesso = scheda attiva (non serve netsh). SSID e segnale vengono da netsh se disponibile (da Windows 11 24H2 richiede i servizi di
   localizzazione attivi); altrimenti il nome rete viene dal profilo di connessione e il segnale resta sconosciuto (-1). */
const SYS_SCRIPT = String.raw`$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$o = [ordered]@{ bat = $null; wifi = $null; eth = $false; bt = $null }
try {
  $b = Get-CimInstance Win32_Battery | Select-Object -First 1
  if ($b) { $o.bat = @{ level = [int]$b.EstimatedChargeRemaining; plugged = (@(1,4,5) -notcontains [int]$b.BatteryStatus) } }
} catch {}
try {
  $ad = @(Get-NetAdapter -Physical)
  $w = $ad | Where-Object { $_.PhysicalMediaType -match '802\.11' -or $_.InterfaceDescription -match 'Wi-?Fi|Wireless|WLAN|802\.11' -or $_.Name -match 'Wi-?Fi|WLAN|Wireless' } | Select-Object -First 1
  $o.eth = [bool]($ad | Where-Object { $_.Status -eq 'Up' -and $_.PhysicalMediaType -eq '802.3' -and $_.InterfaceDescription -notmatch 'Wi-?Fi|Wireless|WLAN' })
  if ($w) {
    $up = ($w.Status -eq 'Up')
    $wf = @{ present = $true; up = $up; connected = $up; ssid = ''; signal = -1 }
    if ($up) {
      foreach ($l in (netsh wlan show interfaces)) {
        if ($l -match '^\s+SSID\s*:\s*(.+)$') { $wf.ssid = $Matches[1].Trim() }
        elseif ($l -match ':\s*(\d{1,3})%\s*$') { $wf.signal = [int]$Matches[1] }
      }
      if (-not $wf.ssid) { $p = Get-NetConnectionProfile -InterfaceAlias $w.Name | Select-Object -First 1; if ($p) { $wf.ssid = $p.Name } }
    }
    $o.wifi = $wf
  }
} catch {}
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $at = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' })[0]
  function Aw($t, $rt) { $n = $at.MakeGenericMethod($rt).Invoke($null, @($t)); [void]$n.Wait(-1); $n.Result }
  [void][Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime]
  [void][Windows.Devices.Radios.RadioAccessStatus, Windows.System.Devices, ContentType = WindowsRuntime]
  [void](Aw ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus]))
  $rs = Aw ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
  $r = $rs | Where-Object { $_.Kind -eq 'Bluetooth' } | Select-Object -First 1
  if ($r) {
    $on = ($r.State -eq 'On'); $dev = @()
    if ($on) {
      $names = @{}
      Get-PnpDevice -Class Bluetooth | Where-Object { $_.InstanceId -match '^BTH(ENUM|LE)\\DEV_' } | ForEach-Object {
        $c = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName '{83DA6326-97A6-4088-9453-A1923F573B29} 15').Data
        if ($c -eq $true -and $_.FriendlyName) { $names[$_.FriendlyName] = 1 }
      }
      $dev = @($names.Keys)
    }
    $o.bt = @{ on = $on; devices = $dev }
  }
} catch {}
[Console]::Out.WriteLine(($o | ConvertTo-Json -Depth 4 -Compress))`;
let sysCache = null, sysAt = 0, sysBusy = null;
function getSys(force) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  if (sysBusy) return sysBusy;
  if (sysCache && Date.now() - sysAt < (force ? 8000 : 25000)) return Promise.resolve(sysCache);
  sysBusy = new Promise((resolve) => {
    let out = '', done = false, p = null, to = null;
    const fin = () => {
      if (done) return;
      done = true; clearTimeout(to);
      try { sysCache = JSON.parse(out.trim().split(/\r?\n/).pop()); sysAt = Date.now(); } catch (e) {}
      sysBusy = null; resolve(sysCache);
    };
    try {
      const b64 = Buffer.from(SYS_SCRIPT, 'utf16le').toString('base64');
      p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (c) => { out += c; });
      p.on('error', fin); p.on('close', fin);
      to = setTimeout(() => { try { p.kill(); } catch (e) {} fin(); }, 25000);
    } catch (e) { fin(); }
  });
  return sysBusy;
}
ipcMain.handle('sys-status', (e, force) => getSys(!!force));

ipcMain.on('set-fullscreen', (event, makeFullscreen) => {
  resetMusicPass();
  locked = !!makeFullscreen;
  mainWindow.setKiosk(locked);
  mainWindow.setAlwaysOnTop(locked, 'screen-saver');
});

/* Mini orologio: UNA sola finestra mini, che mostra l'orologio oppure un timer/pomodoro a scelta.
   La finestra principale pubblica lo stato dei timer, il mini disegna quello scelto e rimanda i comandi. */
ipcMain.on('mini-state', (e, st) => {
  lastMiniState = Array.isArray(st) ? st : [];
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.webContents.send('mini-state', lastMiniState);
  refreshUniMenu();
});
ipcMain.handle('mini-get-state', () => lastMiniState);
ipcMain.handle('mini-get-target', () => miniTarget);
ipcMain.on('mini-cmd', (e, c) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('timer-cmd', c);
});

/* Timer o sveglia in corso: porta l'orologio davanti (chiudendo il mini, se aperto) */
ipcMain.on('ring-alert', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  resetMusicPass(); // una sveglia ha sempre la precedenza
  closeSaverWindows();
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.focus();
  if (!locked) mainWindow.setAlwaysOnTop(false);
  mainWindow.flashFrame(true);
  mainWindow.once('focus', () => { if (!mainWindow.isDestroyed()) mainWindow.flashFrame(false); });
});

/* Percorsi tipici di Pear Desktop (YouTube Music): prima quello salvato, poi quelli standard */
function pearCandidates() {
  const local = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  return [
    readSettings().pearPath,
    path.join(local, 'Programs', 'youtube-music', 'YouTube Music.exe'),
    path.join(pf, 'YouTube Music', 'YouTube Music.exe'),
  ].filter(Boolean);
}

/* Avvia Pear Desktop (se è già aperto Windows lo porta davanti) */
ipcMain.handle('launch-pear', async () => {
  let exe = pearCandidates().find(p => fs.existsSync(p));
  if (!exe) {
    // Non trovato: chiede all'utente dove si trova e ricorda la scelta
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Seleziona l\'eseguibile di Pear Desktop (YouTube Music)',
      properties: ['openFile'],
      filters: [{ name: 'Applicazioni', extensions: ['exe'] }]
    });
    if (r.canceled) return { ok: false, canceled: true };
    if (!r.filePaths[0]) return { ok: false, error: 'not-found' };
    exe = r.filePaths[0];
    try {
      fs.writeFileSync(settingsFile(), JSON.stringify(Object.assign(readSettings(), { pearPath: exe })));
    } catch (e) {}
  }
  const err = await shell.openPath(exe);
  return { ok: !err, error: err };
});

ipcMain.handle('update-status', () => updateReady);
ipcMain.on('restart-app', () => {
  if (shellUpdate) {
    isForceClosing = true;                  // senza questo l'overlay di chiusura bloccherebbe l'installazione
    autoUpdater.quitAndInstall(false, true); // installa e riavvia
  } else {
    app.relaunch(); app.exit(0);
  }
});

/* Istanza singola solo in modalità app: lo screensaver deve poter partire anche con l'app aperta */
const gotLock = MODE !== 'app' || app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  if (!gotLock) return;
  if (MODE === 'preview') { app.quit(); return; }
  if (MODE === 'saver') { startScreensaver(); return; }
  if (MODE === 'config') { openSettings(); return; }

  createWindow();
  startEyeWatch();
  powerMonitor.on('shutdown', () => { isForceClosing = true; app.quit(); });
  setTimeout(checkLiveUpdate, 8000);
  setInterval(checkLiveUpdate, 6 * 60 * 60 * 1000);
  setTimeout(checkShellUpdate, 15000);
  setInterval(checkShellUpdate, 6 * 60 * 60 * 1000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => { isForceClosing = true; });
app.on('will-quit', stopFgWatcher);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
