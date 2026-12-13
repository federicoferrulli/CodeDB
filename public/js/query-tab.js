import { state } from './state.js';
import { feedbackQuery } from './feedback.js';
import { eseguiQueryConRipresa } from './trasporto.js';
import { renderDataEmpty } from '../arc/ui.js';
import { configuraColonne } from './table-resize.js';
import { activeTab, tabs } from './tabs.js';
import { initNativeTargets, renderNativeTargets } from './query-native.js';
import { initMongosh, renderMongosh, risultatoMongosh } from './query-mongosh.js';
import { queryDocument, documentoVisibile } from './query-document.js';
import { $, emit, displayValue, displayValueBreve, ejsonKind, initToolbarDropdown, buildJsonNode, esc, showSkeletonGrid, toast, isForActiveTab, isSqlType, lucideIconHtml as ICO, refreshLucideIcons, scaricaFile, notifica } from './utils.js';
import { initSnippetManager } from './snippet-manager.js';
import { serializzaJsonStandard } from './export-json.js';
import { attaccaPuliziaRicerca, sincronizzaPuliziaRicerca } from './ricerca-clear.js';
import { trackPending, markPaused } from './pending-queries.js';
import { SqlChunker, formatBytes } from './sql-chunker.js';
import { azioneApriFileQuery, nomeFileSalvaQuery, usaChunkingSql } from './query-file.js';
import { highlightQueryCode } from './query-highlighter.js';
import { intervalloErroreQuery } from './query-error.js';
import { isScript, countStatements } from './sql-split.js';
import { runScript, runScriptAndWait, abortScript, interrompiRunScript, isScriptActive, nascondiPannelloScript } from './script-run.js';
import { initQeHistory, registraEsecuzione, aggiornaEsecuzione, connCorrente } from './qe-history.js';
import { refreshDbTree } from './dbtree.js';
import { formatCode, minifyCode } from './query-formatter.js';
import {
  attachEditorAutocomplete, invalidaSchemaIntellisense, ripiegoLingua, dbmsCorrente,
} from './autocomplete.js';
import { motoreDalTesto } from './intellisense.js';
import { quotaIdentificatore, quotaSempre } from './sql-dialetti.js';
// Il modulo unico della griglia: la stessa aritmetica e lo stesso corpo della
// vista Dati (vedi griglia.js).
import { capacita, finestraVirtuale, vaVirtualizzata, disegnaCorpo, altezzaRigaGriglia } from './griglia.js';
import { rendiTrascinabile } from './maniglia.js';
import { toggleDrawer, closeDrawers } from './responsive.js';
import { aggiornaLint, agganciaLint } from './json-lint.js';
import {
  initQueryEditor, aggiornaNumeriRiga, segnalaRigaErrore, rigaDaMessaggio, selezioneEditor,
  segnalaErroreQuery, aggiornaSegnalazioneErrore,
} from './query-editor.js';
import { initCharts, renderChart, resizeChart, clearChart } from './charts.js';
import {
  initQueryMap, renderQueryMap, resizeQueryMap, clearQueryMap, aggiornaPulsanteMappa,
} from './query-map.js';
import { ordinaRigheMultiple, larghezzeColonne, colonneRisultato, LARGH_MIN } from './table-cols.js';
import { segnaTraguardo } from './onboarding-stato.js';
import { rendiCellaGeometrica, aperturaSolaLettura } from './cella-geometria.js';
import { preparaTransizioneTab } from './tab-motion.js';

const escapeHtml = esc;

let activeViewMode = 'table'; // 'table' | 'json' | 'chart' | 'map'
let currentResults = [];
// Colonne DICHIARATE dall'ultimo result set mostrato. Vivono accanto alle
// righe perche' descrivono lo stesso result set: dedurle di nuovo dalle righe,
// a valle, e' proprio il difetto che le faceva sparire quando le righe erano
// zero.
let currentColumns = [];
let currentMetrics = ['idle'];
let currentErrorMark = null;
const movimentoRidotto = window.matchMedia('(prefers-reduced-motion: reduce)');

/** Associa la risposta al testo eseguito, compresi trim e selezione nell'editor. */
export function contestoErroreQuery(code, soloSelezione = false) {
  const editor = $('#query-editor-input');
  const testo = editor?.value || '';
  const selezione = testo.slice(editor?.selectionStart || 0, editor?.selectionEnd || 0);
  let offset = null;
  if (soloSelezione && selezione.trim() === code) offset = editor.selectionStart + selezione.length - selezione.trimStart().length;
  else if (testo.trim() === code) offset = testo.length - testo.trimStart().length;
  return { code: testo, offset, executedCode: code, dbms: dbmsCorrente($('#query-target-engine')?.value || 'auto') };
}

export function registraErroreQuery(documento, errore, sorgente) {
  const posizione = errore.queryError || intervalloErroreQuery(errore, sorgente?.executedCode, sorgente?.dbms);
  const offset = sorgente?.offset;
  const range = offset != null && Number.isInteger(posizione?.start) && Number.isInteger(posizione?.end)
    && posizione.start >= 0 && posizione.end >= posizione.start
    ? { start: offset + posizione.start, end: offset + posizione.end } : null;
  const rigaMsg = rigaDaMessaggio(errore.message);
  const riga = (errore.line && rigaMsg)
    ? (errore.line === 1 ? rigaMsg : errore.line)
    : (errore.line || rigaMsg);
  documento.errorMark = { range, message: errore.message, code: sorgente?.code,
    line: offset != null && riga ? sorgente.code.slice(0, offset).split('\n').length - 1 + riga : 0 };
  return documento.errorMark;
}

export function applicaErroreQuery(mark) {
  currentErrorMark = mark?.code === $('#query-editor-input')?.value ? mark : null;
  segnalaErroreQuery(currentErrorMark?.range, currentErrorMark?.message, currentErrorMark?.code);
  if (currentErrorMark && !currentErrorMark.range) segnalaRigaErrore(currentErrorMark.line);
}

export function mostraErroreQuery(mark) {
  applicaErroreQuery(mark);
  if (!currentErrorMark) return false;
  renderQueryError(mark.message);
  return true;
}

export function vaiAllEditorQuery() {
  if ($('.query-main-panel')?.dataset.surface === 'results') setQuerySurface('editor');
  $('#query-editor-input')?.focus();
}

export function snapshotQueryView() {
  const editor = $('#query-editor-input');
  const errore = currentErrorMark || queryDocument()?.errorMark;
  return {
    results: currentResults, columns: currentColumns, metrics: currentMetrics,
    mode: activeViewMode, order: queryOrdine, widths: queryLarghezze,
    manualWidths: queryLarghezzeManuali, chartCfg: state.chartCfg,
    targetDb: state.queryDb, targetColl: state.queryColl,
    selection: editor ? [editor.selectionStart, editor.selectionEnd, editor.scrollTop] : null,
    scroll: $('#query-table-view')?.scrollTop || 0,
    editorHeight: $('#query-editor-container')?.style.height || '',
    schemaSearch: $('#query-schema-search')?.value || '',
    file: activeSqlFile,
    surface: $('.query-main-panel')?.dataset.surface || 'both',
    errorMark: errore?.code === editor?.value ? errore : null,
  };
}

export function restoreQueryView(q) {
  if (!q) return;
  renderQueryError(null);
  applicaErroreQuery(q.errorMark);
  setQuerySurface(q.surface || 'both', false);
  activeSqlFile = q.file || null;
  renderSqlFile();
  state.queryDb = q.targetDb || null;
  state.queryColl = q.targetColl || null;
  state.chartCfg = q.chartCfg || null;
  queryOrdine = q.order || [];
  queryLarghezze = q.widths || new Map();
  queryLarghezzeManuali = q.manualWidths || new Set();
  currentResults = q.results || [];
  currentColumns = q.columns || [];
  queryColsSig = colonneRisultato(currentColumns, currentResults).join('\u0000');
  setResultsViewMode(q.mode || 'table');
  updateQueryMetrics(...(q.metrics || ['idle']));
  $('#query-stop-btn')?.classList.toggle('hidden', !q.runId);
  const editor = $('#query-editor-input');
  if (editor && q.selection) {
    editor.setSelectionRange(q.selection[0], q.selection[1]);
    editor.scrollTop = q.selection[2];
  }
  const container = $('#query-editor-container');
  if (container) { container.style.height = q.editorHeight || ''; container.style.flex = q.editorHeight ? 'none' : ''; }
  if ($('#query-table-view')) $('#query-table-view').scrollTop = q.scroll || 0;
  const schemaSearch = $('#query-schema-search');
  if (schemaSearch) {
    schemaSearch.value = q.schemaSearch || '';
    sincronizzaPuliziaRicerca(schemaSearch);
  }
  filterQuerySchemaBrowser(q.schemaSearch || '');
  renderQueryTarget();
}

// Il file e la sua sequenza appartengono al documento anche fuori fuoco.
let activeSqlFile = null;
let renderSqlFile = () => {};

function chiudiFileSql() {
  activeSqlFile = null;
  renderSqlFile();
  aggiornaModalitaScript($('#query-editor-input')?.value);
}

export function updateEditorHighlight() {
  const editorInput = $('#query-editor-input');
  const highlightCode = $('#query-editor-code');
  const highlightPre = $('#query-editor-highlight');
  if (!editorInput || !highlightCode) return;

  const code = editorInput.value;
  const engine = $('#query-target-engine')?.value || 'auto';
  highlightCode.innerHTML = highlightQueryCode(code, engine === 'mongosh' ? engine : dbmsCorrente(engine)) + (code.endsWith('\n') ? ' ' : '');

  if (highlightPre) {
    highlightPre.scrollTop = editorInput.scrollTop;
    highlightPre.scrollLeft = editorInput.scrollLeft;
  }

  aggiornaModalitaScript(code);
  // Il testo dell'editor cambia anche senza digitazione (snippet, ripresa di
  // una query in sospeso, caricamento di un chunk): la numerazione deve
  // seguirlo comunque, non solo sull'evento `input`.
  aggiornaNumeriRiga();
  if (currentErrorMark && currentErrorMark.code !== code) {
    currentErrorMark = null;
    renderQueryError(null);
  }
  aggiornaSegnalazioneErrore();
}

/**
 * Il codice appena eseguito ha modificato la STRUTTURA (database, tabelle,
 * collezioni)? In quel caso la sidebar va ricaricata, altrimenti mostra un
 * albero che non corrisponde più al database.
 */
