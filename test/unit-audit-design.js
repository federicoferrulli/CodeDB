'use strict';

/* ---------------------------------------------------------------------------
 * Test unitari di verifica dei fix di audit Design, Temi, WCAG e Accessibilità
 * (finding #9, #10, #11, #23, #24, #25, #26, #32).
 *
 * Nessun database, nessun browser: verifica sia i contratti CSS/HTML/WCAG
 * (token definiti, contrasti calcolati su palette reale Dark/Light, semantica
 * ARIA, reduced-motion) sia il comportamento reale di `theme-colori.js` e
 * `transfers.js` (aggiornamento in-place con preservazione focus e toggle
 * icona Lucide).
 * ------------------------------------------------------------------------- */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mod = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

function extractCssVars(css) {
  const vars = {};
  for (const m of css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
    vars[m[1]] = m[2].trim();
  }
  return vars;
}

function parsePaletteFromTokens(tokensCss) {
  const clean = stripCssComments(tokensCss);
  const darkStart = clean.indexOf(':root,\n:root[data-theme="dark"]') !== -1
    ? clean.indexOf(':root,\n:root[data-theme="dark"]')
    : clean.indexOf(':root[data-theme="dark"]');
  const lightStart = clean.indexOf(':root[data-theme="light"]');
  const transStart = clean.indexOf('.tema-inchiostro-velo');
  assert.ok(darkStart >= 0 && lightStart > darkStart, 'blocchi dark/light presenti in tokens.css');
  const darkBlock = clean.slice(darkStart, lightStart);
  const lightBlock = clean.slice(lightStart, transStart > lightStart ? transStart : clean.length);
  return {
    dark: extractCssVars(darkBlock),
    light: extractCssVars(lightBlock),
  };
}

function hexToRgb(hex) {
  const s = hex.trim().replace(/^#/, '');
  const full = s.length === 3 ? s.split('').map((c) => c + c).join('') : s;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function parseColor(val, palette) {
  let cur = val.trim();
  for (let i = 0; i < 6 && cur.startsWith('var('); i += 1) {
    const m = cur.match(/^var\(\s*(--[a-zA-Z0-9_-]+)/);
    if (!m || !palette[m[1]]) break;
    cur = palette[m[1]].trim();
  }
  if (/^#[0-9a-fA-F]{3,6}$/.test(cur)) {
    const [r, g, b] = hexToRgb(cur);
    return { r, g, b, a: 1 };
  }
  const rgba = cur.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  if (rgba) {
    return { r: Number(rgba[1]), g: Number(rgba[2]), b: Number(rgba[3]), a: rgba[4] !== undefined ? Number(rgba[4]) : 1 };
  }
  throw new Error(`Colore non risolvibile: "${val}" -> "${cur}"`);
}

function compositeOver(fg, bg) {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function relLum({ r, g, b }) {
  const c = [r, g, b].map((v) => {
    const n = v / 255;
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/* ---------- Mini-DOM in memoria per provare `transfers.js` dal vivo -------- */

function createMiniDom() {
  const byId = new Map();

  class ClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    _syncFromString(str) {
      this.set = new Set(String(str || '').trim().split(/\s+/).filter(Boolean));
    }
    add(...cls) { cls.forEach((c) => this.set.add(c)); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); }
    contains(c) { return this.set.has(c); }
    toggle(c, force) {
      const next = force !== undefined ? Boolean(force) : !this.set.has(c);
      if (next) this.set.add(c); else this.set.delete(c);
      return next;
    }
    toString() { return [...this.set].join(' '); }
  }

  class MiniElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.nodeName = this.tagName;
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.style = {
        setProperty(k, v) { this[k] = String(v); },
        removeProperty(k) { delete this[k]; },
      };
      this.classList = new ClassList(this);
      this.listeners = new Map();
      this.disabled = false;
      this.title = '';
      this.type = '';
      this._textContent = '';
      this._innerHTML = '';
    }
    get ownerDocument() { return doc; }
    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.children.indexOf(this);
      return i >= 0 ? this.parentNode.children[i + 1] || null : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
      }
    }
    prepend(...nodes) {
      for (const n of [...nodes].reverse()) {
        if (n && typeof n === 'object') this.insertBefore(n, this.children[0] || null);
      }
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) {
      if (this.id) byId.delete(this.id);
      this.attributes.set('id', String(v));
      if (v) byId.set(String(v), this);
    }
    get className() { return this.classList.toString(); }
    set className(v) { this.classList._syncFromString(v); }
    get textContent() { return this._textContent; }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this._innerHTML = '';
      this.children = [];
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(html) {
      this._innerHTML = String(html ?? '');
      this._textContent = '';
      // Se un nodo aveva il focus dentro questo ramo, la riscrittura innerHTML lo perde (come nel browser).
      if (doc.activeElement && this.contains(doc.activeElement) && doc.activeElement !== this) {
        doc.activeElement = doc.body;
      }
      this.children = [];
      // Supporto parsing minimo per `<i data-lucide="..."></i>` anche annidato
      for (const m of this._innerHTML.matchAll(/<i\b[^>]*data-lucide="([^"]+)"[^>]*>/g)) {
        const icon = new MiniElement('i');
        icon.setAttribute('data-lucide', m[1]);
        this.appendChild(icon);
      }
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === 'id') this.id = val;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = val;
      }
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(node, ref) {
      if (node.parentNode) {
        // Come nel browser: spostare un nodo che contiene activeElement fa perdere il focus.
        if (doc.activeElement && node.contains(doc.activeElement)) {
          doc.activeElement = doc.body;
        }
        node.parentNode.removeChild(node);
      }
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        if (doc.activeElement && child.contains(doc.activeElement)) {
          doc.activeElement = doc.body;
        }
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    }
    focus() { doc.activeElement = this; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      for (const fn of this.listeners.get(ev.type) || []) fn(ev);
    }
    click() { this.dispatchEvent({ type: 'click', target: this }); }
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).some((part) => {
        if (part.startsWith('#')) return this.id === part.slice(1);
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        const tagAttr = part.match(/^([a-z0-9]+)?\[([^\]=]+)(?:="([^"]*)")?\]$/i);
        if (tagAttr) {
          const [, tag, attr, val] = tagAttr;
          if (tag && this.tagName !== tag.toUpperCase()) return false;
          const actual = attr.startsWith('data-')
            ? this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] ?? this.getAttribute(attr)
            : this.getAttribute(attr);
          return val !== undefined ? actual === val : actual != null;
        }
        return this.tagName === part.toUpperCase();
      });
    }
    querySelector(sel) {
      for (const c of this.children) {
        if (c.matches(sel)) return c;
        const nested = c.querySelector(sel);
        if (nested) return nested;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      for (const c of this.children) {
        if (c.matches(sel)) out.push(c);
        out.push(...c.querySelectorAll(sel));
      }
      return out;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
  }

  const body = new MiniElement('body');
  const head = new MiniElement('head');
  const documentElement = new MiniElement('html');
  documentElement.appendChild(head);
  documentElement.appendChild(body);
  const doc = {
    readyState: 'loading',
    body,
    head,
    documentElement,
    activeElement: body,
    createElement: (tag) => new MiniElement(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? '') }),
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => {
      if (sel.startsWith('#') && !/[ .\[\]>:]/.test(sel.slice(1))) return byId.get(sel.slice(1)) || null;
      return body.querySelector(sel);
    },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    contains: (target) => documentElement.contains(target),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  return { doc, MiniElement };
}

