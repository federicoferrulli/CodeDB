// Come le tab, la selezione si muove senza ricostruire o rallentare il contenuto.
const alberi = new WeakMap();
const sezioni = new WeakMap();
const rami = new WeakMap();
const ridotto = window.matchMedia('(prefers-reduced-motion: reduce)');
const easing = 'cubic-bezier(0.16, 1, 0.3, 1)';
const DURATA_APERTURA = 260;
const DURATA_CHIUSURA = 200;

export function preparaTransizioneAlbero(tree, contesto = '', { selettore = '.node-label.selected', durata = 260 } = {}) {
  let stato = alberi.get(tree);
  if (!stato) {
    const indicatore = document.createElement('li');
    indicatore.className = 'navigator-selection';
    indicatore.setAttribute('aria-hidden', 'true');
    stato = { indicatore, contesto, aggiorna: null };
    stato.observer = new ResizeObserver(() => stato.aggiorna?.());
    alberi.set(tree, stato);
  }
  const origine = stato.indicatore.isConnected ? stato.indicatore.getBoundingClientRect() : null;
  const stessoContesto = stato.contesto === contesto;
  const scroll = tree.scrollTop;
  stato.observer.disconnect();
  stato.indicatore.getAnimations().forEach(a => a.cancel());
  tree.getAnimations().forEach(a => a.cancel());
  stato.contesto = contesto;

  return () => {
    tree.scrollTop = stessoContesto ? scroll : 0;
    const attiva = tree.querySelector(selettore);
    const indicatore = stato.indicatore;
    const posiziona = () => {
      if (!attiva?.isConnected || !attiva.getClientRects().length || !tree.clientHeight || attiva.closest('.branch-closing, .section-collapsed')) {
        indicatore.remove(); return null;
      }
      const r = attiva.getBoundingClientRect(), b = tree.getBoundingClientRect();
      const sx = b.width / tree.offsetWidth || 1, sy = b.height / tree.offsetHeight || 1;
      const x = (r.left - b.left) / sx + tree.scrollLeft, y = (r.top - b.top) / sy + tree.scrollTop;
      const geometria = `${x}:${y}:${attiva.offsetWidth}:${attiva.offsetHeight}`;
      if (indicatore.dataset.geometria !== geometria || !indicatore.isConnected) {
        indicatore.getAnimations().forEach(a => a.cancel());
        Object.assign(indicatore.style, { left: `${x}px`, top: `${y}px`, width: `${attiva.offsetWidth}px`, height: `${attiva.offsetHeight}px` });
        indicatore.dataset.geometria = geometria;
        tree.append(indicatore);
      }
      return r;
    };
    tree.classList.add('navigator-motion-ready');
    const destinazione = posiziona();
    const anima = (el, frames, duration) => {
      const a = el.animate(frames, { duration, easing });
      a.finished.then(() => a.cancel(), () => {});
    };
    if (!ridotto.matches) {
      if (destinazione && origine?.height && stessoContesto) {
        const dx = origine.left - destinazione.left, dy = origine.top - destinazione.top;
        if (Math.abs(dx) > .5 || Math.abs(dy) > .5) anima(indicatore, [
          { transform: `translate(${dx}px, ${dy}px) scale(${origine.width / destinazione.width}, ${origine.height / destinazione.height})` },
          { transform: 'none' },
        ], durata);
      }
      if (!stessoContesto && tree.clientHeight) anima(tree, [
        { opacity: .65, transform: 'translateX(6px)' }, { opacity: 1, transform: 'none' },
      ], 180);
    }
    stato.aggiorna = posiziona;
    stato.observer.observe(tree);
    if (attiva) stato.observer.observe(attiva);
  };
}

ridotto.addEventListener('change', () => {
  for (const tree of document.querySelectorAll('#conn-tree, #db-tree, #palette-lista')) {
    if (ridotto.matches) tree.getAnimations({ subtree: true }).forEach(a => a.cancel());
    alberi.get(tree)?.aggiorna?.();
  }
});

export function fermaTransizioniAlbero(tree) {
  alberi.get(tree)?.observer.disconnect();
  tree.getAnimations({ subtree: true }).forEach(a => a.cancel());
  alberi.delete(tree);
}