function cambiaStruttura(code) {
  const s = String(code || '');
  if (/\b(CREATE|DROP|ALTER|RENAME|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA|COLLECTION|VIEW)\b/i.test(s)) return true;
  // Equivalenti nella sintassi shell/script MongoDB.
  return /\.(drop|createCollection|dropDatabase|renameCollection)\s*\(/.test(s)
    || /\bdb\.createCollection\s*\(/.test(s);
}

/**
 * L'editor con più istruzioni verrà eseguito come SCRIPT: dirlo PRIMA di
 * premere Esegui evita la sorpresa di un'esecuzione che si comporta in modo
 * diverso da quella attesa, e mostra l'opzione "ferma al primo errore" solo
 * quando ha senso.
 */
function aggiornaModalitaScript(code) {
  const label = $('#query-run-label');
  const wrap = $('#query-stop-on-error-wrap');
  const testo = String(code || '').trim();
  // Il conteggio percorre il testo carattere per carattere: su un chunk da 1 MB
  // non va fatto a ogni tasto premuto. Oltre la soglia si assume "script" senza
  // contare (un testo così lungo non è mai una query sola) e il numero resta
  // ignoto finché non lo dice il server all'avvio.
  const troppoLungo = testo.length > 200000;
  const dbms = dbmsCorrente($('#query-target-engine')?.value || 'auto');
  const n = troppoLungo ? null : countStatements(testo, { dbms, backslashEscape: dbms === 'mysql' });
  const script = $('#query-target-engine')?.value !== 'mongosh' && (troppoLungo || n > 1);

  if (label) label.textContent = script ? (n ? `Esegui Script (${n})` : 'Esegui Script') : 'Esegui Query';
  if (wrap) wrap.classList.toggle('hidden', !script && !activeSqlFile);
}

/**
 * Formatta il contenuto dell'editor.
 *
 * `formatCode` sceglie da sé fra SQL, JSON/BSON e script JavaScript, e in caso
 * di sintassi non analizzabile restituisce il testo invariato: una
 * formattazione che corrompe il codice sarebbe molto peggio di una
 * formattazione mancata. Quando il testo è un documento e non cambia nulla, il
 * motivo lo dice il linter (riga e colonna), non un toast generico.
 */
function formattaEditor() {
  const editorInput = $('#query-editor-input');
  if (!editorInput) return;
  const val = editorInput.value;
  if (!val.trim()) return;

  const engine = $('#query-target-engine')?.value || 'auto';
  const formattato = formatCode(val, engine === 'mongosh' ? engine : dbmsCorrente(engine));
  if (formattato === val) {
    const esito = aggiornaLint(editorInput, $('#query-lint'), { soloSeJson: true });
    if (!esito || esito.ok) toast('Niente da formattare (o codice non analizzabile).');
    return;
  }
  editorInput.value = formattato;
  editorInput.setSelectionRange(0, 0);
  updateEditorHighlight();
  aggiornaLint(editorInput, $('#query-lint'), { soloSeJson: true });
}

/** Tutto su una riga sola. Sugli script JavaScript non si tocca niente. */
function minificaEditor() {
  const editorInput = $('#query-editor-input');
  if (!editorInput) return;
  const val = editorInput.value;
  if (!val.trim()) return;

  const engine = $('#query-target-engine')?.value || 'auto';
  const minificato = minifyCode(val, engine === 'mongosh' ? engine : dbmsCorrente(engine));
  if (minificato === val) {
    const esito = aggiornaLint(editorInput, $('#query-lint'), { soloSeJson: true });
    if (!esito || esito.ok) toast('Niente da minificare: gli script JavaScript non si comprimono.');
    return;
  }
  editorInput.value = minificato;
  editorInput.setSelectionRange(minificato.length, minificato.length);
  updateEditorHighlight();
  aggiornaLint(editorInput, $('#query-lint'), { soloSeJson: true });
}

export function initQueryTab() {
  initMongosh();
  for (const surface of ['editor', 'results', 'both']) {
    $(`#query-show-${surface}`)?.addEventListener('click', () => setQuerySurface(surface));
  }
  for (const selector of ['#query-surface-tabs', '#query-results-tabs']) $(selector)?.addEventListener('keydown', e => {
    const tabs = [...e.currentTarget.querySelectorAll('[role="tab"]')].filter(tab => !tab.classList.contains('hidden'));
    const index = tabs.indexOf(e.target.closest('[role="tab"]'));
    if (index < 0) return;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1
      : e.key === 'ArrowRight' ? (index + 1) % tabs.length
        : e.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : -1;
    if (next >= 0) {
      e.preventDefault();
      if (selector === '#query-surface-tabs') setQuerySurface(tabs[next].dataset.tabId);
      else setResultsViewMode(tabs[next].dataset.tabId);
      tabs[next].focus();
    }
  });
  movimentoRidotto.addEventListener('change', () => {
    if (movimentoRidotto.matches) $('#query-surface-content')?.getAnimations().forEach(a => a.cancel());
  });
  setQuerySurface('both', false);
  initSnippetManager();
  initSqlChunking();
  $('#query-save-sql-btn')?.addEventListener('click', salvaQueryFile);
  initQeHistory();
  const targetEngineSelect = $('#query-target-engine');
  const runBtn = $('#query-run-btn');
  const stopBtn = $('#query-stop-btn');
  const formatBtn = $('#query-format-btn');
  const clearBtn = $('#query-clear-btn');
  const schemaRefreshBtn = $('#query-schema-refresh');
  const schemaSearchInput = $('#query-schema-search');
  const resModeTableBtn = $('#res-mode-table');
  const resModeJsonBtn = $('#res-mode-json');
  const editorInput = $('#query-editor-input');
  const highlightPre = $('#query-editor-highlight');

  if (targetEngineSelect) {
    targetEngineSelect.addEventListener('change', () => {
      updateEditorHighlight();
      // Il motore si legge ora dal pulsante del bersaglio: senza questo, la
      // scelta appena fatta resterebbe visibile solo aprendo di nuovo il menu.
      renderQueryTarget();
    });
  }

  // Lo schema è richiudibile anche su desktop: lo spazio torna a codice e risultati.
  const toggleSchemaBtn = $('#query-toggle-schema-btn');
  const closeSchemaBtn = $('#query-schema-close');
  const schemaSidebar = $('#query-schema-sidebar');
  const schemaMobile = window.matchMedia('(max-width: 900px)');
  const aggiornaSchemaEspanso = () => {
    toggleSchemaBtn?.setAttribute('aria-expanded', String(
      schemaMobile.matches ? schemaSidebar?.classList.contains('open') : !schemaSidebar?.classList.contains('collapsed')
    ));
    const hint = schemaSidebar?.querySelector('.query-schema-hint');
    if (hint) hint.textContent = schemaMobile.matches
      ? 'Tocca due volte un nome per inserirlo nella query. Scorri a sinistra per chiudere.'
      : 'Doppio clic per inserire un nome nell’editor.';
  };
  schemaMobile.addEventListener('change', aggiornaSchemaEspanso);
  aggiornaSchemaEspanso();

  if (toggleSchemaBtn && schemaSidebar) {
    toggleSchemaBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (schemaMobile.matches) {
        if (!schemaSidebar.classList.contains('open')) ricordaCursoreSchema();
        toggleDrawer('#query-schema-sidebar');
      }
      else schemaSidebar.classList.toggle('collapsed');
      aggiornaSchemaEspanso();
    });
  }

  if (closeSchemaBtn && schemaSidebar) {
    closeSchemaBtn.addEventListener('click', () => {
      closeDrawers();
      toggleSchemaBtn.focus();
      aggiornaSchemaEspanso();
    });
  }

  // Esportazione dei risultati: un solo menu, uguale su desktop e mobile.
  // Prima c'erano tre pulsanti nella barra PIÙ un menu identico riservato al
  // mobile, con una seconda serie di id (`-mob`) che rilanciavano il click su
  // quelli veri — sei elementi e due strade da tenere allineate a mano per tre
  // azioni. Le voci del menu portano ora gli id storici, quindi chi le aggancia
  // (`initSnippetManager`) non cambia di una riga.
  initToolbarDropdown('#query-export-menu-btn', '#query-export-menu');
  // Altre azioni sull'editor (cronologia, apri file, snippet, pulisci) e
  // scelta del motore/bersaglio: stesso meccanismo.
  initToolbarDropdown('#query-editor-more-btn', '#query-editor-more-menu');
  initToolbarDropdown('#query-target-btn', '#query-target-menu');
  initNativeTargets();
  initToolbarDropdown('#chart-export-menu-btn', '#chart-export-menu');

  // Switch vista risultati (Tabella / JSON Tree / Grafici / Mappa)
  if (resModeTableBtn && resModeJsonBtn) {
    resModeTableBtn.addEventListener('click', () => setResultsViewMode('table'));
    resModeJsonBtn.addEventListener('click', () => setResultsViewMode('json'));
  }
  const resModeChartBtn = $('#res-mode-chart');
  if (resModeChartBtn) resModeChartBtn.addEventListener('click', () => setResultsViewMode('chart'));
  const resModeMapBtn = $('#res-mode-map');
  if (resModeMapBtn) resModeMapBtn.addEventListener('click', () => setResultsViewMode('map'));
  initCharts();
  initQueryMap();

  // Azioni editor e sincronizzazione highlight
  if (editorInput) {
    editorInput.addEventListener('input', updateEditorHighlight);
    editorInput.addEventListener('input', () => {
      const q = queryDocument();
      if (q) { q.code = editorInput.value; q.dirty = q.code !== (q.savedCode || ''); q.errorMark = null; }
      import('./colltabs.js').then(m => m.pinActiveCollTab());
    });
    editorInput.addEventListener('scroll', () => {
      if (highlightPre) {
        highlightPre.scrollTop = editorInput.scrollTop;
        highlightPre.scrollLeft = editorInput.scrollLeft;
      }
    });
    updateEditorHighlight();
  }

  if (formatBtn && editorInput) {
    formatBtn.addEventListener('click', () => formattaEditor());
  }

  const minifyBtn = $('#query-minify-btn');
  if (minifyBtn && editorInput) {
    minifyBtn.addEventListener('click', () => minificaEditor());
  }

  if (clearBtn && editorInput) {
    clearBtn.addEventListener('click', () => {
      editorInput.value = '';
      updateEditorHighlight();
    });
  }

  // Shortcut tastiera per l'esecuzione (Ctrl+Enter / Cmd+Enter) e per le due
  // trasformazioni del testo (Ctrl+Shift+F formatta, Ctrl+Shift+M minifica).
  if (editorInput) {
    editorInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault(); salvaQueryFile(); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
        e.preventDefault();
        formattaEditor();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'M' || e.key === 'm')) {
        e.preventDefault();
        minificaEditor();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        // Con del testo selezionato si esegue SOLO quello: è il modo naturale
        // di provare una riga dentro uno script lungo senza rilanciarlo tutto.
        const selezione = selezioneEditor();
        if (selezione) {
          toast('Eseguo solo la selezione');
          runQuery({ code: selezione })?.catch(() => {});
        } else {
          runQuery()?.catch(() => {});
        }
      }
    });
  }

  // Numeri di riga, Tab che indenta, evidenziazione della riga in errore.
  initQueryEditor({ onCambio: updateEditorHighlight });

  // Completamento consapevole dello schema: dopo `FROM` propone tabelle, dopo
  // `u.` le colonne di `u`, dopo `db.` le collezioni. Ctrl+Spazio lo apre a
  // richiesta. Aggancio in fase di cattura, quindi Tab e Invio arrivano prima
  // all'elenco aperto e solo dopo (se non c'è) all'indentazione e all'esecuzione.
  if (editorInput) {
    attachEditorAutocomplete(editorInput, {
      motore: () => $('#query-target-engine')?.value || 'auto',
      onApplicato: updateEditorHighlight,
    });

    // Linting in linea: vale solo quando nell'editor c'è un documento
    // (filtro MQL, pipeline). Su SQL tace, perché lì l'errore lo dice il DBMS
    // con molta più precisione di quanta ne potrebbe avere un parser client.
    const barraLint = $('#query-lint');
    if (barraLint) {
      agganciaLint(editorInput, barraLint, {
        soloSeJson: true,
        onRiga: (riga) => segnalaRigaErrore(riga),
      });
    }
  }

  if (runBtn) {
    runBtn.addEventListener('click', () => runQuery()?.catch(() => {}));
  }

  if (stopBtn) {
    stopBtn.addEventListener('click', () => cancelActiveQuery());
  }

  if (schemaRefreshBtn) {
    schemaRefreshBtn.addEventListener('click', async () => {
      const tab = activeTab();
      schemaRefreshBtn.disabled = true;
      try {
        await refreshDbTree();
        if (activeTab() === tab) renderQuerySchemaBrowser();
      } finally { schemaRefreshBtn.disabled = false; }
    });
  }

  const targetReset = $('#query-target-reset');
  if (targetReset) {
    targetReset.addEventListener('click', () => {
      setQueryTarget(null, null);
      toast('La query torna a seguire la collection aperta');
    });
  }

  if (schemaSearchInput) {
    // Debounce: l'albero può avere migliaia di nodi campo e il filtro li visita
    // tutti; a ogni tasto premuto sarebbe una visita completa.
    let attesaFiltro = 0;
    schemaSearchInput.addEventListener('input', (e) => {
      const valore = e.target.value;
      clearTimeout(attesaFiltro);
      attesaFiltro = setTimeout(() => filterQuerySchemaBrowser(valore), 120);
    });
    attaccaPuliziaRicerca(schemaSearchInput, {
      label: 'Pulisci ricerca schema',
      target: '#query-schema-tree',
      onClear: () => {
        clearTimeout(attesaFiltro);
        filterQuerySchemaBrowser('');
      },
    });
  }

  initVerticalResizer();
}

// Aggiorna etichetta, tooltip e filtro file del menu editor in base al DBMS attivo.
function aggiornaControlliFileQuery(dbType) {
  const azione = azioneApriFileQuery(dbType);
  const input = $('#query-open-sql-input');
  if (input && input.accept !== azione.accept) input.accept = azione.accept;
  const btn = $('#query-open-sql-btn');
  if (btn) {
    if (btn.title !== azione.title) btn.title = azione.title;
    if (btn.dataset.label !== azione.label) {
      btn.dataset.label = azione.label;
      btn.innerHTML = `${ICO('folder-open')} ${esc(azione.label)}`;
      refreshLucideIcons(btn);
    }
  }
}

// Inizializza ed aggancia la gestione del Chunking per File Grandi
async function salvaQueryFile() {
  const code = $('#query-editor-input')?.value || '';
  const q = queryDocument();
  const engine = $('#query-target-engine')?.value || 'auto';
  const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
  const nome = nomeFileSalvaQuery({ db: state.db, code, dbType: state.dbType, engine });
  if (!await scaricaFile(blob, nome)) return;
  if (q) { q.savedCode = code; q.dirty = q.code !== code; }
}

