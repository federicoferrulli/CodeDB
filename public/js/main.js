import { chiediConferma } from './conferma.js';
'use strict';

import '../arc/ui.js';

import { state } from './state.js';
import { onTabChange } from './tabs.js';
import { $, migraChiave, initToolbarDropdown } from './utils.js';
import { initUml, loadUml } from './uml.js';
import { initGraph3d, loadGraph3d, pausaGrafo3d } from './graph3d.js';
import { initConnection } from './connection.js';
import { initConnManager } from './connmanager.js';
import { renderTabBar } from './tabbar.js';
import { renderWorkspace } from './workspace.js';
import { initDbTree } from './dbtree.js';
import { initSchemaOps } from './schema-ops.js';
import { initGrid, runQuery as runDataQuery, leggiStatoFiltro } from './grid.js';
import { initCellSelect } from './cellselect.js';
import { initInlineEdit } from './inlineEdit.js';
import { initFkVista } from './fk-vista.js';
import { initInsert } from './insert.js';
import { initGeoMap } from './geomap.js';
import { initGeoMulti } from './geomulti.js';
import { initDetails, loadDetails } from './details.js';
import { initLive, startWatch } from './live.js';
import { initResponsive } from './responsive.js';
import { initExportImport } from './exportimport.js';
import { initTransfers } from './transfers.js';
import { initVault } from './vault.js';
import { initAuth } from './auth.js';
import { initQueryTab, loadQueryTab } from './query-tab.js';
import { initBackupManager } from './backupmanager.js';
import { initAuditLog } from './auditlog.js';
import { initMcpPanel } from './mcp-panel.js';
import { initAppSettingsPanel } from './app-settings-panel.js';
import { initHealth } from './health.js';
import { initSessions } from './sessions.js';
import { initSessionPersistence } from './session-restore.js';
import { ensureActiveCollLoaded } from './colltabs.js';
import { initSplitView, splitInPrimoPiano, contestoPaneAFuoco, mostraPannelliAffiancati } from './splitview.js';
import { initAdminRbac } from './admin-rbac.js';
import { initPendingQueries } from './pending-queries.js';
import { initScriptRun } from './script-run.js';
import { initPassphrase } from './passphrase.js';
import { initOnboarding } from './onboarding.js';
import { initAbout } from './about.js';
import { initTheme } from './theme.js';
import { initFeedback } from './feedback.js';
import { initScorciatoie } from './scorciatoie-ui.js';
import { initPalette } from './palette.js';
import { scaldaEcharts } from './chart-runtime.js';
import { contestoIncorporato, preparaPannelloIncorporato } from './pane-runtime.js';
import { snapshotQueryView } from './query-tab.js';
import { queryDocument } from './query-document.js';
import { initDocumentSwitcher } from './document-switcher.js';
import { setPaneView, scegliPannelloDaAffiancare, raggiungiPannelloAttivo } from './splitview.js';

preparaPannelloIncorporato();
$('#workspace-active-pane-btn')?.addEventListener('click', raggiungiPannelloAttivo);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('Registrazione Service Worker fallita:', err);
    });
  });
}


export function setView(view) {
  // Con la Split-View aperta le viste non sono alternative ai pannelli, sono
  // alternative FRA LORO su un pannello: Dettagli, UML e Query descrivono una
  // collection, e quella da descrivere è quella del pannello a fuoco. La tab
  // "Affiancati" riporta ai pannelli.
  // Solo se l'area affiancata è il coll-tab ATTIVO: i pannelli restano vivi
  // anche mentre si guarda un'altra collection, ma da lì non devono più
  // decidere né la vista né il bersaglio.
  if (splitInPrimoPiano()) {
    if (view === 'split' || view === 'data') {
      // I pannelli sono la vista dati: "Dati" non ha una griglia propria da
      // mostrare qui (la sua tab è nascosta, vedi applyViewTabsFor).
      view = 'split';
      mostraPannelliAffiancati(true);
    } else {
      setPaneView(null, view);
      return;
    }
  } else if (view === 'split') {
    return; // nessuna area affiancata da mostrare
  }

  state.view = view;
  document.querySelectorAll('.view-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === view);
    t.setAttribute('aria-pressed', String(t.dataset.view === view));
  });
  document.querySelectorAll('.view-menu-item').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  // Il pulsante "Visualizza" fa da tab per le due viste che ospita: quando una è
  // attiva ne prende il nome ed è evidenziato come gli altri tab, altrimenti chi
  // guarda l'UML non avrebbe alcun indizio di dove si trova.
  const menuBtn = $('#view-menu-btn');
  if (menuBtn) {
    const voce = document.querySelector(`.view-menu-item[data-view="${view}"]`);
    menuBtn.classList.toggle('active', !!voce);
    const full = $('#view-menu-label');
    const short = menuBtn.querySelector('.tab-label-short');
    if (full) full.textContent = voce ? voce.dataset.label : 'Visualizza';
    if (short) short.textContent = voce ? voce.dataset.short : 'Vista';
  }
  $('#view-data').classList.toggle('hidden', view !== 'data');
  $('#view-details').classList.toggle('hidden', view !== 'details');
  $('#view-uml').classList.toggle('hidden', view !== 'uml');
  $('#view-graph3d').classList.toggle('hidden', view !== 'graph3d');
  $('#view-query').classList.toggle('hidden', view !== 'query');
  if (view !== 'graph3d') pausaGrafo3d();
  if (view === 'details') loadDetails();
  if (view === 'uml') loadUml(false);
  if (view === 'graph3d') loadGraph3d(false);
  if (view === 'query') loadQueryTab();
  contestoIncorporato?.onContext(state.db, state.coll, view);
}