// Anima chiusura/apertura della sezione del navigatore (es. "Database") in modo
// coordinato con la sezione "Connessioni" sovrastante: mentre #sidebar cambia
// altezza, #conn-sidebar (flex: 1 durante la transizione) si adatta al pixel.
export function animaSezioneNavigatore(sidebar, body, collapse, { anima = true } = {}) {
  const navigator = sidebar?.closest('#navigator');
  const precedente = sezioni.get(sidebar);

  if (!anima || ridotto.matches || !sidebar?.animate || !navigator || !sidebar.offsetHeight) {
    if (precedente) {
      precedente.animazioni.forEach(a => a.cancel());
      sezioni.delete(sidebar);
    }
    navigator?.classList.remove('section-animating');
    sidebar?.classList.toggle('section-collapsed', collapse);
    body?.classList.toggle('hidden', collapse);
    return;
  }

  const altezzaIniziale = sidebar.getBoundingClientRect().height;
  const opacitaIniziale = body.classList.contains('hidden')
    ? 0
    : (parseFloat(getComputedStyle(body).opacity) || 1);

  if (precedente) {
    precedente.animazioni.forEach(a => a.cancel());
    sezioni.delete(sidebar);
  }
  navigator.classList.remove('section-animating');

  // Misura l'altezza reale nello stato finale (rispetta --connections-height e max-content).
  sidebar.classList.toggle('section-collapsed', collapse);
  body.classList.toggle('hidden', collapse);
  const altezzaFinale = sidebar.getBoundingClientRect().height;

  if (Math.abs(altezzaIniziale - altezzaFinale) < 1) return;

  // Mantiene il corpo visibile durante l'animazione così dissolve mentre si richiude.
  body.classList.remove('hidden');
  navigator.classList.add('section-animating');

  const duration = collapse ? DURATA_CHIUSURA : DURATA_APERTURA;
  const timing = { duration, easing };
  const animazioni = [
    sidebar.animate([{ height: `${altezzaIniziale}px` }, { height: `${altezzaFinale}px` }], timing),
    body.animate([{ opacity: opacitaIniziale }, { opacity: collapse ? 0 : 1 }], timing),
  ];
  const stato = { animazioni };
  sezioni.set(sidebar, stato);

  Promise.all(animazioni.map(a => a.finished)).then(() => {
    if (sezioni.get(sidebar) !== stato) return;
    sezioni.delete(sidebar);
    navigator.classList.remove('section-animating');
    body.classList.toggle('hidden', collapse);
    animazioni.forEach(a => a.cancel());
  }, () => {});
}

// Anima l'espansione/chiusura della lista collezioni sotto un nodo database.
// `daAltezza` serve quando la lista passa dal placeholder "caricamento…" ai nodi reali.
export function animaRamoAlbero(sub, apri, { daAltezza = null } = {}) {
  if (!sub) return;
  const precedente = rami.get(sub);

  if (ridotto.matches || !sub.animate) {
    if (precedente) {
      precedente.cancel();
      rami.delete(sub);
    }
    sub.classList.remove('branch-animating', 'branch-closing');
    sub.classList.toggle('hidden', !apri);
    return;
  }

  let altezzaIniziale;
  let opacitaIniziale;
  if (precedente) {
    altezzaIniziale = sub.getBoundingClientRect().height;
    opacitaIniziale = parseFloat(getComputedStyle(sub).opacity) || 0;
    precedente.cancel();
    rami.delete(sub);
  } else if (daAltezza !== null) {
    altezzaIniziale = daAltezza;
    opacitaIniziale = 1;
  } else if (apri) {
    altezzaIniziale = sub.classList.contains('hidden') ? 0 : sub.getBoundingClientRect().height;
    opacitaIniziale = sub.classList.contains('hidden') ? 0 : 1;
  } else {
    altezzaIniziale = sub.getBoundingClientRect().height;
    opacitaIniziale = 1;
  }

  if (apri) {
    sub.classList.remove('hidden', 'branch-closing');
  }
  const altezzaFinale = apri ? sub.scrollHeight : 0;

  if (Math.abs(altezzaIniziale - altezzaFinale) < 1) {
    sub.classList.remove('branch-animating', 'branch-closing');
    sub.classList.toggle('hidden', !apri);
    return;
  }

  sub.classList.add('branch-animating');
  sub.classList.toggle('branch-closing', !apri);
  const duration = apri ? DURATA_APERTURA : DURATA_CHIUSURA;
  const animazione = sub.animate(
    [
      { height: `${altezzaIniziale}px`, opacity: opacitaIniziale },
      { height: `${altezzaFinale}px`, opacity: apri ? 1 : 0 },
    ],
    { duration, easing },
  );
  rami.set(sub, animazione);

  animazione.finished.then(() => {
    if (rami.get(sub) !== animazione) return;
    rami.delete(sub);
    sub.classList.remove('branch-animating', 'branch-closing');
    if (!apri) sub.classList.add('hidden');
    animazione.cancel();
    const tree = sub.closest('#db-tree, #conn-tree');
    if (tree) alberi.get(tree)?.aggiorna?.();
  }, () => {});
}