function initSqlChunking() {
  const fileInput = $('#query-open-sql-input');
  const editor = $('#query-editor-input');
  if (!fileInput || !editor) return;
  const panel = $('#query-sql-chunk-panel');
  const select = $('#chunk-select');
  const run = $('#chunk-run-all-btn');
  const cancel = $('#chunk-cancel-run-btn');
  const progress = $('#chunk-progress-container');
  const barra = $('#chunk-progress-fill');

  const next = $('#chunk-next-btn'), prev = $('#chunk-prev-btn');
  const load = $('#chunk-load-editor-btn'), excerpt = $('#chunk-preview');
  const openings = new WeakMap();
  const snippetBytes = 4096;
  const autoEditorBytes = 128 * 1024;
  const attached = file => file.document.file === file && tabs.list.includes(file.tab)
    && (file.collTabId == null || file.tab.state.collTabs.some(c => c.id === file.collTabId));
  const refresh = file => { if (activeSqlFile === file) renderSqlFile(); };
  const mostraCodice = (file, code) => {
    file.document.code = code;
    file.document.dirty = !!code;
    if (activeSqlFile === file && documentoVisibile(file.tab, file.collTabId) && editor.value !== code) {
      editor.value = code;
      updateEditorHighlight();
    }
  };

  renderSqlFile = () => {
    const file = activeSqlFile;
    panel.classList.toggle('hidden', !file);
    if (!file) { progress.classList.add('hidden'); excerpt.hidden = true; excerpt.textContent = ''; return; }
    const info = file.chunker.getFileInfo();
    const bloccoUnico = !info.splitStatements;
    $('#chunk-file-name').textContent = info.name;
    $('#chunk-file-size').textContent = info.formattedSize;
    const conteggio = info.chunkCount === 1 ? '1 blocco' : `${info.chunkCount} blocchi`;
    $('#chunk-count-badge').textContent = bloccoUnico
      ? 'File intero'
      : (file.chunker.complete ? conteggio : conteggio + (info.chunkCount === 1 ? ' indicizzato' : ' indicizzati'));
    if (document.activeElement !== select || file.running) select.value = file.index + 1;
    if (file.chunker.complete) select.max = info.chunkCount;
    else select.removeAttribute('max');
    select.disabled = file.running || bloccoUnico;
    prev.disabled = file.running || bloccoUnico || file.index === 0;
    next.disabled = file.running || bloccoUnico || (file.chunker.complete && file.index + 1 >= info.chunkCount);
    load.disabled = file.running;
    run.disabled = file.destination != null && file.destination !== file.index;
    $('#query-stop-on-error-wrap')?.classList.remove('hidden');
    run.querySelector('span').textContent = bloccoUnico
      ? 'Esegui file'
      : (file.index ? `Esegui dal blocco ${file.index + 1}` : 'Esegui tutti i blocchi');
    run.classList.toggle('hidden', file.running);
    cancel.classList.toggle('hidden', !file.running);
    const message = file.loading || file.upload?.message || file.message || '';
    progress.classList.toggle('hidden', !message);
    $('#chunk-progress-text').textContent = message;
    barra.hidden = !file.loading && file.percent == null && !file.upload;
    if (file.loading) barra.removeAttribute('value');
    else barra.value = file.upload?.percent ?? file.percent ?? 0;
    $('#chunk-byte-info').textContent = file.bytes || '';
    excerpt.hidden = !file.excerpt;
    if (excerpt.textContent !== (file.excerpt || '')) excerpt.textContent = file.excerpt || '';
  };

  function mostraBlocco(file, data, forceEditor = false) {
    file.index = data.index;
    const breve = !forceEditor && data.endByte - data.startByte > autoEditorBytes;
    file.bytes = `Byte ${formatBytes(data.startByte)} – ${formatBytes(data.endByte)} / ${formatBytes(data.totalBytes)}`
      + (breve ? ' · Anteprima iniziale' : '');
    file.excerpt = breve ? data.text.slice(0, snippetBytes) + '\n…' : '';
    const direttiva = data.delimiter && data.delimiter !== ';' ? `DELIMITER ${data.delimiter}\n` : '';
    mostraCodice(file, breve ? '' : direttiva + data.text);
    refresh(file);
  }

  const preview = async (file, index, forceEditor = false) => {
    if (!file || file.running || !Number.isSafeInteger(index) || index < 0) return;
    const request = file.request = Symbol();
    file.destination = index;
    const current = () => file.request === request && attached(file);
    file.loading = `Caricamento del blocco ${index + 1} da ${file.chunker.file.name}…`;
    refresh(file);
    try {
      // Un salto lontano si può interrompere chiudendo il file o scegliendo un altro blocco.
      while (file.chunker.getChunkCount() <= index && !file.chunker.complete) {
        await file.chunker.ensureChunk(file.chunker.getChunkCount());
        if (!current()) return;
      }
      const found = Math.min(index, file.chunker.getChunkCount() - 1);
      const meta = file.chunker.chunks[found];
      const limit = !forceEditor && meta.size > autoEditorBytes ? snippetBytes : Infinity;
      const data = await file.chunker.readChunk(found, limit);
      if (current()) {
        file.message = `Blocco ${found + 1} pronto`;
        file.percent = null;
        mostraBlocco(file, data, forceEditor);
      }
    } catch (err) {
      if (current()) {
        file.message = 'Caricamento del blocco interrotto';
        file.percent = null;
        notifica(`Impossibile leggere ${file.chunker.file.name}: ${err.message}`, { tipo: 'errore', titolo: azioneApriFileQuery(file.tab.dbType).titoloNotifica });
      }
    } finally {
      if (current()) {
        file.loading = ''; file.destination = null;
        if (activeSqlFile === file) select.value = file.index + 1;
        refresh(file);
      }
    }
  };

  const stop = file => {
    if (!file) return;
    file.request = null;
    file.cancelled = true;
    file.stopReading?.();
    if (file.running && file.executing) abortScript(file.document.scriptRunId);
  };
  $('#query-open-sql-btn')?.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const source = fileInput.files?.[0];
    if (!source) return;
    fileInput.value = '';
    const tab = activeTab(), collTabId = tab?.state.activeCollId;
    const doc = queryDocument(tab, collTabId);
    if (!doc) return;
    if ($('.query-main-panel')?.dataset.surface === 'results') setQuerySurface('both');
    const opening = Symbol();
    openings.set(doc, opening);
    stop(doc.file);
    try {
      if (source.size <= 1024 * 1024) {
        const code = await source.text();
        if (openings.get(doc) !== opening) return;
        doc.code = code; doc.dirty = true; doc.file = null;
        if (documentoVisibile(tab, collTabId)) {
          chiudiFileSql();
          editor.value = code;
          updateEditorHighlight();
          aggiornaLint(editor, $('#query-lint'), { soloSeJson: true });
        }
        return;
      }
      const engine = $('#query-target-engine')?.value || 'auto';
      let splitStatements = usaChunkingSql({ fileName: source.name, dbType: tab.dbType, engine });
      if (splitStatements === null) {
        const prefisso = new TextDecoder('utf-8', { fatal: false }).decode(await source.slice(0, snippetBytes).arrayBuffer());
        if (openings.get(doc) !== opening) return;
        splitStatements = usaChunkingSql({ fileName: source.name, dbType: tab.dbType, engine, prefix: prefisso });
      }
      const chunker = new SqlChunker(source, 1024 * 1024, tab.dbType, { splitStatements });
      const file = { chunker, index: 0, running: false, cancelled: false, tab, collTabId, document: doc };
      doc.file = file;
      if (documentoVisibile(tab, collTabId)) activeSqlFile = file;
      mostraCodice(file, '');
      const ready = preview(file, 0);
      const request = file.request;
      // Anche la prima istruzione può pesare molti MB. Il frammento iniziale
      // resta fuori dall'editor eseguibile finché il lexer ne cerca il confine.
      const prefix = await chunker.readPrefix(snippetBytes);
      if (attached(file) && file.request === request && !chunker.getChunkCount()) {
        file.excerpt = prefix + '\n…';
        refresh(file);
      }
      await ready;
    } catch (err) {
      if (openings.get(doc) === opening) notifica(`Impossibile aprire ${source.name}: ${err.message}`, { tipo: 'errore', titolo: azioneApriFileQuery(tab.dbType).titoloNotifica });
    }
  });
  prev.addEventListener('click', () => preview(activeSqlFile, activeSqlFile?.index - 1));
  next.addEventListener('click', () => preview(activeSqlFile, activeSqlFile?.index + 1));
  select.addEventListener('change', () => preview(activeSqlFile, select.valueAsNumber - 1));
  load.addEventListener('click', () => preview(activeSqlFile, activeSqlFile?.index, true));
  $('#chunk-close-btn')?.addEventListener('click', () => {
    if (activeSqlFile) {
      stop(activeSqlFile);
      openings.delete(activeSqlFile.document);
      activeSqlFile.document.file = null;
    }
    chiudiFileSql();
  });
  cancel.addEventListener('click', () => stop(activeSqlFile));
  run.addEventListener('click', async () => {
    const file = activeSqlFile;
    if (!file || file.running) return;
    const target = queryTarget();
    const engine = $('#query-target-engine')?.value || 'auto';
    const stopOnError = !!$('#query-stop-on-error')?.checked;
    const dbSessionId = file.tab.state.dbSessionId;
    file.request = null; file.loading = ''; file.destination = null;
    file.running = true; file.cancelled = false;
    let rows = 0, errors = 0;
    let previousRunId, indice = file.index, transazioneAnnullata = false;
    const conteggio = () => (rows === 1 ? '1 istruzione eseguita' : `${rows} istruzioni eseguite`)
      + (errors === 1 ? ', 1 errore' : `, ${errors} errori`);
    try {
      for (; !file.cancelled && attached(file); indice++) {
        const i = indice;
        file.loading = `Lettura blocco ${i + 1} · ${conteggio()}`;
        refresh(file);
        const stopReading = new Promise(resolve => { file.stopReading = () => resolve(null); });
        const meta = await Promise.race([file.chunker.ensureChunk(i), stopReading]);
        file.stopReading = null;
        if (!meta || file.cancelled || !attached(file)) break;
        const data = await file.chunker.readChunk(i);
        if (file.cancelled || !attached(file)) break;
        file.loading = '';
        file.percent = Math.floor(data.startByte / data.totalBytes * 100);
        file.message = `Esecuzione del blocco ${i + 1} · ${conteggio()}`;
        mostraBlocco(file, data);
        if (data.statements === 0) continue;
        const prefix = data.delimiter && data.delimiter !== ';' ? `DELIMITER ${data.delimiter}\n` : '';
        const sourceFile = file.chunker.file;
        const fileChunk = { name: sourceFile.name, size: sourceFile.size, lastModified: sourceFile.lastModified,
          index: i, startByte: data.startByte, endByte: data.endByte, prefix, statements: data.statements };
        const keepSqlSession = isSqlType(file.tab.dbType) && data.endByte < data.totalBytes;
        file.executing = true;
        const result = await runScriptAndWait({ code: prefix + data.text, engine, ...target, stopOnError, previousRunId, dbSessionId,
          keepSqlSession, fileChunk, sourceFile, tab: file.tab, collTabId: file.collTabId,
          onUpload(inviati, totale) {
            file.upload = inviati < totale ? { percent: 100 * inviati / totale,
              message: `Invio al server del blocco ${i + 1} · ${formatBytes(inviati)} di ${formatBytes(totale)}` } : null;
            refresh(file);
          } });
        file.executing = false;
        if (!result) throw new Error('Esito del blocco SQL non disponibile.');
        previousRunId = keepSqlSession && result.status === 'done' ? result.id : undefined;
        transazioneAnnullata ||= !!result.transazioneAnnullata;
        rows += result.eseguiti || 0;
        errors += result.falliti || 0;
        if (result.errore || result.status === 'error') throw new Error(result.errore || result.error || 'Esecuzione del blocco non riuscita.');
        if (result.status === 'aborted') file.cancelled = true;
      }
      file.message = `${file.cancelled || !attached(file) ? 'Sequenza interrotta' : 'Completato'} · ${conteggio()}`;
      if (!file.cancelled && attached(file)) file.percent = 100;
    } catch (err) { file.message = `Interrotto al blocco ${indice + 1}: ${err.message} · ${conteggio()}`; }
    finally {
      file.stopReading = null;
      if (previousRunId) {
        try {
          const esito = await interrompiRunScript({ runId: previousRunId, tabId: file.tab.id, dbSessionId });
          transazioneAnnullata ||= !!esito?.transazioneAnnullata;
        } catch (err) { file.message += ` · Chiusura della sessione SQL non confermata: ${err.message}`; }
      }
      if (transazioneAnnullata) file.message += ' · Transazione aperta senza COMMIT, modifiche annullate.';
      file.loading = ''; file.upload = null; file.executing = false; file.running = false; refresh(file);
      if (rows && activeTab() === file.tab) refreshDbTree();
    }
  });
}

// Inizializza la tab Query
export function loadQueryTab() {
  renderQuerySchemaBrowser();
  renderQueryTarget();
}

// Resizer verticale tra editor e pannello risultati
function setQuerySurface(surface, anima = true) {
  const panel = $('.query-main-panel');
  if (!panel) return;
  const tabs = $('#query-surface-tabs'), content = $('#query-surface-content');
  const completa = preparaTransizioneTab(tabs);
  const precedente = panel.dataset.surface;
  panel.dataset.surface = surface;
  for (const tab of tabs.querySelectorAll('[role="tab"]')) {
    const attiva = tab.dataset.tabId === surface;
    tab.setAttribute('aria-selected', String(attiva));
    tab.tabIndex = attiva ? 0 : -1;
  }
  content.setAttribute('aria-labelledby', `query-show-${surface}`);
  content.getAnimations().forEach(a => a.cancel());
  if (anima && precedente !== surface && !movimentoRidotto.matches) content.animate([
    { opacity: .55, clipPath: 'inset(0 0 8px 0)' },
    { opacity: 1, clipPath: 'inset(0)' },
  ], { duration: 240, easing: 'cubic-bezier(.16, 1, .3, 1)' });
  completa();
  requestAnimationFrame(() => { resizeChart(); resizeQueryMap(); });
}

export function mostraRisultatiQueryRiuscita() {
  if ($('.query-main-panel')?.dataset.surface === 'editor') setQuerySurface('results');
}

function initVerticalResizer() {
  const resizer = $('#query-editor-resizer');
  const topPanel = $('#query-editor-container');
  const bottomPanel = $('#query-results-container');
  if (!resizer || !topPanel || !bottomPanel) return;

  // Si scrive l'altezza di UN pannello solo, e l'altro resta `flex: 1`.
  // Scriverle entrambe era un difetto vero, non una ridondanza: i due pannelli
  // hanno un `min-height` in CSS (240px l'editor, 120px i risultati), quindi
  // sotto quella soglia l'altezza scritta non veniva applicata mentre l'altra
  // continuava a crescere della stessa quantita' — la somma superava il
  // contenitore e il pannello dei risultati finiva tagliato fuori dal fondo.
  // Con un valore solo la somma non puo' sbagliare: quel che avanza e' l'altro
  // pannello, per costruzione.
  const massimo = () => {
    const disponibile = topPanel.parentElement.getBoundingClientRect().height
      - resizer.getBoundingClientRect().height;
    const minBasso = parseFloat(getComputedStyle(bottomPanel).minHeight) || 0;
    return Math.max(0, disponibile - minBasso);
  };
  const minimo = () => parseFloat(getComputedStyle(topPanel).minHeight) || 0;

  // Il gesto sta in `maniglia.js`: prima era `mousedown`, cioe' un evento che
  // il dito e la penna non producono.
  rendiTrascinabile(resizer, {
    asse: 'y',
    etichetta: 'Altezza editor query', controllato: topPanel, minimo, massimo,
    inizio: () => topPanel.getBoundingClientRect().height,
    sposta: (dy, altezzaIniziale) => {
      topPanel.style.flex = 'none';
      topPanel.style.height = `${Math.min(Math.max(minimo(), altezzaIniziale + dy), massimo())}px`;
      bottomPanel.style.flex = '1';
      bottomPanel.style.height = '';
    },
  });
}

// Le quattro viste dei risultati: pulsante che le seleziona e pannello che
// mostrano. Un solo elenco, usato sia dal cambio vista sia dall'azzeramento.
const VISTE_RISULTATI = {
  table: { btn: '#res-mode-table', view: '#query-table-view' },
  json: { btn: '#res-mode-json', view: '#query-json-view' },
  chart: { btn: '#res-mode-chart', view: '#query-chart-view' },
  map: { btn: '#res-mode-map', view: '#query-map-view' },
};