document.addEventListener('click', (e) => {
  const tab = e.target.closest('.view-tab, .view-menu-item');
  if (tab && tab.dataset.view) {
    setView(tab.dataset.view);
  }
});

// Maniglie di ridimensionamento orizzontale: ogni .resizer ridimensiona
// l'elemento indicato da data-resize; la larghezza è ricordata in localStorage.
function initResizers() {
  const navigator = $('#navigator');
  const connections = $('#conn-sidebar');
  const maximum = () => Math.max(100, navigator.clientHeight - 100);
  const setHeight = value => navigator.style.setProperty('--connections-height', `${Math.min(maximum(), Math.max(100, value))}px`);
  rendiTrascinabile($('#navigator-divider'), {
    asse: 'y', etichetta: 'Spazio delle connessioni nel navigatore', controllato: connections,
    minimo: () => 100, massimo: maximum, inizio: () => connections.getBoundingClientRect().height,
    sposta: (delta, height) => setHeight(height + delta),
  });
  document.querySelectorAll('.resizer[data-resize]').forEach((rz) => {
    const el = rz.dataset.resize === 'conn-sidebar' ? navigator : document.getElementById(rz.dataset.resize) || (rz.dataset.resize === 'query-sidebar' ? $('#query-schema-sidebar') : null);
    if (!el) return;
    // Prefisso unificato con recupero del valore precedente (CDB-64).
    const key = migraChiave(`width:${rz.dataset.resize}`, `gui-db:width:${rz.dataset.resize}`);
    const saved = localStorage.getItem(key);
    if (saved) {
      el.style.width = saved;
    }
    // Il gesto sta in `maniglia.js`: prima questo ascoltava `mousedown`, cioe'
    // un evento che il dito e la penna non producono — la barra laterale non
    // si poteva ridimensionare a tocco, e nulla lo diceva.
    rendiTrascinabile(rz, {
      asse: 'x',
      etichetta: `Larghezza ${el.querySelector('.sidebar-title, h3')?.textContent.trim() || 'navigatore'}`,
      controllato: el, minimo: () => 150, massimo: () => window.innerWidth * 0.45,
      inizio: () => el.getBoundingClientRect().width,
      sposta: (dx, larghezzaIniziale) => {
        el.style.width = `${Math.min(Math.max(150, larghezzaIniziale + dx), window.innerWidth * 0.45)}px`;
      },
      fine: () => localStorage.setItem(key, el.style.width),
    });
  });
}

import { refreshLucideIcons } from './utils.js';
import { rendiTrascinabile } from './maniglia.js';

// Cambio del tab attivo (switch o chiusura): ri-render di barra e workspace.
// ensureActiveCollLoaded carica i dati del coll-tab attivo dei tab ripristinati
// da una sessione (sui tab normali non fa nulla: i dati sono già in memoria).
onTabChange(() => {
  renderTabBar();
  renderWorkspace();
  ensureActiveCollLoaded();
  refreshLucideIcons();
});

// Menu "Impostazioni" in fondo alla barra connessioni: unico ingresso a backup,
// storico, salute, utenti, passphrase, guida e informazioni. Ha preso il posto
// del menu ⋮ nell'header e dei bottoncini della dock, che ripetevano in parte
// gli stessi comandi in due punti diversi dello schermo.
function initSettingsMenu() {
  document.dispatchEvent(new Event('codedb:settings-ready'));
}

