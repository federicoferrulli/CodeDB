'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// Stub DOM minimale per provare `public/js/ricerca-clear.js` senza browser.
class MiniClassList {
  constructor(initial = '') {
    this._set = new Set(initial.split(/\s+/).filter(Boolean));
  }
  add(...names) { names.forEach((n) => this._set.add(n)); }
  remove(...names) { names.forEach((n) => this._set.delete(n)); }
  toggle(name, force) {
    const on = force === undefined ? !this._set.has(name) : Boolean(force);
    if (on) this._set.add(name); else this._set.delete(name);
    return on;
  }
  contains(name) { return this._set.has(name); }
}

class MiniEvent {
  constructor(type, { bubbles = false, key = '' } = {}) {
    this.type = type;
    this.bubbles = bubbles;
    this.key = key;
    this.defaultPrevented = false;
    this.propagationStopped = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

class MiniEl {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.dataset = {};
    this.listeners = new Map();
    this._classList = new MiniClassList();
    this.value = '';
    this.disabled = false;
    this.readOnly = false;
    this.focused = false;
    this.innerHTML = '';
    this.title = '';
  }
  get className() { return [...this._classList._set].join(' '); }
  set className(v) { this._classList = new MiniClassList(String(v || '')); }
  get classList() { return this._classList; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) {
      this.children.splice(i, 1);
      child.parentNode = null;
    }
    return child;
  }
  insertBefore(newNode, refNode) {
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const i = this.children.indexOf(refNode);
    if (i < 0) return this.appendChild(newNode);
    newNode.parentNode = this;
    this.children.splice(i, 0, newNode);
    return newNode;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    let cur = this;
    while (cur) {
      ev.currentTarget = cur;
      const list = cur.listeners.get(ev.type) || [];
      for (const fn of list) fn(ev);
      if (!ev.bubbles || ev.propagationStopped) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
  focus() { this.focused = true; }
}

module.exports = (async () => {
  const prevDoc = global.document;
  const prevEvent = global.Event;
  global.document = { createElement: (tag) => new MiniEl(tag) };
  global.Event = MiniEvent;

  try {
    const modUrl = pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'ricerca-clear.js')).href;
    const { attaccaPuliziaRicerca, sincronizzaPuliziaRicerca, attaccaEscapePulizia } = await import(modUrl);

    // 1. Wrapping, visibilità iniziale, click su × e focus
    const modal = new MiniEl('div');
    const input = new MiniEl('input');
    modal.appendChild(input);

    let inputEvents = 0;
    input.addEventListener('input', () => { inputEvents++; });

    const rec = attaccaPuliziaRicerca(input, { label: 'Pulisci ricerca test' });
    assert.equal(input.parentNode.className, 'ricerca-clear-wrap', 'L’input deve essere avvolto in .ricerca-clear-wrap');
    assert.equal(rec.button.getAttribute('aria-label'), 'Pulisci ricerca test');
    assert.equal(rec.button.classList.contains('is-visible'), false, 'A campo vuoto il pulsante × deve restare nascosto');
    assert.equal(rec.button.getAttribute('aria-hidden'), 'true');
    assert.equal(rec.button.tabIndex, -1);

    // Digitazione: il pulsante diventa visibile
    input.value = 'orders';
    input.dispatchEvent(new MiniEvent('input', { bubbles: true }));
    assert.equal(rec.button.classList.contains('is-visible'), true, 'Con testo presente il pulsante × deve comparire');
    assert.equal(rec.button.getAttribute('aria-hidden'), 'false');
    assert.equal(rec.button.tabIndex, 0);

    // Click su ×: svuota, emette input, nasconde ×, mantiene il focus
    inputEvents = 0;
    input.focused = false;
    rec.button.dispatchEvent(new MiniEvent('click', { bubbles: true }));
    assert.equal(input.value, '', 'Il click su × deve svuotare il campo');
    assert.equal(inputEvents, 1, 'Senza onClear deve essere emesso un evento input');
    assert.equal(rec.button.classList.contains('is-visible'), false, 'Dopo la pulizia il pulsante × deve sparire');
    assert.equal(input.focused, true, 'Dopo il click su × il focus deve restare sull’input');

    // 2. Escape a due fasi: primo Esc pulisce e ferma propagazione, secondo Esc propaga alla modale
    let modalEscapes = 0;
    modal.addEventListener('keydown', (e) => { if (e.key === 'Escape') modalEscapes++; });

    input.value = 'users';
    sincronizzaPuliziaRicerca(input);
    assert.equal(rec.button.classList.contains('is-visible'), true, 'sincronizzaPuliziaRicerca deve mostrare × dopo modifica programmatica');

    const esc1 = new MiniEvent('keydown', { bubbles: true, key: 'Escape' });
    input.dispatchEvent(esc1);
    assert.equal(input.value, '', 'Il primo Escape deve svuotare il campo');
    assert.equal(esc1.propagationStopped, true, 'Il primo Escape deve fermare la propagazione');
    assert.equal(modalEscapes, 0, 'La modale non deve chiudersi al primo Escape quando il campo aveva testo');

    const esc2 = new MiniEvent('keydown', { bubbles: true, key: 'Escape' });
    input.dispatchEvent(esc2);
    assert.equal(esc2.propagationStopped, false, 'A campo vuoto Escape non deve essere bloccato');
    assert.equal(modalEscapes, 1, 'Il secondo Escape deve raggiungere la modale');

    // 3. onClear personalizzato (es. per campi con debounce), target animato e idempotenza
    let customClears = 0;
    let targetAnimations = 0;
    const targetList = new MiniEl('div');
    targetList.animate = () => { targetAnimations++; return { cancel() {}, finished: Promise.resolve() }; };
    targetList.getAnimations = () => [];
    const rec2 = attaccaPuliziaRicerca(input, { onClear: () => { customClears++; }, target: targetList });
    assert.equal(rec2, rec, 'Richiamare attaccaPuliziaRicerca sullo stesso input deve essere idempotente');
    assert.equal(input.parentNode.children.length, 2, 'Non devono essere creati pulsanti duplicati');

    input.value = 'fatture';
    sincronizzaPuliziaRicerca(input);
    inputEvents = 0;
    rec.button.dispatchEvent(new MiniEvent('click', { bubbles: true }));
    assert.equal(customClears, 1, 'onClear personalizzato deve essere invocato subito');
    assert.equal(inputEvents, 0, 'Con onClear personalizzato non serve emettere input di fallback');
    assert.equal(targetAnimations, 1, 'Alla pulizia il contenitore target deve animarsi in ingresso');

    // 4. attaccaEscapePulizia su input già dotato di clear proprio (es. #filter-input)
    const customInput = new MiniEl('input');
    modal.appendChild(customInput);
    let cleared = 0;
    attaccaEscapePulizia(customInput, () => { customInput.value = ''; cleared++; });
    customInput.value = 'abc';
    modalEscapes = 0;
    customInput.dispatchEvent(new MiniEvent('keydown', { bubbles: true, key: 'Escape' }));
    assert.equal(cleared, 1);
    assert.equal(customInput.value, '');
    assert.equal(modalEscapes, 0);

    // 5. Verifica cablaggio nei file del frontend
    const dbtreeSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'dbtree.js'), 'utf8');
    assert.match(dbtreeSrc, /if \(!query\) state\.databases = databases;/, 'renderDbTree non deve sovrascrivere state.databases coi risultati filtrati');
    assert.match(dbtreeSrc, /export function azzeraRicercaDb/, 'dbtree.js deve esportare azzeraRicercaDb');

    const workspaceSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'workspace.js'), 'utf8');
    assert.match(workspaceSrc, /if \(connessioneCambiata\)[\s\S]*?azzeraRicercaDb\(\)/, 'workspace.js deve azzerare #db-search al cambio connessione');

    const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
    assert.match(cssSrc, /::-webkit-search-cancel-button/, 'style.css deve nascondere la × nativa dei type="search"');
    assert.match(cssSrc, /\.ricerca-clear-btn/, 'style.css deve definire .ricerca-clear-btn');
    const clearBtnRule = cssSrc.match(/\.ricerca-clear-btn\s*\{[^}]*\}/);
    assert.ok(clearBtnRule && !/translateY\(-50%\)/.test(clearBtnRule[0]), '.ricerca-clear-btn non deve centrarsi con translateY(-50%): button:hover { transform: none } in arc-theme.css lo farebbe saltare');

    console.log('  OK   Pulizia uniforme ricerche e reset #db-search al cambio connessione');
  } finally {
    global.document = prevDoc;
    global.Event = prevEvent;
  }
})();