// Gestione modalità vista risultati (Tabella / JSON / Grafici / Mappa)
function selezionaSchedaRisultati(mode) {
  const bar = $('#query-results-tabs');
  const completa = bar && preparaTransizioneTab(bar);
  const viste = VISTE_RISULTATI;
  for (const [nome, sel] of Object.entries(viste)) {
    const btn = $(sel.btn);
    const view = $(sel.view);
    if (btn) {
      btn.classList.toggle('active', nome === mode);
      btn.setAttribute('aria-selected', String(nome === mode));
      btn.tabIndex = nome === mode ? 0 : -1;
    }
    if (view) view.classList.toggle('hidden', nome !== mode);
  }
  completa?.();
}

export function setResultsViewMode(mode) {
  activeViewMode = mode;
  selezionaSchedaRisultati(mode);

  // Il traguardo è "disegna un grafico DAI RISULTATI": aprire la vista con il
  // pannello vuoto non è averlo fatto, ed è proprio il caso in cui la guida
  // dovrebbe ancora suggerirlo.
  if (mode === 'chart' && currentResults.length) segnaTraguardo('grafico');

  // Grafico e mappa hanno lo stesso problema della tabella: in un pannello alto
  // 230px non ci stanno.
  if (mode === 'chart' || mode === 'map') allargaRisultatiPerDisegno();
  renderResults(currentResults, currentColumns);
  // Il canvas era nascosto (larghezza 0) mentre si guardava un'altra vista:
  // ECharts e Leaflet hanno bisogno di rimisurarlo, altrimenti restano
  // disegnati sulla dimensione precedente o non compaiono affatto.
  if (mode === 'chart') requestAnimationFrame(resizeChart);
  if (mode === 'map') requestAnimationFrame(resizeQueryMap);
}

// Un grafico (e una mappa ancora di più) ha bisogno di più altezza di una
// tabella: con la ripartizione di default il pannello dei risultati è alto
// ~230px, e fra toolbar, assi e legenda al disegno restano cento pixel. Alla
// PRIMA apertura di una di queste viste si sposta il divisorio una volta sola —
// poi decide l'utente, e la sua scelta non viene più toccata (altrimenti ogni
// ritorno alla vista rimetterebbe tutto dov'era, che è il modo più sicuro di
// far sembrare rotto un divisorio).
let spazioGraficoDato = false;
function allargaRisultatiPerDisegno() {
  if (spazioGraficoDato) return;
  const editor = $('#query-editor-container');
  const risultati = $('#query-results-container');
  if (!editor || !risultati) return;
  const hRis = risultati.getBoundingClientRect().height;
  const hEd = editor.getBoundingClientRect().height;
  spazioGraficoDato = true;
  if (hRis >= 340 || hEd <= 170) return; // spazio già sufficiente

  // Si fissa l'altezza SOLO dell'editor e i risultati restano elastici: il
  // resto dello spazio è quello che c'è, qualunque sia (divisorio compreso).
  // Assegnando due altezze calcolate a mano, la somma superava di qualche pixel
  // l'altezza del contenitore e la colonna finiva sotto il bordo della finestra
  // — cioè il difetto che si stava correggendo, spostato di un passo.
  const totale = hRis + hEd;
  editor.style.flex = 'none';
  editor.style.height = `${Math.max(150, Math.round(totale * 0.32))}px`;
  risultati.style.flex = '1 1 auto';
  risultati.style.height = '';
}

export function mostraInvioQuery(inviati, totale) {
  const badge = $('#query-status-badge');
  if (badge) badge.textContent = inviati < totale
    ? `Invio al server · ${formatBytes(inviati)} di ${formatBytes(totale)}` : 'Esecuzione…';
}

// Aggiorna badge e metriche
export function updateQueryMetrics(status, timeMs = null, count = null, errorMsg = null, truncated = false) {
  currentMetrics = [status, timeMs, count, errorMsg, truncated];
  const view = $('#view-query');
  if (view) view.dataset.queryState = status;
  if (status === 'running') {
    currentErrorMark = null;
    segnalaErroreQuery(null);
    renderQueryError(null);
    for (const id of ['query-table-view', 'query-json-view', 'chart-empty']) renderDataEmpty($('#' + id), null);
  }
  const statusBadge = $('#query-status-badge');
  const timeMetric = $('#query-time-metric');
  const timeVal = $('#query-time-val');
  const countMetric = $('#query-count-metric');
  const countVal = $('#query-count-val');

  if (statusBadge) {
    statusBadge.className = `badge badge-${status}`;
    statusBadge.classList.toggle('hidden', status === 'error');
    if (status === 'idle') statusBadge.textContent = '● In attesa';
    else if (status === 'running') {
      statusBadge.textContent = 'Esecuzione...';
      queryRigheRef = null;
      const tableView = $('#query-table-view');
      if (tableView) showSkeletonGrid(tableView, 10, 5);
    }
    else if (status === 'success') statusBadge.textContent = truncated ? '✓ Completato · risultato parziale' : '✓ Completato';
    else if (status === 'error') statusBadge.textContent = 'Errore';
    else if (status === 'cancelled') statusBadge.textContent = 'Annullata';
    else if (status === 'paused') statusBadge.textContent = 'In pausa';
  }

  // `idle` significa "non c'è nessun risultato": le due metriche vanno
  // NASCOSTE, non lasciate al valore di prima. Senza questo ramo «42 ms ·
  // 1.203 righe» sopravviveva al cambio di collection e continuava a
  // descrivere una query eseguita altrove — il numero più fuorviante di tutti,
  // perché ha l'aria di essere appena stato calcolato.
  if (status === 'idle' || status === 'cancelled' || status === 'running') {
    if (timeMetric) timeMetric.classList.add('hidden');
    if (countMetric) countMetric.classList.add('hidden');
  }

  if (timeMs !== null && timeMetric && timeVal) {
    timeVal.textContent = timeMs;
    timeMetric.classList.remove('hidden');
  }

  if (count !== null && countMetric && countVal) {
    countVal.textContent = count;
    countMetric.classList.toggle('hidden', status === 'error' && !count);
  }

  renderQueryError(errorMsg);
  // Gli script possono consegnare le righe prima dello stato finale.
  if (status !== 'running' && !currentResults.length) renderResults(currentResults, currentColumns);
}

function renderQueryError(message) {
  const box = $('#query-error-box');
  if (!box) return;
  const mark = queryDocument()?.errorMark;
  if (mark && mark.code !== $('#query-editor-input')?.value) message = null;
  box.classList.toggle('hidden', !message);
  $('#query-results-body')?.setAttribute('data-query-error', message ? currentResults.length ? 'partial' : 'empty' : '');
  renderDataEmpty(box, message ? {
    kind: 'error', title: 'La query non è riuscita', description: message,
    actionLabel: 'Vai all’editor query', onAction: vaiAllEditorQuery,
    copyText: message,
  } : null);
}

// Renderizza i risultati nella vista attiva
function queryEmptyOptions() {
  const status = currentMetrics[0];
  if (status === 'running' || status === 'error' || !$('#query-error-box')?.classList.contains('hidden')) return null;
  const idle = status === 'idle';
  return {
    title: idle ? 'I risultati iniziano qui' : status === 'cancelled' ? 'Query annullata' : 'Nessun risultato',
    description: idle ? 'Scrivi una query nell’editor. Le righe restituite appariranno in questo spazio.'
      : status === 'cancelled' ? 'L’esecuzione è stata interrotta. Puoi modificare la query e riprovare.'
          : 'La query non ha restituito righe. Prova a modificare le condizioni di ricerca.',
    kind: idle ? 'query' : 'search',
    actionLabel: idle ? 'Vai all’editor' : 'Modifica query',
    onAction: vaiAllEditorQuery,
  };
}

export function renderResults(data, colonneDichiarate) {
  currentResults = Array.isArray(data) ? data : (data ? [data] : []);
  currentColumns = Array.isArray(colonneDichiarate) ? colonneDichiarate : [];
  renderQueryError(currentMetrics[3]);

  // La scheda 🗺 Mappa esiste solo se in questi risultati ci sono geometrie. Se
  // la si stava guardando e i nuovi risultati non ne hanno, si torna alla
  // tabella: restare su una vista il cui pulsante è appena sparito lascerebbe a
  // schermo un pannello che nessuna scheda dichiara.
  const conGeometrie = aggiornaPulsanteMappa(currentResults);
  if (activeViewMode === 'map' && !conGeometrie && currentResults.length) {
    setResultsViewMode('table');
    return;
  }

  if (activeViewMode === 'table') {
    renderResultsTable(currentResults, currentColumns);
  } else if (activeViewMode === 'map') {
    // Asincrona solo al primo uso (carica Leaflet da public/vendor): un errore
    // di caricamento non deve restare una promessa rifiutata in silenzio.
    renderQueryMap(currentResults).catch((err) => {
      console.error('[QueryTab] Errore nel rendering della mappa:', err);
      notifica(`Impossibile disegnare la mappa: ${err.message}`, { tipo: 'vista', titolo: "Risultati query", target: '#query-map-view' });
    });
  } else if (activeViewMode === 'chart') {
    // `renderChart` è asincrona solo al primo uso (carica ECharts da
    // public/vendor): il risultato non serve a nessuno qui, ma un errore di
    // caricamento non deve restare una promessa rifiutata in silenzio.
    renderChart(currentResults).catch((err) => {
      console.error('[QueryTab] Errore nel rendering del grafico:', err);
      notifica(`Impossibile disegnare il grafico: ${err.message}`, { tipo: 'vista', titolo: "Risultati query", target: '#query-chart-view' });
    });
    if (!currentResults.length) {
      $('#chart-empty')?.replaceChildren();
      renderDataEmpty($('#chart-empty'), queryEmptyOptions());
    }
  } else {
    renderResultsJsonTree(currentResults);
  }
}

/**
 * Riporta la vista ⚡ allo stato iniziale: nessun risultato, nessun grafico,
 * nessuna metrica, nessun errore.
 *
 * Serve perché quasi tutto lo stato di questa vista vive in variabili di MODULO
 * (`currentResults`, `activeViewMode`, le larghezze e l'ordinamento della
 * tabella) e nel DOM, che è unico e condiviso da tutti i tab: senza un
 * azzeramento esplicito, aprendo un'altra collection — o addirittura un'altra
 * connessione — restavano a schermo i risultati, il grafico, i badge
 * «✓ Completato · 42 ms · 1.203 righe», il box errore, la riga rossa nel gutter
 * e il resoconto di uno script girato su un altro server. Non è un difetto
 * estetico: si legge una tabella credendo che descriva ciò che si sta guardando
 * adesso.
 *
 * NON tocca il testo dell'editor (lo conserva `colltabs.js` per coll-tab) né
 * `spazioGraficoDato`, che è la scelta dell'utente sul divisorio: rimetterla a
 * posto a ogni cambio di tab è il modo più sicuro di far sembrare rotto un
 * resizer (stessa ragione già spiegata sopra, in `allargaRisultatiPerGrafico`).
 *
 * Ogni `$()` resta protetto: con la Split-View attiva il DOM della toolbar è
 * staccato e questi id semplicemente non esistono.
 */
export function resetQueryView() {
  currentErrorMark = null;
  segnalaErroreQuery(null);
  renderQueryError(null);
  currentMetrics = ['idle'];
  currentResults = [];
  currentColumns = [];
  queryTableRows = [];
  queryTableCols = [];
  queryOrdine = [];
  queryLarghezze = new Map();
  queryLarghezzeManuali = new Set();
  queryColsSig = '';
  queryRigheRef = null;

  renderResultsTable([], []);
  renderResultsJsonTree([]);
  clearChart();
  clearQueryMap();

  // La modalità vista appartiene a risultati che non ci sono più. Non si passa
  // da `setResultsViewMode`, che ridisegnerebbe e sposterebbe il divisorio.
  activeViewMode = 'table';
  selezionaSchedaRisultati('table');

  updateQueryMetrics('idle');
  segnalaRigaErrore(0);
  const barraLint = $('#query-lint');
  if (barraLint) { barraLint.classList.add('hidden'); barraLint.textContent = ''; }
  const stopBtn = $('#query-stop-btn');
  if (stopBtn) stopBtn.classList.add('hidden');

  // Il pannello dello script si NASCONDE, ma il run non viene abortito: vive
  // lato server e resta raggiungibile dal registro delle query in sospeso.
  nascondiPannelloScript();

  // Un file SQL aperto a blocchi appartiene al contesto in cui è stato aperto.
  // Se però l'esecuzione sequenziale è in volo non si tocca nulla: chiuderlo
  // sotto i piedi di chi sta eseguendo sarebbe peggio del residuo.
  chiudiFileSql();

  const ricerca = $('#query-schema-search');
  if (ricerca) ricerca.value = '';
  filterQuerySchemaBrowser(''); // ripristina l'albero (e azzera filtroSchemaAttivo)
}

/* --------------------------------------------------------------------------
 * Tabella dei risultati: colonne misurate, ordinabili e ridimensionabili.
 * La logica pura (chiavi di confronto EJSON, calcolo delle larghezze) sta in
 * `table-cols.js`; qui restano DOM ed eventi.
 * ------------------------------------------------------------------------ */

let queryTableRows = [];   // righe NELL'ORDINE MOSTRATO (≠ currentResults se ordinate)
let queryTableCols = [];
let queryVScrollAttached = false;
let queryVirtualWindow = null;
let queryHeaderAttached = false;
let queryOrdine = [];                      // elenco di {col, dir}: ordinamento su più colonne, l'ordine dell'elenco è la priorità
let queryLarghezze = new Map();            // colonna → px
let queryLarghezzeManuali = new Set();     // colonne allargate a mano: non si ricalcolano
let queryColsSig = '';                     // firma del set di colonne
let queryRigheRef = null;                  // riferimento all'ultimo result set reso
/* L'altezza di riga non e' piu' una costante scritta qui: era 36 mentre il CSS
   ne produceva un'altra, e la finestra virtuale calcolava gli spaziatori sul
   numero sbagliato. Si legge dal token `--grid-row-h` (vedi
   `altezzaRigaGriglia` in griglia.js), che e' lo stesso che il CSS impone. */