async function main() {
  console.log('--- Test Unitari Audit Design, Temi, WCAG e Accessibilità ---');
  const tokensCss = read('public/css/tokens.css');
  const baseCss = read('public/css/base.css');
  const styleCss = read('public/css/style.css');
  const workbenchCss = read('public/css/workbench.css');
  const arcThemeCss = read('public/css/arc-theme.css');
  const transfersCss = read('public/css/transfers.css');
  const indexHtml = read('public/index.html');
  const appSettingsJs = read('public/js/app-settings-panel.js');

  const palettes = parsePaletteFromTokens(tokensCss);
  const arcVars = extractCssVars(stripCssComments(arcThemeCss));
  const fullPalettes = {
    dark: { ...palettes.dark, ...arcVars },
    light: { ...palettes.light, ...arcVars },
  };

  /* -------------------- #9 & #24: Token CSS & Contrasti -------------------- */

  const allDefinedVars = new Set([
    ...Object.keys(extractCssVars(stripCssComments(tokensCss))),
    ...Object.keys(extractCssVars(stripCssComments(arcThemeCss))),
    ...Object.keys(extractCssVars(stripCssComments(read('public/arc/ui.css')))),
    ...Object.keys(extractCssVars(stripCssComments(styleCss))),
    ...Object.keys(extractCssVars(stripCssComments(workbenchCss))),
    // Variabili dinamiche impostate dal runtime JS (viewport / feedback)
    '--altezza-notifiche', '--area-bottom', '--area-larghezza', '--area-altezza',
    '--nav-mobile', '--pagina-altezza', '--vista-top', '--vista-bottom',
    '--panel-motion-width', '--connections-height', '--step', '--geo-color',
  ]);

  const forbiddenUndefined = [
    '--status-success', '--status-error', '--status-warning',
    '--text-primary', '--border-default', '--muted-foreground',
  ];
  for (const [name, css] of [['transfers.css', transfersCss], ['workbench.css', workbenchCss]]) {
    const clean = stripCssComments(css);
    for (const bad of forbiddenUndefined) {
      assert.ok(!clean.includes(bad), `${name} non deve usare il token inesistente ${bad}`);
    }
    for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      assert.ok(allDefinedVars.has(m[1]), `${name} usa una variabile CSS indefinita: ${m[1]}`);
    }
  }

  // Nessun colore hardcodato (hex o rgb/rgba) in transfers.css
  const cleanTransfers = stripCssComments(transfersCss);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(cleanTransfers), 'transfers.css non deve contenere colori hex cablati');
  assert.ok(!/rgba?\(/.test(cleanTransfers), 'transfers.css non deve contenere colori rgb/rgba cablati');

  // Verifica matematica WCAG AA (>= 4.5:1) di tutte le coppie in transfers.css su entrambi i temi
  const extractRule = (css, selector) => {
    const escSel = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(`${escSel}\\s*\\{([^}]+)\\}`));
    assert.ok(m, `Selettore "${selector}" presente in transfers.css`);
    const props = {};
    for (const d of m[1].matchAll(/([a-z-]+)\s*:\s*([^;]+);/g)) props[d[1]] = d[2].trim();
    return props;
  };

  const trIcon = extractRule(cleanTransfers, '.transfer-icon');
  const trBadge = extractRule(cleanTransfers, '.transfer-badge');
  const trInCorso = extractRule(cleanTransfers, '.transfer-badge.status-in_corso');
  const trOk = extractRule(cleanTransfers, '.transfer-badge.status-completato');
  const trErr = extractRule(cleanTransfers, '.transfer-badge.status-fallito');
  const trWarn = extractRule(cleanTransfers, '.transfer-badge.status-in_pausa');
  const trMeta = extractRule(cleanTransfers, '.transfer-meta');
  const trWarnText = extractRule(cleanTransfers, '.transfer-warning');
  const trErrText = extractRule(cleanTransfers, '.transfer-error');

  for (const [themeName, pal] of Object.entries(fullPalettes)) {
    const surface = parseColor('var(--bg-surface)', pal);
    const checkPair = (desc, fgExpr, bgExpr) => {
      const fg = parseColor(fgExpr, pal);
      const rawBg = parseColor(bgExpr, pal);
      const bg = rawBg.a < 1 ? compositeOver(rawBg, surface) : rawBg;
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `[${themeName}] ${desc}: contrasto ${ratio.toFixed(2)}:1 < 4.5:1`);
    };
    checkPair('.transfer-icon', trIcon.color, trIcon.background);
    checkPair('.transfer-badge default', trBadge.color, trBadge.background);
    checkPair('.transfer-badge.status-in_corso', trInCorso.color, trInCorso.background || trBadge.background);
    checkPair('.transfer-badge.status-completato', trOk.color, trOk.background || trBadge.background);
    checkPair('.transfer-badge.status-fallito', trErr.color, trErr.background || trBadge.background);
    checkPair('.transfer-badge.status-in_pausa', trWarn.color, trWarn.background || trBadge.background);
    checkPair('.transfer-meta', trMeta.color, 'var(--bg-surface)');
    checkPair('.transfer-warning', trWarnText.color, 'var(--bg-surface)');
    checkPair('.transfer-error', trErrText.color, 'var(--bg-surface)');
  }
  console.log('  OK   #9 & #24: token definiti e contrasti WCAG AA (>= 4.5:1) verificati in transfers.css e workbench.css');

  /* ---------------- #10: Nessun testo attivo con --fg-muted ---------------- */

  const cleanStyle = stripCssComments(styleCss);
  assert.ok(!/color\s*:\s*var\(--fg-muted\b/.test(cleanStyle),
    'style.css non deve applicare --fg-muted a testi attivi o controlli interattivi');
  for (const [themeName, pal] of Object.entries(fullPalettes)) {
    const dim = parseColor('var(--fg-dim)', pal);
    const bgSurf = parseColor('var(--bg-surface)', pal);
    const ratio = contrastRatio(dim, bgSurf);
    assert.ok(ratio >= 4.5, `[${themeName}] --fg-dim su --bg-surface = ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
  console.log('  OK   #10: eliminato --fg-muted dai testi attivi in style.css (--fg-dim >= 4.5:1)');

  /* ---------- #11: transfers.js in-place, focus, Lucide toggle, CSS -------- */

  // Verifica responsive/touch in transfers.css
  assert.match(cleanTransfers, /--nav-mobile/, 'transfers.css rispetta --nav-mobile');
  assert.match(cleanTransfers, /--area-bottom/, 'transfers.css rispetta --area-bottom');
  assert.match(cleanTransfers, /@media\s*\(min-width:\s*901px\)/, 'shift desktop solo sopra 900px');
  assert.match(cleanTransfers, /@media\s*\(max-width:\s*900px\),\s*\(pointer:\s*coarse\)[\s\S]*--touch-target-min/,
    'target touch >= --touch-target-min su mobile/coarse');

  // Test comportamentale reale su public/js/transfers.js con mini-DOM e Lucide simulato
  const { doc, MiniElement } = createMiniDom();
  let lucideRuns = 0;
  const mockWindow = {
    document: doc,
    lucide: {
      createIcons({ root } = {}) {
        lucideRuns += 1;
        const scope = root || doc.body;
        for (const iconEl of scope.querySelectorAll('i')) {
          const name = iconEl.getAttribute('data-lucide');
          if (!name) continue;
          const svg = doc.createElement('svg');
          svg.setAttribute('data-lucide', name);
          svg.setAttribute('aria-hidden', 'true');
          const parent = iconEl.parentNode;
          if (parent) {
            parent.insertBefore(svg, iconEl);
            parent.removeChild(iconEl);
          }
        }
      },
    },
    io: () => ({ connected: false, on: () => {}, off: () => {}, emit: () => {}, timeout: () => ({ emit: () => {} }) }),
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: (cb) => cb(0),
    cancelAnimationFrame: () => {},
    location: { origin: 'http://localhost:3030', href: 'http://localhost:3030/', search: '', pathname: '/' },
  };
  const globalKeys = [
    'window', 'self', 'io', 'document', 'HTMLElement', 'Element', 'Node',
    'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement',
    'HTMLButtonElement', 'HTMLFormElement', 'SVGElement', 'DocumentFragment',
    'MutationObserver', 'ResizeObserver', 'localStorage', 'sessionStorage',
    'requestAnimationFrame', 'cancelAnimationFrame',
  ];
  const prevGlobals = new Map(globalKeys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  let hooksHandle = null;
  let hooksActive = true;
  let resetSocket = null;
  try {
  globalThis.window = mockWindow;
  globalThis.self = mockWindow;
  globalThis.io = mockWindow.io;
  globalThis.document = doc;
  globalThis.HTMLElement = MiniElement;
  globalThis.Element = MiniElement;
  globalThis.Node = MiniElement;
  globalThis.HTMLInputElement = class extends MiniElement {};
  globalThis.HTMLSelectElement = class extends MiniElement {};
  globalThis.HTMLTextAreaElement = class extends MiniElement {};
  globalThis.HTMLButtonElement = class extends MiniElement {};
  globalThis.HTMLFormElement = class extends MiniElement {};
  globalThis.SVGElement = class extends MiniElement {};
  globalThis.DocumentFragment = class extends MiniElement {};
  globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.requestAnimationFrame = mockWindow.requestAnimationFrame;
  globalThis.cancelAnimationFrame = mockWindow.cancelAnimationFrame;

  // Costruisce il markup di #transfers-tray
  const tray = doc.createElement('aside');
  tray.id = 'transfers-tray';
  tray.className = 'transfers-tray hidden';
  const titleEl = doc.createElement('span'); titleEl.id = 'transfers-tray-title';
  const pauseAll = doc.createElement('button'); pauseAll.id = 'transfers-pause-all'; pauseAll.className = 'hidden';
  const resumeAll = doc.createElement('button'); resumeAll.id = 'transfers-resume-all'; resumeAll.className = 'hidden';
  const clearBtn = doc.createElement('button'); clearBtn.id = 'transfers-clear-completed'; clearBtn.className = 'hidden';
  const toggleBtn = doc.createElement('button'); toggleBtn.id = 'transfers-toggle-collapse';
  toggleBtn.innerHTML = '<i data-lucide="chevron-down"></i>';
  const closeBtn = doc.createElement('button'); closeBtn.id = 'transfers-close-tray';
  const globalProg = doc.createElement('div'); globalProg.id = 'transfers-global-progress'; globalProg.className = 'hidden';
  const globalFill = doc.createElement('div'); globalFill.className = 'transfers-global-fill';
  globalProg.appendChild(globalFill);
  const listEl = doc.createElement('div'); listEl.id = 'transfers-tray-list';
  for (const n of [titleEl, pauseAll, resumeAll, clearBtn, toggleBtn, closeBtn, globalProg, listEl]) tray.appendChild(n);
  // Stub del solo bundle browser `public/arc/ui.js` (che monta React sul DOM intero
  // all'import) così `public/js/transfers.js` reale viene eseguito senza modifiche.
  if (typeof mod.registerHooks === 'function') {
    const arcBundle = read('public/arc/ui.js');
    const expMatch = arcBundle.match(/export\{([^}]+)\};/);
    const expNames = expMatch
      ? expMatch[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean)
      : [];
    const arcStubSource = `${expNames.map((n) => `export const ${n} = () => {};`).join('\n')}\nexport default {};`;
    hooksHandle = mod.registerHooks({
      load(url, context, nextLoad) {
        if (hooksActive && url.endsWith('/public/arc/ui.js')) {
          return { format: 'module', shortCircuit: true, source: arcStubSource };
        }
        if (hooksActive && url.endsWith('/public/js/dbtree.js')) {
          return { format: 'module', shortCircuit: true, source: 'export const refreshDbTree = () => {}; export const collWord = () => "tabella"; export const dbWord = () => "database";' };
        }
        if (hooksActive && url.endsWith('/public/js/colltabs.js')) {
          return { format: 'module', shortCircuit: true, source: 'export const openCollTab = () => {};' };
        }
        return nextLoad(url, context);
      },
    });
  }

  const socketMod = await import('../public/js/socket.js');
  socketMod.impostaSocket(mockWindow.io());
  resetSocket = () => socketMod.impostaSocket(null);

  const TR = await import('../public/js/transfers.js');
  doc.body.appendChild(tray);

  // Simula la prima esecuzione di Lucide all'avvio pagina: `<i>` diventa `<svg>`!
  mockWindow.lucide.createIcons({ root: tray });
  assert.strictEqual(toggleBtn.querySelector('i'), null, 'precondizione: Lucide ha sostituito <i> con <svg>');
  assert.strictEqual(toggleBtn.querySelector('svg')?.getAttribute('data-lucide'), 'chevron-down');

  TR.initTransfers();

  TR.upsertTransfer({
    id: 'tr-1',
    kind: 'export-collection',
    label: 'Export ordini (CSV)',
    connection: 'Prod',
    db: 'negozio',
    coll: 'ordini',
    status: 'in_corso',
    pausable: true,
    rows: 100,
    totalRows: 1000,
    bytes: 4096,
    createdAt: '2026-12-09T10:00:00Z',
  }, { showTray: true });

  const row1 = listEl.querySelector('article');
  assert.ok(row1, 'riga trasferimento creata');
  const pauseBtn1 = row1.querySelector('button[data-action="pause"]');
  assert.ok(pauseBtn1, 'pulsante Pausa creato');
  const progressBar1 = row1.querySelector('[role="progressbar"]');
  assert.ok(progressBar1, 'progressbar presente');
  assert.match(progressBar1.getAttribute('aria-label') || '', /Avanzamento Export ordini/,
    'progressbar deve avere aria-label in italiano');
  assert.strictEqual(progressBar1.getAttribute('aria-valuenow'), '10');

  // Metti il focus tastiera sul pulsante Pausa e simula 3 tick di progresso
  pauseBtn1.focus();
  assert.strictEqual(doc.activeElement, pauseBtn1);
  const lucideBeforeTicks = lucideRuns;

  for (const [rows, expectedPct] of [[300, '30'], [600, '60'], [900, '90']]) {
    TR.upsertTransfer({
      id: 'tr-1',
      kind: 'export-collection',
      label: 'Export ordini (CSV)',
      connection: 'Prod',
      db: 'negozio',
      coll: 'ordini',
      status: 'in_corso',
      pausable: true,
      rows,
      totalRows: 1000,
      bytes: rows * 40,
      createdAt: '2026-12-09T10:00:00Z',
    });
    assert.strictEqual(listEl.querySelector('article'), row1, 'la riga deve essere aggiornata in-place');
    assert.strictEqual(row1.querySelector('button[data-action="pause"]'), pauseBtn1, 'il pulsante Pausa non deve essere ricreato');
    assert.strictEqual(doc.activeElement, pauseBtn1, 'il focus tastiera sul pulsante Pausa deve restare intatto');
    assert.strictEqual(progressBar1.getAttribute('aria-valuenow'), expectedPct);
  }
  assert.strictEqual(lucideRuns, lucideBeforeTicks, 'nessun re-render Lucide inutile durante i tick di progresso');

  // Toggle collassa / espandi dopo la conversione Lucide <i> -> <svg>
  toggleBtn.click();
  assert.strictEqual(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(toggleBtn.querySelector('svg')?.getAttribute('data-lucide'), 'chevron-up',
    'collassando, l\'icona Lucide deve diventare chevron-up anche dopo <i> -> <svg>');
  toggleBtn.click();
  assert.strictEqual(toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(toggleBtn.querySelector('svg')?.getAttribute('data-lucide'), 'chevron-down',
    'riespandendo, l\'icona Lucide deve tornare chevron-down');

  // Dettagli con snapshotSpezzato: usa icona Lucide alert-triangle (zero emoji) e chiama refreshLucideIcons
  TR.upsertTransfer({
    id: 'tr-1',
    kind: 'export-collection',
    label: 'Export ordini (CSV)',
    connection: 'Prod',
    db: 'negozio',
    coll: 'ordini',
    status: 'completato',
    snapshotSpezzato: true,
    rows: 1000,
    totalRows: 1000,
    bytes: 40000,
    createdAt: '2026-12-09T10:00:00Z',
  });
  const detailsBtn = row1.querySelector('button[data-action="details"]');
  assert.ok(detailsBtn, 'pulsante Dettagli presente');
  listEl.dispatchEvent({ type: 'click', target: detailsBtn });
  const detailsBox = row1.querySelector('.transfer-details');
  assert.ok(detailsBox && !detailsBox.classList.contains('hidden'), 'dettagli espansi');
  assert.ok(!/⚠/.test(detailsBox.innerHTML), 'nessun pittogramma ⚠ nei dettagli trasferimento');
  assert.strictEqual(detailsBox.querySelector('i'), null, 'nessun <i data-lucide> non reso nei dettagli');
  assert.strictEqual(detailsBox.querySelector('svg')?.getAttribute('data-lucide'), 'alert-triangle',
    'avviso snapshot spezzato deve usare icona Lucide alert-triangle');

  // Verifica comportamentale di fk-vista.js: chiusura immediata (0ms) con
  // prefers-reduced-motion: reduce, data-motion="reduced" e transition-duration: 0s.
  const fkPanel = doc.createElement('aside');
  fkPanel.id = 'fk-pannello';
  fkPanel.className = 'hidden';
  const fkTitle = doc.createElement('span'); fkTitle.id = 'fk-title';
  const fkOrigine = doc.createElement('span'); fkOrigine.id = 'fk-origine';
  const fkCerca = doc.createElement('input'); fkCerca.id = 'fk-cerca';
  const fkUsa = doc.createElement('button'); fkUsa.id = 'fk-usa';
  const fkNota = doc.createElement('div'); fkNota.id = 'fk-elenco-nota';
  const fkRiga = doc.createElement('div'); fkRiga.id = 'fk-riga';
  const fkElenco = doc.createElement('div'); fkElenco.id = 'fk-elenco';
  for (const n of [fkTitle, fkOrigine, fkCerca, fkUsa, fkNota, fkRiga, fkElenco]) fkPanel.appendChild(n);
  doc.body.appendChild(fkPanel);

  let fkReducedMedia = false;
  let fkTransitionDuration = '0.2s';
  mockWindow.matchMedia = (q) => ({
    matches: q.includes('prefers-reduced-motion') ? fkReducedMedia : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  mockWindow.getComputedStyle = () => ({
    transitionDuration: fkTransitionDuration,
    getPropertyValue: () => '',
  });
  mockWindow.innerWidth = 1280;
  mockWindow.innerHeight = 800;

  const FK = await import('../public/js/fk-vista.js');
  const apriEChiudiFk = () => {
    FK.apriPannelloFk({
      relazione: { campo: 'cliente_id', tabella: 'clienti', colonna: 'id', origine: 'vincolo' },
      valore: null,
      dbCorrente: 'negozio',
      tabId: 't1',
      onScegli: () => {},
      sorgente: 'test',
    });
    assert.strictEqual(fkPanel.classList.contains('hidden'), false, 'FK aperto prima della chiusura');
    FK.chiudiPannelloFk();
  };

  // 1) prefers-reduced-motion: reduce -> chiude subito senza attendere transitionend o 400ms
  fkReducedMedia = true; fkTransitionDuration = '0.2s'; doc.documentElement.dataset.motion = '';
  apriEChiudiFk();
  assert.strictEqual(fkPanel.classList.contains('hidden'), true,
    'fk-vista.js deve aggiungere .hidden subito con prefers-reduced-motion: reduce');

  // 2) data-motion="reduced" -> chiude subito
  fkReducedMedia = false; fkTransitionDuration = '0.2s'; doc.documentElement.dataset.motion = 'reduced';
  apriEChiudiFk();
  assert.strictEqual(fkPanel.classList.contains('hidden'), true,
    'fk-vista.js deve aggiungere .hidden subito con data-motion="reduced"');

  // 3) transition-duration: 0s -> chiude subito
  fkReducedMedia = false; fkTransitionDuration = '0s'; delete doc.documentElement.dataset.motion;
  apriEChiudiFk();
  assert.strictEqual(fkPanel.classList.contains('hidden'), true,
    'fk-vista.js deve aggiungere .hidden subito quando transitionDuration è 0s');

  // 4) Animazione attiva (0.2s) -> attende transitionend e nasconde all'evento
  fkReducedMedia = false; fkTransitionDuration = '0.2s';
  apriEChiudiFk();
  assert.strictEqual(fkPanel.classList.contains('hidden'), false,
    'con transizione attiva fk-vista.js attende la dissolvenza prima di nascondere');
  fkPanel.dispatchEvent({ type: 'transitionend', target: fkPanel });
  assert.strictEqual(fkPanel.classList.contains('hidden'), true,
    'al transitionend fk-vista.js nasconde il pannello');
  } finally {
    hooksActive = false;
    hooksHandle?.deregister?.();
    resetSocket?.();
    for (const [k, desc] of prevGlobals) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }
  console.log('  OK   #11: transfers.js aggiorna in-place preservando il focus, toggle Lucide funzionante, aria-label e touch target');

  /* ------------------ #23: Derivazione temi personalizzati ----------------- */

  const T = await import('../public/js/theme-colori.js');
  const darkDef = T.derivaTokens(T.scelteIniziali('dark'), 'dark');
  assert.notStrictEqual(darkDef['--accent-fg'], darkDef['--accent'],
    'tema scuro predefinito: --accent-fg deve distinguersi da --accent (#585aee)');
  for (const bgTok of ['--bg', '--bg-surface', '--bg-elevated']) {
    const r = T.contrasto(T.leggiHex(darkDef['--accent-fg']), T.leggiHex(darkDef[bgTok]));
    assert.ok(r >= T.SOGLIA_TESTO, `tema custom scuro: --accent-fg su ${bgTok} = ${r.toFixed(2)}:1 < 4.5:1`);
  }

  // Accento scuro su base scura -> schiarito fino a >= 4.5:1
  const darkBlue = T.derivaTokens({ ...T.scelteIniziali('dark'), accent: '#1e3a8a' }, 'dark');
  assert.ok(T.contrasto(T.leggiHex(darkBlue['--accent-fg']), T.leggiHex(darkBlue['--bg-elevated'])) >= T.SOGLIA_TESTO,
    'accento molto scuro su tema scuro deve produrre --accent-fg >= 4.5:1');

  // Accento chiaro su base chiara -> scurito fino a >= 4.5:1
  const lightBlue = T.derivaTokens({ ...T.scelteIniziali('light'), accent: '#93c5fd' }, 'light');
  assert.ok(T.contrasto(T.leggiHex(lightBlue['--accent-fg']), T.leggiHex(lightBlue['--bg'])) >= T.SOGLIA_TESTO,
    'accento chiaro su tema chiaro deve produrre --accent-fg >= 4.5:1');

  // Tema chiaro: --bg-2 e --bg-1 devono scurirsi rispetto a --bg (non restare #ffffff)
  const lightDef = T.derivaTokens(T.scelteIniziali('light'), 'light');
  assert.ok(T.luminanza(T.leggiHex(lightDef['--bg-2'])) < T.luminanza(T.leggiHex(lightDef['--bg'])),
    'tema custom chiaro: --bg-2 deve scurirsi rispetto a --bg');
  assert.ok(T.luminanza(T.leggiHex(lightDef['--bg-1'])) < T.luminanza(T.leggiHex(lightDef['--bg'])),
    'tema custom chiaro: --bg-1 deve scurirsi rispetto a --bg');

  // Derivazione --input-bg, --btn-bg, --chart-text
  const crema = T.derivaTokens({ ...T.scelteIniziali('light'), bg: '#f5efe6' }, 'light');
  assert.strictEqual(crema['--input-bg'], crema['--bg-surface']);
  assert.strictEqual(crema['--btn-bg'], crema['--bg-surface']);
  assert.strictEqual(crema['--chart-text'], crema['--fg-dim']);
  assert.strictEqual(palettes.light['--input-bg'], 'var(--bg-surface)', 'tokens.css light --input-bg usa var(--bg-surface)');
  assert.strictEqual(palettes.light['--btn-bg'], 'var(--bg-surface)', 'tokens.css light --btn-bg usa var(--bg-surface)');
  console.log('  OK   #23: derivaTokens calcola --accent-fg >= 4.5:1, scurisce --bg-2 su light e deriva --input-bg/--btn-bg/--chart-text');

  /* ------------------ #25: Live region sui contenitori errore -------------- */

  const cleanHtml = stripHtmlComments(indexHtml);
  const errDivs = [...cleanHtml.matchAll(/<div\b[^>]*class="[^"]*\berror\b[^"]*"[^>]*>/g)];
  assert.ok(errDivs.length >= 17, `trovati ${errDivs.length} contenitori .error in index.html`);
  for (const m of errDivs) {
    assert.ok(/role="alert"|aria-live=/.test(m[0]), `Contenitore errore senza live region: ${m[0]}`);
  }
  console.log(`  OK   #25: tutti i ${errDivs.length} contenitori .error in index.html espongono role="alert"`);

  /* --------- #26: Dialoghi non nidificati, arc-dialog-shell, aria-label ---- */

  const staticDialogOverlays = [...cleanHtml.matchAll(/<div\b[^>]*class="[^"]*\boverlay\b[^"]*"[^>]*role="dialog"[^>]*>/g)];
  assert.strictEqual(staticDialogOverlays.length, 0,
    `Nessun .overlay gestito da Radix deve duplicare role="dialog": trovati ${staticDialogOverlays.length}`);
  assert.ok(!/overlay\.setAttribute\(\s*['"]role['"],\s*['"]dialog['"]\s*\)/.test(appSettingsJs),
    'app-settings-panel.js non deve duplicare role="dialog" sugli overlay gestiti da Radix');

  const cleanArc = stripCssComments(arcThemeCss);
  assert.ok(!/\.arc-dialog-shell[^{]*\{[^}]*display\s*:\s*contents/.test(cleanArc),
    '.arc-dialog-shell non deve usare display: contents');
  assert.match(cleanArc, /\.arc-dialog-shell\s*\{[^}]*display\s*:\s*flex/,
    '.arc-dialog-shell deve usare un box flex reale');

  // Controlli form visibili senza etichetta né aria-label in index.html
  for (const m of cleanHtml.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
    const [, tag, attrs] = m;
    if (/type="hidden"|aria-hidden="true"|class="[^"]*\bhidden\b|display:\s*none/.test(attrs)) continue;
    const hasAria = /\baria-label(ledby)?=/.test(attrs);
    const idM = attrs.match(/\bid="([^"]+)"/);
    const id = idM ? idM[1] : null;
    const before = cleanHtml.slice(Math.max(0, m.index - 400), m.index);
    const insideLabel = before.lastIndexOf('<label') > before.lastIndexOf('</label>');
    const hasFor = id && new RegExp(`\\bfor="${id}"`).test(cleanHtml);
    assert.ok(hasAria || insideLabel || hasFor, `Controllo <${tag}> privo di etichetta/aria-label: ${attrs}`);
  }
  // Pulsanti solo-icona senza aria-label in index.html
  for (const m of cleanHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const [, attrs, inner] = m;
    const text = inner.replace(/<[^>]+>/g, '').trim();
    if (!text) {
      assert.ok(/\baria-label(ledby)?=/.test(attrs), `Pulsante senza testo né aria-label: ${m[0].slice(0, 100)}`);
    }
  }
  assert.match(appSettingsJs, /id="app-settings-search"[^>]*aria-label="/,
    '#app-settings-search deve avere aria-label');
  assert.match(appSettingsJs, /id="appset-env-preview"[^>]*aria-label="/,
    '#appset-env-preview deve avere aria-label');
  console.log('  OK   #26: zero dialoghi nidificati, .arc-dialog-shell flex box, tutti i controlli hanno nome accessibile');

  /* --------- #32: reduced-motion 0s + fk-vista immediato, WCAG, colori ---- */

  const cleanBase = stripCssComments(baseCss);
  const reducedBlock = cleanBase.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/);
  assert.ok(reducedBlock, 'blocco prefers-reduced-motion presente in base.css');
  assert.match(reducedBlock[0], /transition-duration:\s*0s\s*!important/,
    'base.css deve usare transition-duration: 0s !important così getComputedStyle restituisce 0s');
  assert.ok(!/transition-duration:\s*0\.001ms\b/.test(reducedBlock[0]),
    'base.css non deve usare transition-duration: 0.001ms (produce 1e-06s)');

  // Contrasti sintassi corretti >= 4.5:1
  assert.ok(contrastRatio(parseColor('var(--json-null)', fullPalettes.dark), parseColor('var(--bg)', fullPalettes.dark)) >= 4.5,
    'dark --json-null su --bg >= 4.5:1');
  assert.ok(contrastRatio(parseColor('var(--json-null)', fullPalettes.dark), parseColor('var(--bg-elevated)', fullPalettes.dark)) >= 4.5,
    'dark --json-null su --bg-elevated >= 4.5:1');
  assert.ok(contrastRatio(parseColor('var(--hl-comment)', fullPalettes.light), parseColor('var(--bg-1)', fullPalettes.light)) >= 4.5,
    'light --hl-comment su --bg-1 >= 4.5:1');
  assert.ok(contrastRatio(parseColor('var(--hl-function)', fullPalettes.light), parseColor('var(--bg-1)', fullPalettes.light)) >= 4.5,
    'light --hl-function su --bg-1 >= 4.5:1');
  assert.ok(!/(^|[^-])color\s*:\s*var\(--accent-hover\b/.test(cleanStyle),
    'style.css non deve usare --accent-hover come colore di testo (usa --accent-fg)');

  // Nessun colore cablato residuo in .palette-overlay, .palette, .geomap-mirino, #insert-overlay .tab.active
  assert.ok(!/\.palette-overlay\s*\{[^}]*rgba\(/.test(cleanStyle), '.palette-overlay usa var(--scrim)');
  assert.ok(!/\.palette\s*\{[^}]*rgba\(/.test(cleanStyle), '.palette usa var(--shadow-lg)');
  const cleanWb = stripCssComments(workbenchCss);
  assert.ok(!/\.geomap-mirino[^}]*#[0-9a-fA-F]{3,6}/.test(cleanWb), '.geomap-mirino usa token CSS');
  assert.ok(!/#insert-overlay \.insert-modebar \.tab\.active[^}]*rgb/.test(cleanWb),
    '#insert-overlay .insert-modebar .tab.active usa var(--sh-250)');
  console.log('  OK   #32: base.css transition-duration 0s, chiusura immediata fk-vista, contrasti sintassi >= 4.5:1 e colori cablati rimossi');

  console.log('--- Test Audit Design superati ---');
}

module.exports = main();
if (require.main === module) {
  module.exports.catch((err) => {
    console.error('FALLITO:', err && err.message);
    console.error(err);
    process.exitCode = 1;
  });
}
