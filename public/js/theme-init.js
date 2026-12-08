'use strict';

// Applicazione sincrona del tema e della preferenza animazioni PRIMA del primo
// paint (evita il lampo FOUC) in file esterno per consentire una CSP senza
// 'unsafe-inline' su script-src. Le chiavi coincidono con `theme.js` e `feedback.js`.
(function () {
  try {
    var scelto = localStorage.getItem('codedb:tema') || 'auto';
    var base;
    if (scelto === 'light' || scelto === 'dark') {
      base = scelto;
    } else if (scelto === 'auto') {
      base = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light' : 'dark';
    } else {
      var temi = JSON.parse(localStorage.getItem('codedb:temi') || '{}');
      base = temi[scelto] && temi[scelto].base === 'light' ? 'light' : 'dark';
    }
    document.documentElement.setAttribute('data-theme', base);
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }

  try {
    if (localStorage.getItem('codedb:animazioni') === 'off') {
      document.documentElement.setAttribute('data-motion', 'reduced');
    }
  } catch (e) { /* conserva comportamento di sistema */ }

  // Estende `prefers-reduced-motion: reduce` alla preferenza applicativa così
  // tutti i moduli JS (tema, tab, grafici, mappe, Arc) la rispettano in tempo reale.
  if (typeof window.matchMedia === 'function') {
    var origMatchMedia = window.matchMedia.bind(window);
    var motionProxies = [];
    var isAppReduced = function () {
      return document.documentElement.getAttribute('data-motion') === 'reduced';
    };

    window.matchMedia = function (query) {
      var mql = origMatchMedia(query);
      if (typeof query !== 'string' || !/\bprefers-reduced-motion\s*:\s*reduce\b/i.test(query)) {
        return mql;
      }
      var listeners = new Set();
      var lastMatches = Boolean(mql.matches || isAppReduced());
      var emitIfChanged = function () {
        var next = Boolean(mql.matches || isAppReduced());
        if (next === lastMatches) return;
        lastMatches = next;
        var ev = { matches: next, media: mql.media };
        listeners.forEach(function (fn) {
          try {
            if (typeof fn === 'function') fn.call(proxy, ev);
            else if (fn && typeof fn.handleEvent === 'function') fn.handleEvent(ev);
          } catch (e) { /* un listener difettoso non ferma gli altri */ }
        });
        if (typeof proxy.onchange === 'function') {
          try { proxy.onchange(ev); } catch (e) {}
        }
      };
      if (typeof mql.addEventListener === 'function') mql.addEventListener('change', emitIfChanged);
      else if (typeof mql.addListener === 'function') mql.addListener(emitIfChanged);

      var proxy = {
        get matches() { return Boolean(mql.matches || isAppReduced()); },
        get media() { return mql.media; },
        onchange: null,
        addEventListener: function (type, fn) { if (type === 'change' && fn) listeners.add(fn); },
        removeEventListener: function (type, fn) { if (type === 'change' && fn) listeners.delete(fn); },
        addListener: function (fn) { if (fn) listeners.add(fn); },
        removeListener: function (fn) { if (fn) listeners.delete(fn); },
        dispatchEvent: function (ev) { return mql.dispatchEvent(ev); },
      };
      motionProxies.push(emitIfChanged);
      return proxy;
    };

    window.__codedbNotificaMotion = function () {
      motionProxies.forEach(function (fn) { fn(); });
    };
  }
})();