const QUERY_OVERSCAN = 6;

// Che cosa la griglia dei RISULTATI sa fare, dichiarato. Meno della vista Dati,
// e non per dimenticanza: qui le righe non sono documenti reali (l'uscita di un
// $group non ha un _id), quindi selezione di riga e modifica in linea non
// avrebbero un bersaglio.
const CAPACITA_RISULTATI = capacita({ virtualizzazione: true });

/** Il testo che finisce in cella: identico a quello disegnato dalla griglia.
 *  Per la MISURA delle colonne bastano pochi caratteri — oltre il tetto di
 *  larghezza il resto non cambia il risultato e costerebbe una serializzazione
 *  completa del valore. */
function testoCella(val) {
  return displayValueBreve(val, 200).text ?? '';
}

/**
 * Misuratore di testo per le larghezze: un canvas fuori dal documento con lo
 * stesso font della tabella. Serve un canvas e non un nodo di prova perché
 * misurare 200 righe × N colonne inserendo elementi nel DOM significherebbe
 * altrettanti reflow a ogni query.
 */
let ctxMisura = null;
function misuratoreTesto(tabella) {
  if (ctxMisura === null) {
    try { ctxMisura = document.createElement('canvas').getContext('2d'); } catch { ctxMisura = false; }
  }
  // Nessun canvas (ambiente esotico): stima grossolana, meglio di niente.
  if (!ctxMisura) return (t) => String(t ?? '').length * 7;
  const cs = getComputedStyle(tabella);
  ctxMisura.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const ctx = ctxMisura;
  return (t) => ctx.measureText(String(t ?? '')).width;
}

/** Ricalcola le larghezze, rispettando quelle già scelte a mano dall'utente. */
function calcolaLarghezze(righe, colonne, tabella) {
  const daMisurare = colonne.filter((c) => !queryLarghezzeManuali.has(c));
  const nuove = larghezzeColonne(righe, daMisurare, {
    misura: misuratoreTesto(tabella),
    testo: testoCella,
  });
  colonne.forEach((c) => {
    if (nuove.has(c)) queryLarghezze.set(c, nuove.get(c));
    else if (!queryLarghezze.has(c)) queryLarghezze.set(c, LARGH_MIN);
  });
}

/** Intestazione: etichetta, freccia di ordinamento e maniglia di larghezza. */
function costruisciIntestazione(thead) {
  thead.innerHTML = '';
  const tr = document.createElement('tr');
  queryTableCols.forEach((colName) => {
    const th = document.createElement('th');
    th.dataset.col = colName;
    th.title = `${colName} — clic per ordinare, Shift+clic per aggiungere la colonna all'ordinamento (multi-colonna), trascina il bordo destro per allargare (doppio clic: adatta al contenuto)`;

    const label = document.createElement('span');
    label.textContent = colName;
    th.appendChild(label);

    // In ordinamento multi-colonna la freccia porta il numero di priorità:
    // ①②③ dice quale colonna decide prima a parità della precedente.
    const pos = queryOrdine.findIndex((o) => o.col === colName);
    if (pos >= 0) {
      th.classList.add('qt-sorted');
      const ind = document.createElement('span');
      ind.className = 'qt-sort-ind';
      ind.textContent = `${queryOrdine[pos].dir < 0 ? '▼' : '▲'}${queryOrdine.length > 1 ? pos + 1 : ''}`;
      th.appendChild(ind);
    }

    tr.appendChild(th);
  });
  thead.appendChild(tr);
  const manuali = queryLarghezzeManuali;
  configuraColonne(thead.closest('table'), {
    nomi: queryTableCols, righe: queryTableRows, larghezze: queryLarghezze,
    manuali,
    modificata: nome => manuali.add(nome),
  });
}

/**
 * Ordinamento a TRE stati: crescente → decrescente → nessuno. Il terzo stato
 * non è un vezzo: senza, l'ordine con cui il database ha restituito le righe
 * (che in una query con ORDER BY o in una pipeline è il risultato voluto) non
 * si potrebbe più recuperare se non rieseguendo la query.
 *
 * Con `accumula` (Shift/Ctrl+clic) la colonna entra NELL'ordinamento esistente
 * invece di sostituirlo: nuova colonna in coda (priorità più bassa), secondo
 * clic le inverte, terzo la toglie — gli altri criteri restano al loro posto.
 */
function ordinaPer(col, accumula) {
  const attuale = queryOrdine.find((o) => o.col === col);
  if (accumula) {
    if (!attuale) queryOrdine = [...queryOrdine, { col, dir: 1 }];
    else if (attuale.dir === 1) queryOrdine = queryOrdine.map((o) => (o.col === col ? { col, dir: -1 } : o));
    else queryOrdine = queryOrdine.filter((o) => o.col !== col);
  } else if (!attuale || queryOrdine.length > 1 || attuale.dir === 1) {
    // Clic semplice: la colonna diventa l'unica; se era già l'unica crescente,
    // passa a decrescente (e un terzo clic ripristina l'ordine del database).
    queryOrdine = [{ col, dir: !attuale || queryOrdine.length > 1 ? 1 : -1 }];
  } else {
    queryOrdine = [];
  }

  queryTableRows = queryOrdine.length
    ? ordinaRigheMultiple(currentResults, queryOrdine)
    : currentResults;

  const table = $('#query-result-table');
  if (!table) return;
  costruisciIntestazione(table.querySelector('thead'));
  const container = $('#query-table-view');
  if (container) container.scrollTop = 0;
  renderQueryVirtualWindow();
}

/* Gestori DELEGATI e registrati una volta sola: l'intestazione viene riscritta
   a ogni query e a ogni cambio di ordinamento. */
function attachQueryHeaderEvents() {
  const table = $('#query-result-table');
  if (!table || queryHeaderAttached) return;
  const thead = table.querySelector('thead');
  if (!thead) return;
  queryHeaderAttached = true;

  thead.addEventListener('click', (e) => {
    if (e.target.classList.contains('qt-col-resizer')) return;
    const th = e.target.closest('th');
    if (!th || !th.dataset.col) return;
    ordinaPer(th.dataset.col, e.shiftKey || e.ctrlKey || e.metaKey);
  });

}

/** Una riga del result set. Non ha identita': niente checkbox, niente `_id`. */
function disegnaRigaRisultato(row, indice) {
  const tr = document.createElement('tr');
  tr.className = indice % 2 ? 'grid-row-even' : '';
  // Niente altezza in linea: la impone il CSS con `--grid-row-h`, che e' anche
  // il numero su cui la finestra virtuale calcola gli spaziatori. Scriverla qui
  // significava tenerne una seconda copia, e questa girava per ogni riga a ogni
  // fotogramma di scorrimento.
  queryTableCols.forEach((col) => {
    const td = document.createElement('td');
    const val = row ? row[col] : undefined;
    // Testo LIMITATO: la cella ne mostra al massimo una sessantina di
    // caratteri, e questo codice gira per ~20 righe a ogni fotogramma di
    // scorrimento. Il `title` usa lo stesso testo: prima era un secondo
    // `JSON.stringify` del valore intero — su un documento da 25 MB, 60 ms
    // per cella per costruire un fumetto illeggibile.
    // Un result set non ha righe da riscrivere: qui la sola lettura non e' una
    // scelta della vista, e' l'unica cosa che ha senso.
    const geometrica = rendiCellaGeometrica(td, val, aperturaSolaLettura(val, col));
    if (!geometrica) {
      const res = displayValueBreve(val);
      // La classe del TIPO va su uno `<span>` dentro la cella, come nella vista
      // Dati, e non sul `td`. Non e' una preferenza di forma: `.type-bool` e'
      // una pillola `inline-flex`, e `display: inline-flex` su un `td` toglie
      // la cella dalla tabella. Finche' la classe stava sul `td`, le regole
      // scritte per `td .type-*` non la raggiungevano affatto — e' la ragione
      // per cui gli stessi valori erano colorati nella vista Dati e testo nudo
      // qui, pur venendo dallo stesso database. Il nodo in piu' e' esattamente
      // quello che la vista Dati paga gia' a ogni fotogramma di scorrimento.
      const span = document.createElement('span');
      if (res.cls) span.className = res.cls;
      if (res.dataVal !== undefined) span.dataset.val = res.dataVal;
      span.textContent = res.text ?? '';
      td.title = res.text ?? '';
      td.appendChild(span);
    }
    tr.appendChild(td);
  });
  return tr;
}

/**
 * La finestra visibile della tabella dei risultati.
 *
 * L'aritmetica e la scrittura del corpo non stanno piu' qui: erano una copia di
 * quelle della vista Dati — stesse operazioni, nomi di variabile diversi — e
 * correggerne una lasciava l'altra intatta. Ora sono in `griglia.js`, e questa
 * vista dichiara le capacita' che ha davvero: virtualizza, ma non seleziona
 * celle, non modifica in linea e non ha righe con identita'.
 */
function renderQueryVirtualWindow() {
  const container = $('#query-table-view');
  if (!container || !container.clientHeight) return;
  const table = $('#query-result-table');
  if (!table) return;
  const tbody = table.querySelector('tbody');
  if (!tbody) return;

  if (queryTableRows.length === 0) {
    // Zero righe non vuol dire zero colonne: se il result set ne dichiara,
    // l'intestazione resta disegnata e il corpo resta VUOTO — nessuna riga
    // finta di avviso, che gli altri consumatori del `tbody` (selezione di
    // celle, export, virtualizzazione) leggerebbero come una riga di dati.
    // Che le righe siano zero lo dice il contatore «record».
    tbody.innerHTML = '';
    return;
  }

  const altezzaRiga = altezzaRigaGriglia(container);
  const intestazione = table.querySelector('thead').getBoundingClientRect().height;
  const finestra = vaVirtualizzata(queryTableRows.length, CAPACITA_RISULTATI)
    ? finestraVirtuale({
      scrollTop: Math.max(0, container.scrollTop - intestazione),
      altezzaViewport: Math.max(0, container.clientHeight - intestazione),
      altezzaRiga,
      righeTotali: queryTableRows.length,
      overscan: QUERY_OVERSCAN,
    })
    : null;
  const inizio = finestra?.inizio ?? 0;
  const fine = finestra?.fine ?? queryTableRows.length;
  // Lo scorrimento orizzontale e i pixel dentro la stessa finestra non
  // cambiano le righe: conservarne i nodi evita lavoro e perdita di selezione.
  if (queryVirtualWindow?.righe === queryTableRows
      && queryVirtualWindow.inizio === inizio && queryVirtualWindow.fine === fine
      && queryVirtualWindow.altezzaRiga === altezzaRiga) return;

  disegnaCorpo({
    tbody,
    righe: queryTableRows,
    disegnaRiga: disegnaRigaRisultato,
    // Sotto la soglia si disegna tutto: gli spaziatori esisterebbero per
    // simulare righe che ci starebbero comunque.
    finestra,
    colonneTotali: queryTableCols.length || 1,
    conservaRighe: !!queryVirtualWindow,
  });
  queryVirtualWindow = { righe: queryTableRows, inizio, fine, altezzaRiga };
}

function attachQueryVScroll() {
  const container = $('#query-table-view');
  if (!container || queryVScrollAttached) return;
  queryVScrollAttached = true;
  let raf = 0;
  const aggiorna = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      renderQueryVirtualWindow();
    });
  };
  container.addEventListener('scroll', aggiorna, { passive: true });
  // Il pannello cambia altezza anche trascinando il divisorio, senza scroll.
  new ResizeObserver(aggiorna).observe(container);
  window.matchMedia('(pointer: coarse), (max-width: 600px)').addEventListener('change', aggiorna);
  document.addEventListener('codedb:tema', aggiorna);
}

/**
 * Render Tabella.
 *
 * `colonneDichiarate` sono le colonne che il motore ha dichiarato per QUESTO
 * result set (`columns` nella risposta, conservato anche dai risultati per
 * istruzione depositati su file). Sono un ARGOMENTO e non una deduzione dalle
 * righe, perche' un result set vuoto non ha righe da cui dedurle: senza,
 * `SELECT id, addsa FROM vuota` perdeva le intestazioni e diventava
 * indistinguibile da «nessuna query eseguita».
 */
function renderResultsTable(rows, colonneDichiarate) {
  const container = $('#query-table-view');
  if (container) {
    container.querySelectorAll('.skeleton-grid-table').forEach((t) => t.remove());
  }
  const table = $('#query-result-table');
  if (!table || !container) return;
  const thead = table.querySelector('thead');
  const tbody = table.querySelector('tbody');
  const righe = Array.isArray(rows) ? rows : [];
  renderDataEmpty(container, righe.length ? null : queryEmptyOptions());
  const cols = colonneRisultato(colonneDichiarate, righe);
  if (rows === queryRigheRef && cols.join('\u0000') === queryColsSig) {
    renderQueryVirtualWindow();
    return;
  }
  queryVirtualWindow = null;
  thead.innerHTML = '';
  tbody.innerHTML = '';

  // Nessuna colonna, nemmeno dichiarata: qui davvero non c'e' nulla da
  // disegnare (vista azzerata, errore, risultato non tabellare).
  if (!cols.length) {
    const cg = table.querySelector('colgroup');
    if (cg) cg.remove();
    queryTableRows = [];
    queryTableCols = [];
    queryColsSig = '';
    queryRigheRef = rows;
    return;
  }

  queryTableCols = cols;
  const sig = queryTableCols.join('\u0000');
  const nuoveColonne = sig !== queryColsSig;
  const nuoviDati = rows !== queryRigheRef;
  queryColsSig = sig;
  queryRigheRef = rows;

  if (nuoveColonne) {
    // Result set di un'altra forma: larghezze scelte a mano e ordinamento non
    // hanno più un riferimento: si riparte da zero.
    queryLarghezze = new Map();
    queryLarghezzeManuali = new Set();
    queryOrdine = [];
  } else {
    // Colonne sparite dal result set: escono dall'ordinamento, gli altri
    // criteri restano.
    queryOrdine = queryOrdine.filter((o) => queryTableCols.includes(o.col));
  }

  // Le larghezze si misurano sui dati nuovi; a parità di dati (cambio di vista,
  // ordinamento) si riusano quelle già calcolate, altrimenti le colonne
  // cambierebbero larghezza sotto gli occhi senza motivo.
  if (nuoveColonne || nuoviDati) calcolaLarghezze(righe, queryTableCols, table);

  // L'ordinamento è una vista: `currentResults` resta nell'ordine del database.
  queryTableRows = queryOrdine.length
    ? ordinaRigheMultiple(righe, queryOrdine)
    : righe;

  costruisciIntestazione(thead);

  attachQueryVScroll();
  attachQueryHeaderEvents();
  container.scrollTop = 0;
  if (nuoveColonne || nuoviDati) container.scrollLeft = 0;
  renderQueryVirtualWindow();
}