// Per primo: con RBAC attivo la schermata di accesso deve comparire prima che
// gli altri moduli inizino a parlare col server.
if (!contestoIncorporato) initAuth();
initToolbarDropdown('#view-menu-btn', '#view-menu'); // menu "Visualizza" (UML, Grafo 3D)
initUml();
initGraph3d();
if (!contestoIncorporato) { initConnection(); initConnManager(); }
initDbTree();
initSchemaOps();
initGrid();
initCellSelect();
initInlineEdit();
initFkVista();
initInsert();
initGeoMap();
initGeoMulti();
initDetails();
initLive();
initResizers();
if (!contestoIncorporato) initDocumentSwitcher();
initResponsive();
initFeedback();
initExportImport();
initTransfers();
if (!contestoIncorporato) initVault();
initQueryTab();
if (!contestoIncorporato) { initBackupManager(); initAuditLog(); initMcpPanel(); initAppSettingsPanel(); initHealth(); initSessions(); initAdminRbac(); }
initPendingQueries();
initScriptRun();
if (!contestoIncorporato) initPassphrase();
if (!contestoIncorporato) initSessionPersistence();
initSplitView();
$('#workspace-split-btn')?.addEventListener('click', e => scegliPannelloDaAffiancare(e.currentTarget));
if (!contestoIncorporato) { initSettingsMenu(); initAbout(); }
initScorciatoie();
if (!contestoIncorporato) initPalette();
// Presto: lo script in linea dell'`<head>` ha già dipinto la palette giusta,
// ma il CSS di un tema PERSONALIZZATO lo conosce solo questo modulo — prima
// che lo aggiunga si vede la sola base, e più tardi lo si vedrebbe cambiare
// sotto gli occhi.
if (!contestoIncorporato) initTheme();
// Per ultima: decide da sé se aprirsi (primo avvio o dopo un aggiornamento) e
// deve trovare il resto dell'interfaccia già montato, perché il tour indica
// elementi reali e salta quelli che non ci sono.
if (!contestoIncorporato) initOnboarding();

// A interfaccia montata e a macchina ferma: la libreria dei grafici pesa 1,1 MB
// e compilarla costa ~250 ms, che senza questo si pagano fra il clic su 📈 e la
// comparsa della finestra (286 ms contro 34 a libreria già calda).
if (!contestoIncorporato) scaldaEcharts();

// Stato iniziale: nessun tab aperto, schermata di benvenuto.
renderTabBar();
renderWorkspace();
refreshLucideIcons();
if (contestoIncorporato) {
  $('#view-data > .toolbar').append($('#live-badge'), $('#polling-toggle'));
  contestoIncorporato.riprendi = async item => {
    const script = await import('./script-run.js');
      if (item.kind === 'script' && script.knowsScriptRun(item.runId)) {
      script.focusScriptRun(item.runId);
      if (item.status === 'paused') return script.resumeScript(item.runId);
        return;
      }
      const query = await import('./query-tab.js');
      if (contestoIncorporato.dirty() && $('#query-editor-input').value !== item.code
        && !await chiediConferma('Sostituire la query non salvata con quella del registro?')) return;
      $('#query-editor-input').value = item.code;
    $('#query-editor-input').dispatchEvent(new Event('input'));
      $('#query-target-engine').value = item.engine;
      query.setQueryTarget(item.db, item.coll);
      if (item.kind !== 'script' && item.status !== 'running') return query.runQuery();
  };
  contestoIncorporato.setView = setView;
  contestoIncorporato.snapshot = () => ({ ...queryDocument(), ...snapshotQueryView(),
    code: $('#query-editor-input').value, engine: $('#query-target-engine').value });
  contestoIncorporato.dataSnapshot = () => {
    const filtro = leggiStatoFiltro();
    return { ...state, filter: $('#filter-input').value, filterMode: filtro.modo,
      quickSearch: filtro.rapido, advancedCondition: filtro.condizione, sort: $('#sort-input').value,
      pageSize: $('#page-size').value, infiniteScroll: $('#infinite-toggle').checked };
  };
  contestoIncorporato.refresh = runDataQuery;
  contestoIncorporato.dirty = () => !!queryDocument()?.dirty || !!state.editDrafts?.size || !!document.querySelector('td.editing, .overlay:not(.hidden)[data-unsaved]');
  contestoIncorporato.writing = () => !!state.writesInFlight;
  contestoIncorporato.ready = true;
  contestoIncorporato.onReady();
  if (state.coll) {
    if (!contestoIncorporato.data?.caricato) runDataQuery({ auto: true });
    startWatch();
  }
}

if (!contestoIncorporato) window.CodeDBShell?.postMessage(JSON.stringify({ op: 'ready' }));