// Render JSON Tree View
let queryJsonRigheRef = null;
let queryJsonRoot = null;
let queryJsonRows = [];
let queryJsonNodes = new Map();
let queryJsonWindow = null;
let queryJsonScrollAttached = false;
const JSON_OVERSCAN = 8;

// Si appiattiscono solo i rami aperti. I descrittori conservano le espansioni,
// mentre i nodi DOM usciti dalla finestra vengono rilasciati.
function aggiornaRigheJson() {
  queryJsonRows = [];
  const pila = [queryJsonRoot];
  while (pila.length) {
    const riga = pila.pop();
    queryJsonRows.push(riga);
    if (!riga.aperto || riga.val === null || typeof riga.val !== 'object') continue;
    riga.figli ??= Object.keys(riga.val).map(k => ({
      val: riga.val[k], key: Array.isArray(riga.val) ? null : k,
      livello: riga.livello + 1, aperto: false,
    }));
    for (let i = riga.figli.length - 1; i >= 0; i--) pila.push(riga.figli[i]);
  }
}

function renderJsonVirtualWindow() {
  const view = $('#query-json-view');
  const container = $('#query-json-tree');
  if (!queryJsonRoot || !container || !view?.clientHeight) return;
  const css = getComputedStyle(container);
  const altezzaRiga = parseFloat(css.getPropertyValue('--json-row-h'));
  const sopra = parseFloat(css.paddingTop) || 0;
  const sotto = parseFloat(css.paddingBottom) || 0;
  // Richiudere un ramo può accorciare l'elenco sotto la posizione corrente.
  const massimo = Math.max(0, queryJsonRows.length * altezzaRiga + sopra + sotto - view.clientHeight);
  if (view.scrollTop > massimo) view.scrollTop = massimo;
  const { inizio, fine, spazioSopra, spazioSotto } = finestraVirtuale({
    scrollTop: Math.max(0, view.scrollTop - sopra), altezzaViewport: view.clientHeight,
    altezzaRiga, righeTotali: queryJsonRows.length, overscan: JSON_OVERSCAN,
  });
  if (queryJsonWindow?.righe === queryJsonRows && queryJsonWindow.inizio === inizio
      && queryJsonWindow.fine === fine && queryJsonWindow.altezzaRiga === altezzaRiga) return;

  const creaSpazio = () => {
    const spazio = document.createElement('div');
    spazio.setAttribute('aria-hidden', 'true');
    return spazio;
  };
  const prima = queryJsonWindow?.prima || creaSpazio();
  const dopo = queryJsonWindow?.dopo || creaSpazio();
  const nodi = new Map();
  for (let i = inizio; i < fine; i++) {
    const riga = queryJsonRows[i];
    const nodo = queryJsonNodes.get(riga) || buildJsonNode(riga.val, riga.key, riga.aperto, aperto => {
      riga.aperto = aperto;
      aggiornaRigheJson();
      renderJsonVirtualWindow();
    });
    nodo.classList.add('json-virtual-row');
    nodo.style.marginLeft = `${(riga.livello + 1) * 16}px`;
    nodo.dataset.jsonIndex = i;
    nodi.set(riga, nodo);
  }
  // Come nella griglia, le righe ancora visibili restano collegate: staccarle
  // e rifocalizzarle accorciava il contenitore e riportava Chrome mobile in cima.
  if (!queryJsonWindow) container.replaceChildren(prima, dopo);
  for (const [riga, nodo] of queryJsonNodes) {
    if (!nodi.has(riga)) nodo.remove();
  }
  prima.style.height = `${spazioSopra}px`;
  dopo.style.height = `${spazioSotto}px`;
  let successivo = dopo;
  for (let i = fine - 1; i >= inizio; i--) {
    const nodo = nodi.get(queryJsonRows[i]);
    if (nodo.parentNode !== container) container.insertBefore(nodo, successivo);
    successivo = nodo;
  }
  queryJsonNodes = nodi;
  queryJsonWindow = { righe: queryJsonRows, inizio, fine, altezzaRiga, prima, dopo };
}

function attachJsonVScroll() {
  const view = $('#query-json-view');
  if (!view || queryJsonScrollAttached) return;
  queryJsonScrollAttached = true;
  let frame = 0;
  const aggiorna = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderJsonVirtualWindow();
    });
  };
  view.addEventListener('scroll', aggiorna, { passive: true });
  new ResizeObserver(aggiorna).observe(view);
}

function renderResultsJsonTree(data) {
  const container = $('#query-json-tree');
  if (!container) return;
  renderDataEmpty($('#query-json-view'), !data || (Array.isArray(data) && !data.length) ? queryEmptyOptions() : null);
  // Come nella tabella, gli stessi risultati mantengono nodi, espansioni e scroll.
  if (queryJsonRigheRef === data && container.firstElementChild) {
    renderJsonVirtualWindow();
    return;
  }
  queryJsonRigheRef = null;
  queryJsonRoot = null;
  queryJsonRows = [];
  queryJsonNodes.clear();
  queryJsonWindow = null;
  container.innerHTML = '';
  const view = $('#query-json-view');
  if (view) view.scrollTop = 0;

  if (!data || (Array.isArray(data) && data.length === 0)) {
    return;
  }

  queryJsonRoot = { val: data, key: 'root', livello: 0, aperto: true };
  aggiornaRigheJson();
  attachJsonVScroll();
  renderJsonVirtualWindow();
  queryJsonRigheRef = data;
}



// Render Schema Browser (Task 2)
export function renderQuerySchemaBrowser() {
  const container = $('#query-schema-tree');
  if (!container) return;
  renderDataEmpty(container, null);
  container.innerHTML = '';

  const dbs = state.databases || [];
  if (dbs.length === 0) {
    const postgres = state.dbType === 'postgresql' || state.dbType === 'postgres';
    renderDataEmpty(container, {
      kind: 'schema', compact: true, title: postgres ? 'Nessuno schema visibile' : 'Nessun database visibile',
      description: 'Lo schema della connessione apparirà qui. Ricaricalo per cercare database, tabelle e campi disponibili.',
      actionLabel: 'Ricarica schema', onAction: () => $('#query-schema-refresh').click(),
    });
    return;
  }

  dbs.forEach((dbObj) => {
    const dbName = typeof dbObj === 'string' ? dbObj : (dbObj && dbObj.name ? dbObj.name : String(dbObj));
    const dbNode = document.createElement('div');
    dbNode.className = 'schema-node';
    // Nome "nudo" per la ricerca: il testo dell'etichetta porta con sé icone e
    // tipo delle colonne, che nel confronto sono rumore.
    dbNode.dataset.nome = dbName;
    dbNode.dataset.tipo = 'db';

    const dbLabel = document.createElement('div');
    dbLabel.className = 'schema-node-label';
    dbLabel.innerHTML = `<span>${ICO('database')} <strong>${escapeHtml(dbName)}</strong></span>`;
    refreshLucideIcons(dbLabel);

    const childrenContainer = document.createElement('div');
    childrenContainer.className = 'schema-node-children hidden';

    dbLabel.addEventListener('click', () => {
      const isHidden = childrenContainer.classList.contains('hidden');
      childrenContainer.classList.toggle('hidden', !isHidden);

      if (isHidden && childrenContainer.children.length === 0) {
        // Carica collezioni/tabelle
        fetchCollectionsForSchemaBrowser(dbName, childrenContainer);
      }
    });

    dbNode.appendChild(dbLabel);
    dbNode.appendChild(childrenContainer);
    container.appendChild(dbNode);

    // Auto-espandi il DB attivo corrente se corrisponde
    if (state.db && dbName === state.db) {
      childrenContainer.classList.remove('hidden');
      fetchCollectionsForSchemaBrowser(dbName, childrenContainer);
    }
  });

  // L'albero è appena stato ricostruito: se una ricerca è in corso va
  // ri-applicata, altrimenti la casella resta piena e il filtro sparito.
  filtroSchemaAttivo = '';
  riapplicaFiltroSchema();
}

/* Restituisce una promessa che si risolve a caricamento finito (anche in caso
   di errore): serve al filtro, che dopo aver caricato i database mancanti deve
   ri-applicarsi sui nodi appena comparsi. */
function fetchCollectionsForSchemaBrowser(dbName, container) {
  const originTab = activeTab();
  const tabId = originTab ? originTab.id : undefined;
  container.innerHTML = '<div style="color: var(--fg-dim); padding: 4px;">Caricamento schema...</div>';
  return emit('db:schema', { tabId, db: dbName })
    .then((res) => {
      // Schema Browser: il contenitore appartiene all'albero della connessione
      // mostrata; una risposta in ritardo di un altro tab lo riempirebbe di
      // tabelle inesistenti.
      if (container.isConnected === false || !isForActiveTab(res)) return;
      renderSchemaTreeForDb(dbName, container, res.collections);
      riapplicaFiltroSchema();
    })
    .catch((schemaErr) => {
      if (container.isConnected === false || !isForActiveTab(schemaErr)) return;
      // Fallback su db:collections in caso di errore
      return emit('db:collections', { tabId, db: dbName, includeCounts: false })
        .then((res) => {
          if (container.isConnected === false || !isForActiveTab(res)) return;
          renderSchemaTreeForDb(dbName, container, res.collections);
          riapplicaFiltroSchema();
        })
        .catch((err) => {
          if (container.isConnected === false || !isForActiveTab(err)) return;
          container.innerHTML = `<div style="color: var(--danger); font-size: 0.85em;">${escapeHtml(err.message || 'Errore caricamento')}</div>`;
        });
    });
}

function renderSchemaTreeForDb(dbName, container, collections) {
  const tabId = activeTab()?.id;
  container.innerHTML = '';
  if (!collections || !collections.length) {
    container.innerHTML = '<div style="color: var(--fg-dim); font-size: 0.85em; padding-left: 6px;">(Nessuna collezione/tabella)</div>';
    return;
  }

  collections.forEach((item) => {
    const collName = typeof item === 'string' ? item : (item && item.name ? item.name : String(item));
    const fields = (item && Array.isArray(item.fields)) ? item.fields : [];

    const collNode = document.createElement('div');
    collNode.className = 'schema-node';
    collNode.dataset.nome = collName;
    collNode.dataset.tipo = 'coll';

    const collLabel = document.createElement('div');
    collLabel.className = 'schema-node-label';
    collLabel.draggable = true;
    const icon = ICO(isSqlType(state.dbType) ? 'table-2' : 'folder');
    collLabel.innerHTML = `<span>${icon} <strong>${escapeHtml(collName)}</strong></span>`;
    refreshLucideIcons(collLabel);

    // Drag & Drop e doppio clic inseriscono il nome nell'editor: va scritto
    // come lo scriverebbe chi conosce il motore, cioè QUOTATO quando serve.
    // Su PostgreSQL un nome con una maiuscola, senza apici, viene abbassato dal
    // motore: `FROM diego.Prova` va a cercare `diego.prova` e la query fallisce
    // dicendo che la tabella non esiste.
    collLabel.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', nomePerEditor(collName));
    });

    collegaInserimentoSchema(collLabel, collName);

    const fieldsContainer = document.createElement('div');
    fieldsContainer.className = 'schema-node-children hidden';

    if (fields.length > 0) {
      fields.forEach((field) => {
        const fieldName = typeof field === 'string' ? field : (field.name || field.column || JSON.stringify(field));
        const fieldType = typeof field === 'object' ? (field.type || (Array.isArray(field.types) ? field.types.join('|') : (field.dataType || ''))) : '';

        const fieldNode = document.createElement('div');
        fieldNode.className = 'schema-node';
        fieldNode.dataset.nome = fieldName;
        fieldNode.dataset.tipo = 'campo';

        const fieldLabel = document.createElement('div');
        fieldLabel.className = 'schema-node-label';
        fieldLabel.draggable = true;
        fieldLabel.style.fontSize = '0.85em';
        fieldLabel.innerHTML = `<span>${ICO('dot')} ${escapeHtml(fieldName)}</span> ${fieldType ? `<span class="schema-node-type">${escapeHtml(fieldType)}</span>` : ''}`;
        refreshLucideIcons(fieldLabel);

        fieldLabel.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('text/plain', nomePerEditor(fieldName));
        });

        collegaInserimentoSchema(fieldLabel, fieldName);

        fieldNode.appendChild(fieldLabel);
        fieldsContainer.appendChild(fieldNode);
      });
    } else {
      fieldsContainer.innerHTML = '<div style="color: var(--fg-dim); font-size: 0.85em; padding-left: 6px;">(Nessun campo rilevato)</div>';
    }

    let relazioniCaricate = false;
    collLabel.addEventListener('click', (e) => {
      if (e.target.closest('.mini-btn')) return;
      setQueryTarget(dbName, collName);
      fieldsContainer.classList.toggle('hidden');
      if (fieldsContainer.classList.contains('hidden') || relazioniCaricate || !isSqlType(state.dbType)) return;
      relazioniCaricate = true;
      emit('collection:relations', { tabId, db: dbName, coll: collName }).then((res) => {
        if (!fieldsContainer.isConnected || !isForActiveTab(res)) return;
        for (const rel of res.relazioni || []) {
          const coppie = rel.coppie || [{ campo: rel.campo, colonna: rel.colonna }];
          const nodo = document.createElement('div');
          nodo.className = 'schema-node schema-relazione';
          nodo.dataset.tipo = 'campo';
          nodo.dataset.nome = `${rel.nome || ''} ${coppie.map((p) => p.campo).join(' ')}`;
          nodo.textContent = `${rel.nome || 'Chiave esterna'}: (${coppie.map((p) => p.campo).join(', ')}) → ${rel.db || dbName}.${rel.tabella} (${coppie.map((p) => p.colonna).join(', ')})`;
          fieldsContainer.appendChild(nodo);
        }
        riapplicaFiltroSchema();
      }).catch((err) => {
        relazioniCaricate = false;
        if (fieldsContainer.isConnected && isForActiveTab(err)) notifica(err.message, { tipo: 'errore', titolo: "Risultati query" });
      });
    });

    collNode.appendChild(collLabel);
    collNode.appendChild(fieldsContainer);
    container.appendChild(collNode);
  });
}

/* ---------------------------------------------------------------------------
 * Filtro dello Schema Browser.
 *
 * L'albero ha tre livelli (database ▸ tabella/collezione ▸ campo) e la versione
 * precedente confrontava la stringa cercata con l'etichetta di OGNI nodo,
 * nascondendo quelli che non corrispondevano — senza mai guardare i figli. Su
 * un albero gerarchico è il difetto peggiore possibile: cercando il nome di una
 * tabella, il database che la contiene non corrisponde, viene nascosto, e con
 * lui sparisce la tabella trovata. In pratica il filtro funzionava solo per i
 * nomi di database.
 *
 * Le regole ora sono quelle che ci si aspetta da un albero:
 *   1. un nodo resta visibile se corrisponde lui, un suo ANTENATO o un suo
 *      DISCENDENTE (quindi il percorso verso un risultato non si interrompe);
 *   2. i rami che portano a un risultato si APRONO da soli, altrimenti il match
 *      resterebbe dentro un nodo chiuso;
 *   3. cancellando la ricerca l'albero torna com'era, aperture comprese;
 *   4. il confronto è sul NOME (dataset.nome), non sul testo dell'etichetta:
 *      quello contiene anche il tipo della colonna, e cercare "int" tirava su
 *      ogni colonna intera del database.
 * Resta un limite dichiarato: i database non ancora espansi non hanno figli nel
 * DOM (le tabelle si caricano su richiesta), quindi non sono cercabili finché
 * non li si carica — e il pannello lo dice, con un pulsante che li carica.
 * ------------------------------------------------------------------------- */

let filtroSchemaAttivo = '';

/**
 * Ricorsione sull'albero. Restituisce DUE informazioni, e tenerle distinte è il
 * punto: `visibile` (il nodo resta a schermo) e `trovato` (il nodo o qualcosa
 * sotto di lui corrisponde davvero). Un discendente di un nodo trovato è
 * visibile ma NON trovato — confondere le due cose fa aprire da solo l'intero
 * sottoalbero di ogni risultato: cercata una tabella, si spalancano tutti i suoi
 * campi, e cercato un database si spalanca tutto il database.
 */
function visitaNodoSchema(nodo, q, antenatoTrovato) {
  const nome = (nodo.dataset.nome || '').toLowerCase();
  const proprio = !!q && nome.includes(q);
  const dentroUnMatch = antenatoTrovato || proprio;

  const cont = nodo.querySelector(':scope > .schema-node-children');
  let discendenteTrovato = false;
  if (cont) {
    cont.querySelectorAll(':scope > .schema-node').forEach((figlio) => {
      if (visitaNodoSchema(figlio, q, dentroUnMatch).trovato) discendenteTrovato = true;
    });
  }

  const visibile = !q || proprio || discendenteTrovato || antenatoTrovato;
  nodo.classList.toggle('schema-nascosto', !visibile);
  nodo.classList.toggle('schema-hit', proprio);

  // Si apre solo il ramo che PORTA a un risultato; il nodo che corrisponde di
  // suo resta com'era (trovata la tabella, i suoi campi non si spalancano).
  if (cont && q && discendenteTrovato) cont.classList.remove('hidden');

  return { visibile, trovato: proprio || discendenteTrovato };
}

function filterQuerySchemaBrowser(query) {
  const albero = $('#query-schema-tree');
  if (!albero) return;
  const q = String(query || '').trim().toLowerCase();

  const contenitori = albero.querySelectorAll('.schema-node-children');

  if (q && !filtroSchemaAttivo) {
    // Inizio di una ricerca: si annota lo stato di apertura per poterlo
    // ripristinare quando la casella viene svuotata.
    contenitori.forEach((c) => { c.dataset.eraChiuso = c.classList.contains('hidden') ? '1' : '0'; });
  }

  albero.querySelectorAll(':scope > .schema-node').forEach((nodo) => {
    visitaNodoSchema(nodo, q, false);
  });
  const trovati = q ? albero.querySelectorAll('.schema-hit').length : 0;

  if (!q && filtroSchemaAttivo) {
    contenitori.forEach((c) => {
      // Chi non ha l'attributo è nato DURANTE la ricerca — i database caricati
      // da "Cerca anche negli altri N database", o l'espansione automatica del
      // database attivo — e il suo stato di apertura non è mai stato deciso
      // dall'utente: il predefinito è chiuso. Saltarli li lasciava spalancati
      // dopo aver svuotato la casella.
      const eraChiuso = c.dataset.eraChiuso === undefined ? '1' : c.dataset.eraChiuso;
      c.classList.toggle('hidden', eraChiuso === '1');
      delete c.dataset.eraChiuso;
    });
  }

  filtroSchemaAttivo = q;
  aggiornaNotaFiltroSchema(albero, q, trovati);
}

/**
 * Nota sotto l'albero: quanti risultati, e soprattutto quanti database NON sono
 * stati cercati perché le loro tabelle non sono ancora state caricate. Senza
 * questa riga, "nessun risultato" sarebbe una risposta falsa: la tabella cercata
 * può benissimo esserci, in un database mai aperto.
 */
function aggiornaNotaFiltroSchema(albero, q, trovati) {
  let nota = $('#query-schema-filtro-nota');
  if (!nota) {
    nota = document.createElement('div');
    nota.id = 'query-schema-filtro-nota';
    nota.className = 'query-schema-filtro-nota';
    albero.parentNode.insertBefore(nota, albero.nextSibling);
  }

  if (!q) {
    nota.classList.add('hidden');
    nota.innerHTML = '';
    return;
  }

  const daCaricare = [...albero.querySelectorAll(':scope > .schema-node')].filter((n) => {
    const c = n.querySelector(':scope > .schema-node-children');
    return c && c.children.length === 0;
  });

  nota.classList.remove('hidden');
  nota.innerHTML = '';

  const riga = document.createElement('div');
  riga.textContent = trovati > 0
    ? `${trovati} corrispondenz${trovati === 1 ? 'a' : 'e'}`
    : 'Nessuna corrispondenza fra gli elementi già caricati';
  nota.appendChild(riga);

  if (daCaricare.length) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mini-btn';
    btn.textContent = `Cerca anche negli altri ${daCaricare.length} database`;
    btn.title = 'Le tabelle si caricano su richiesta: i database mai aperti non sono ancora cercabili';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = 'Caricamento…';
      Promise.all(daCaricare.map((n) => {
        const c = n.querySelector(':scope > .schema-node-children');
        c.classList.remove('hidden');
        return fetchCollectionsForSchemaBrowser(n.dataset.nome, c);
      })).then(() => {
        filterQuerySchemaBrowser($('#query-schema-search')?.value || q);
      });
    });
    nota.appendChild(btn);
  }
}

/** Ri-applica il filtro corrente: l'albero viene ricostruito di continuo
 *  (nuovi database, tabelle caricate su richiesta) e i nodi nuovi nascono
 *  senza sapere che c'è una ricerca in corso. */
function riapplicaFiltroSchema() {
  const input = $('#query-schema-search');
  if (input && input.value.trim()) filterQuerySchemaBrowser(input.value);
}

/**
 * Il nome di una tabella o di una colonna come va scritto nell'editor.
 *
 * Su MongoDB in sintassi shell il nome si scrive nudo (`db.Prova.find()`); in
 * SQL invece passa dalle regole del motore. La lingua la decide il testo già
 * presente nell'editor, come per il completamento automatico.
 */
function nomePerEditor(nome) {
  const editor = $('#query-editor-input');
  const testo = editor ? editor.value : '';
  const cursore = editor ? (editor.selectionStart || 0) : 0;
  // Le stesse due regole del completamento automatico, prese da lì invece di
  // riscriverle: due copie della stessa decisione divergono alla prima modifica
  // che se ne ricorda una sola.
  const scelto = $('#query-target-engine')?.value || 'auto';
  const lingua = motoreDalTesto(testo, cursore) || ripiegoLingua(scelto);
  if (lingua !== 'sql') return nome;
  return quotaIdentificatore(nome, dbmsCorrente(scelto));
}

let ultimoToccoSchema = null;
let inserimentoTouchAlle = -Infinity;
let cursoreSchema = null;

function ricordaCursoreSchema() {
  const input = $('#query-editor-input');
  cursoreSchema = { codice: input.value, start: input.selectionStart, end: input.selectionEnd };
}

function collegaInserimentoSchema(label, nome) {
  label.addEventListener('click', e => {
    if (e.pointerType !== 'touch') return;
    const precedente = ultimoToccoSchema;
    ultimoToccoSchema = { label, tempo: e.timeStamp, x: e.clientX, y: e.clientY };
    if (precedente?.label !== label || e.timeStamp - precedente.tempo > 400
        || Math.hypot(e.clientX - precedente.x, e.clientY - precedente.y) > 24) return;
    ultimoToccoSchema = null;
    inserimentoTouchAlle = performance.now();
    e.preventDefault();
    e.stopImmediatePropagation();
    insertTextInEditor(nomePerEditor(nome), true);
  });
  label.addEventListener('dblclick', () => {
    // Alcune WebView emettono anche dblclick dopo il secondo tocco.
    if (performance.now() - inserimentoTouchAlle < 500) return;
    insertTextInEditor(nomePerEditor(nome));
  });
}

function insertTextInEditor(text, touch = false) {
  const input = $('#query-editor-input');
  if (!input) return;
  // Chrome touch può azzerare la selezione del textarea sfocato fra due tocchi.
  const salvato = $('#query-schema-sidebar')?.classList.contains('open') && cursoreSchema?.codice === input.value;
  const start = salvato ? cursoreSchema.start : input.selectionStart || 0;
  const end = salvato ? cursoreSchema.end : input.selectionEnd || 0;
  const val = input.value;
  input.value = val.substring(0, start) + text + val.substring(end);
  input.selectionStart = input.selectionEnd = start + text.length;
  ricordaCursoreSchema();
  const mobile = touch || window.matchMedia('(max-width: 900px)').matches;
  // Nel drawer l'editor è coperto: aprire qui la tastiera nasconderebbe lo schema.
  if (!mobile) input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (mobile) toast(`Inserito «${text}» nella query.`);
}

// Il run appartiene al documento: due schede della stessa connessione possono eseguire insieme.

/* ---------------------------------------------------------------------------
 * Bersaglio della tab Query & Aggregate.
 *
 * Il default e' il contesto del workspace (la collection aperta): `state.db` /
 * `state.coll`. Cliccando una tabella nello Schema Browser, o eseguendo un
 * `USE <db>`, si fissa un bersaglio ESPLICITO che vince sul contesto.
 *
 * Quel bersaglio pero' deve decadere quando il contesto cambia, e viveva in due
 * variabili di MODULO: una volta scelto un database restava per sempre, per
 * tutti i tab di connessione e per tutte le collection aperte dopo — la query
 * continuava a girare sul primo database toccato. Ora sta nello stato del tab
 * (`state.queryDb`/`state.queryColl`, vedi freshState in tabs.js) e viene
 * azzerato all'attivazione di un coll-tab (colltabs.js), cosi' la tab segue di
 * nuovo cio' che l'utente sta guardando.
 * ------------------------------------------------------------------------- */

/** Imposta il bersaglio esplicito (null/undefined = torna a seguire il contesto). */
export function setQueryTarget(db, coll) {
  state.queryDb = db || null;
  state.queryColl = coll || null;
  renderQueryTarget();
}

/** Bersaglio effettivo su cui girera' la prossima query. */
export function queryTarget() {
  return { db: state.queryDb || state.db || null, coll: state.queryColl || state.coll || null };
}

// Etichette brevi del motore per il pulsante: quelle della select dicono anche
// a cosa serve ciascun motore, e servono l\u00ec dentro (si sceglie una volta); nella
// barra deve restare leggibile il bersaglio, che \u00e8 l'informazione che cambia.
const ETICHETTA_MOTORE = {
  auto: 'Auto',
  mysql: 'MySQL',
  postgresql: 'PostgreSQL',
  mongodb: 'MongoDB',
  mongosh: 'mongosh',
  crossdb: 'Cross-DB',
};

// Indicatore sempre visibile nella barra della tab: prima non c'era modo di
// sapere su quale database si stesse per eseguire. Da qui passa anche il
// MOTORE, che \u00e8 la seconda met\u00e0 della stessa domanda ("dove e come gira") e
// prima occupava una select larga sempre a schermo.
export function renderQueryTarget() {
  renderMongosh();
  renderNativeTargets();
  aggiornaControlliFileQuery(state.dbType);
  const el = $('#query-target-label');
  if (!el) return;
  const { db, coll } = queryTarget();
  const explicit = !!state.queryDb;
  // Il database si accorcia prima della collection; i nomi restano dati, anche se contengono HTML.
  el.innerHTML = db
    ? `<span class="query-target-db${coll ? '' : ' query-target-current'}">${esc(db)}</span>`
      + (coll ? ` ${ICO('chevron-right')} <span class="query-target-current">${esc(coll)}</span>` : '')
    : '<span class="query-target-empty">nessun database selezionato</span>';
  refreshLucideIcons(el);
  el.classList.toggle('query-target-explicit', explicit);

  const motore = $('#query-target-engine')?.value || 'auto';
  const etichettaMotore = $('#query-target-engine-label');
  if (etichettaMotore) {
    etichettaMotore.textContent = ETICHETTA_MOTORE[motore] || motore;
    // Un motore FORZATO \u00e8 una scelta che sopravvive a ogni esecuzione e non si
    // vede pi\u00f9 da nessun'altra parte: va distinto da "Auto", altrimenti una
    // query che gira sul motore sbagliato non ha alcun indizio a schermo.
    etichettaMotore.classList.toggle('query-engine-explicit', motore !== 'auto');
  }

  const btn = $('#query-target-btn');
  if (btn) {
    btn.title = [
      db ? `Esegui su: ${activeTab()?.label || ''} / ${db}${coll ? ' / ' + coll : ''}` : 'Nessun database selezionato.',
      motore === 'auto'
        ? 'Motore: deciso dal tipo del database corrente.'
        : `Motore forzato: ${ETICHETTA_MOTORE[motore] || motore}.`,
      db
        ? (explicit
          ? `Bersaglio scelto a mano nello Schema Browser (la collection aperta \u00e8 ${state.db || 'nessuna'}).`
          : 'Bersaglio: la collection aperta nel workspace.')
        : 'Apri una collection oppure scegli una tabella nello Schema Browser.',
    ].join('\n');
  }

  const reset = $('#query-target-reset');
  if (reset) reset.classList.toggle('hidden', !explicit);
}

export function cancelActiveQuery() {
  const stopBtn = $('#query-stop-btn');
  if (stopBtn) stopBtn.classList.add('hidden');

  // runId e tabId devono venire dallo STESSO tab: si legge il tab attivo una
  // volta sola e da lì il suo runId, invece di incrociare una variabile di
  // modulo con il tab del momento.
  const curTab = activeTab();
  const q = queryDocument(curTab);
  const runIdToCancel = q?.runId;
  if (runIdToCancel) {
    q.runId = null;
    q.metrics = ['cancelled'];
    const currentTabId = curTab ? curTab.id : undefined;
    emit('query:cancel', { tabId: currentTabId, runId: runIdToCancel, dbSessionId: q.runDbSessionId })
      .catch((err) => console.warn('[QueryTab] Errore invio query:cancel:', err));
    markPaused(runIdToCancel);
    renderResults(currentResults, currentColumns);
    updateQueryMetrics('cancelled');
    feedbackQuery('cancelled');
    toast('Query annullata dall\'utente');
  }
}

/**
 * Esecuzione della query o dello script.
 *
 * @param {{code?: string}} [opzioni] `code` esegue QUEL testo invece del
 *   contenuto dell'editor: serve a "esegui solo la selezione" (Ctrl+Invio su
 *   un pezzo di script) senza duplicare tutto il percorso di esecuzione.
 */
export function runQuery(opzioni = {}) {
  const editorInput = $('#query-editor-input');
  if (!editorInput) return;
  const code = String(opzioni.code || editorInput.value).trim();
  if (!code) return;
  const sorgenteErrore = contestoErroreQuery(code, !!opzioni.code);

  // Una nuova esecuzione azzera la segnalazione precedente.
  segnalaRigaErrore(0);
  currentErrorMark = null;
  segnalaErroreQuery(null);
  renderQueryError(null);
  queryDocument().errorMark = null;

  const engine = $('#query-target-engine')?.value || 'auto';

  // Più istruzioni = SCRIPT: percorso diverso (esecuzione a passi lato server,
  // con progresso, pausa e ripresa) invece dell'ack unico di `query:execute`.
  // Il conteggio qui serve solo a scegliere la strada: quante siano davvero lo
  // decide il server, che è l'unico a dividere il testo per l'esecuzione.
  // La cronologia registra al LANCIO, non alla risposta: una query annullata,
  // andata in timeout o interrotta da un F5 è proprio quella che si vuole
  // ritrovare, e alla risposta non ci arriverebbe mai. L'esito si aggiunge dopo.
  const bersaglioStorico = queryTarget();
  const dbms = dbmsCorrente(engine);
  const script = engine !== 'mongosh' && isScript(code, { dbms, backslashEscape: dbms === 'mysql' });
  const idStorico = registraEsecuzione({
    code,
    engine,
    db: bersaglioStorico.db,
    coll: bersaglioStorico.coll,
    conn: connCorrente(),
    dbType: state.dbType,
    script,
  });

  if (script) {
    const { db: scriptDb, coll: scriptColl } = queryTarget();
    return runScript({
      code,
      engine,
      db: scriptDb,
      coll: scriptColl,
      stopOnError: !!$('#query-stop-on-error')?.checked,
      sorgenteErrore,
    });
  }
  updateQueryMetrics('running');
  feedbackQuery('running');
  // Locale al singolo run: due query contemporanee, anche su tab diversi, non
  // devono sovrascriversi l'istante di partenza.
  const executionStartedAt = performance.now();

  const stopBtn = $('#query-stop-btn');
  if (stopBtn) stopBtn.classList.remove('hidden');

  const runId = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : (Date.now() + '-' + Math.random().toString(36).slice(2));
  const curTab = activeTab();
  const currentTabId = curTab ? curTab.id : undefined;
  // Il run appartiene al tab che lo lancia: il tab d'origine è quello a cui
  // andranno l'annullamento e l'azzeramento alla risposta.
  const statoRun = (curTab && curTab.state) || state;
  const documentoRun = queryDocument(curTab);
  if (isScriptActive(documentoRun.scriptRunId)) abortScript(documentoRun.scriptRunId);
  documentoRun.scriptRunId = null;
  nascondiPannelloScript();
  if (documentoRun.runId) emit('query:cancel', { tabId: currentTabId, runId: documentoRun.runId, dbSessionId: documentoRun.runDbSessionId }).catch(() => {});
  documentoRun.runId = runId;
  documentoRun.runDbSessionId = statoRun.dbSessionId;
  documentoRun.metrics = ['running'];
  const { db: targetDb, coll: targetColl } = queryTarget();
  const connName = curTab?.label || 'Connessione';
  const collTabId = state.activeCollId || null;

  const pendingHandle = trackPending({
    runId,
    code,
    engine,
    db: targetDb,
    coll: targetColl,
    connName,
    tabId: currentTabId,
    collTabId
  });

  // Emissione evento socket query:execute
  return eseguiQueryConRipresa({
    code,
    engine,
    db: targetDb,
    coll: targetColl,
    dbType: state.dbType,
    tabId: currentTabId,
    dbSessionId: documentoRun.runDbSessionId,
    runId
  }, () => documentoRun.runId === runId, (inviati, totale) => {
    if (documentoRun.runId === runId && documentoVisibile(curTab, collTabId)) mostraInvioQuery(inviati, totale);
  })
    .then((res) => {
      const elapsed = Math.round(performance.now() - executionStartedAt);
      // Si azzera nello stato del TAB D'ORIGINE (res._state), non in quello
      // attivo al ritorno della risposta.
      const stRun = (res && res._state) || statoRun;
      const latest = documentoRun.runId === runId;
      const stessoContesto = latest && documentoVisibile(curTab, collTabId);
      const strutturaCambiata = cambiaStruttura(code);
      if (latest) documentoRun.runId = null;

      pendingHandle.done(res, elapsed);
      segnaTraguardo('query'); // primi passi della guida (no-op se già fatto)
      const rows = res.data || res.docs || res.rows || [];
      if (latest && res.runtime === 'mongosh') risultatoMongosh(currentTabId, res);
      // `columns` e' la dichiarazione del motore su QUESTO result set: e'
      // l'unica cosa che descrive una SELECT senza righe.
      const colonne = Array.isArray(res.columns) ? res.columns : [];
      const metrics = ['success', elapsed, rows.length, null, !!res.truncated];
      if (latest) Object.assign(documentoRun, { results: rows, columns: colonne, metrics });
      aggiornaEsecuzione(idStorico, { esito: 'ok', ms: elapsed, righe: rows.length });

      // Se il server segnala un cambio di database (es. via USE <dbname>).
      // Il bersaglio appartiene al tab CHE HA ESEGUITO, non a quello attivo al
      // ritorno della risposta: `state` è un Proxy sul tab attivo, quindi
      // scriverci direttamente spostava il bersaglio del tab sbagliato — e la
      // query successiva partiva verso un altro database senza alcun avviso.
      if (latest && res && res.activeDb) {
        documentoRun.targetDb = res.activeDb;
        documentoRun.targetColl = null;
      }
      if (stessoContesto && res && res.activeDb) {
        const st = res._state || state;
        st.queryDb = res.activeDb;
        st.queryColl = null;
        if (isForActiveTab(res)) renderQueryTarget();
      }

      // Il pannello dei risultati è unico: i risultati di un tab passato in
      // background restano nello storico delle query in sospeso, ma non devono
      // sostituire ciò che l'utente sta guardando su un'altra connessione.
      if (stessoContesto && stopBtn) stopBtn.classList.add('hidden');
      if (strutturaCambiata) {
        // Anche il completamento automatico tiene una copia dello schema: dopo
        // una DDL proporrebbe tabelle che non esistono più.
        invalidaSchemaIntellisense();
        stRun.schemaDirty = true;
        if (isForActiveTab(res)) {
          stRun.schemaDirty = false;
          refreshDbTree();
        }
      }
      if (stessoContesto && isForActiveTab(res)) {
        updateQueryMetrics(...metrics);
        feedbackQuery('success');
        renderResults(rows, colonne);
        mostraRisultatiQueryRiuscita();
      }
      return res;
    })
    .catch((err) => {
      const elapsed = Math.round(performance.now() - executionStartedAt);
      const stRunErr = (err && err._state) || statoRun;
      const latest = documentoRun.runId === runId;
      const stessoContesto = latest && documentoVisibile(curTab, collTabId);
      if (latest) Object.assign(documentoRun, { runId: null, results: [], columns: [], metrics: ['error', elapsed, 0, err.message] });
      if (latest) registraErroreQuery(documentoRun, err, sorgenteErrore);

      pendingHandle.fail(err, elapsed);
      aggiornaEsecuzione(idStorico, { esito: 'errore', ms: elapsed });
      if (stessoContesto && stopBtn) stopBtn.classList.add('hidden');
      if (stessoContesto && isForActiveTab(err)) {
        updateQueryMetrics('error', elapsed, 0, err.message || 'Errore durante l\'esecuzione della query');
        feedbackQuery('error');
        renderResults([], []);
        mostraErroreQuery(documentoRun.errorMark);
      }
      throw err;
    });
}

// Esportazione dei risultati raw da memoria (tutti i record caricati)
export function exportQueryResults(format) {
  if (!currentResults || !currentResults.length) {
    toast('Nessun dato da esportare.');
    return;
  }

  // Si esporta quello che si VEDE: se la tabella è ordinata per una colonna, un
  // CSV nell'ordine originale del database sarebbe una sorpresa silenziosa.
  const rows = (queryOrdine.length && queryTableRows.length === currentResults.length)
    ? queryTableRows
    : currentResults;
  const headers = colonneRisultato(currentColumns, rows);

  let content = '';
  let filename = `query_result_${Date.now()}`;
  let mimeType = 'text/plain';

  // "Quello che si vede" vale anche per i VALORI, non solo per l'ordine delle
  // righe: la tabella disegna un ObjectId come 507f… e una data come istante
  // leggibile, mentre l'export scriveva la forma EJSON grezza. displayValue è
  // la forma esatta e non troncata — la stessa che la griglia dati copia negli
  // appunti (cellselect.js), così due export della stessa cella coincidono.
  // Il JSON converte ricorsivamente i wrapper EJSON senza modificare le righe.
  const testoCella = (val) => (val === null || val === undefined ? '' : displayValue(val).text);

  // Letterali SQL, non stringhe infilate fra apici. Tre difetti distinti da
  // chiudere: NULL fra apici diventava la stringa vuota e i numeri diventavano
  // stringhe; l'apice veniva protetto con la barra rovesciata, che è
  // un'estensione MySQL (su PostgreSQL, uno dei tre DBMS supportati, lo
  // standard è il RADDOPPIO e lo script risultava errato o interpretato
  // diversamente); e la barra rovesciata nel valore non veniva raddoppiata,
  // quindi un valore che finisce con "\" spostava la fine della stringa e
  // concatenava il valore successivo.
  // Il nome di una colonna si scrive con la regola unica del repo, non con i
  // backtick di MySQL scritti a mano: quelli davano uno script non eseguibile
  // su PostgreSQL, esattamente come faceva l'escape con la barra rovesciata
  // corretto qui sotto. Il motore è lo stesso che sceglie il completamento.
  const motoreExport = dbmsCorrente($('#query-target-engine')?.value || 'auto') || 'mysql';
  const qNome = (nome) => quotaSempre(nome, motoreExport);

  const letteraleSql = (v) => {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
    const testo = testoCella(v);
    // Un $numberLong/$numberDecimal è un numero, non un testo.
    if (ejsonKind(v) === 'number' && testo !== '' && Number.isFinite(Number(testo))) return testo;
    return `'${testo.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  };

  if (format === 'csv') {
    filename += '.csv';
    mimeType = 'text/csv';
    content = headers.join(',') + '\n';
    rows.forEach((r) => {
      const vals = headers.map((h) => {
        const strVal = testoCella(r ? r[h] : '');
        return `"${strVal.replace(/"/g, '""')}"`;
      });
      content += vals.join(',') + '\n';
    });
  } else if (format === 'json') {
    filename += '.json';
    mimeType = 'application/json';
    content = serializzaJsonStandard(rows);
  } else if (format === 'sql') {
    filename += '.sql';
    mimeType = 'application/sql';
    content = rows.map((r) => {
      const rowCols = Object.keys(r).map(qNome).join(', ');
      const vals = Object.values(r).map(letteraleSql).join(', ');
      return `INSERT INTO ${qNome('query_result')} (${rowCols}) VALUES (${vals});`;
    }).join('\n');
  }

  const blob = new Blob([content], { type: mimeType });
  return scaricaFile(blob, filename);
}
