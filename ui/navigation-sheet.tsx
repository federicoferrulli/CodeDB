import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { cloneElement, useLayoutEffect, useRef, type ReactElement } from 'react';
import { BottomSheet, type BottomSheetProps } from './components/arc/bottom-sheet/bottom-sheet';

const SWITCH_FADE_MS = 120;
const SWITCH_FADE_EASE = 'cubic-bezier(0.2, 0, 0, 1)';

function fadeInElement(el: HTMLElement | null | undefined, animations: Animation[]) {
  if (!el || !el.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  animations.push(el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SWITCH_FADE_MS, easing: SWITCH_FADE_EASE }));
}

function BarraFissa() {
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const nav = document.getElementById('mobile-bottom-nav');
    if (!nav || !slot.current) return;
    const parent = nav.parentNode!;
    const next = nav.nextSibling;
    const ariaHidden = nav.getAttribute('aria-hidden');
    const dataAriaHidden = nav.getAttribute('data-aria-hidden');
    nav.removeAttribute('aria-hidden');
    nav.removeAttribute('data-aria-hidden');
    slot.current.append(nav);
    return () => {
      if (nav.parentNode === slot.current) {
        (parent.isConnected ? parent : document.body).insertBefore(nav, next?.parentNode === parent && parent.isConnected ? next : null);
      }
      if (ariaHidden !== null) nav.setAttribute('aria-hidden', ariaHidden);
      if (dataAriaHidden !== null) nav.setAttribute('data-aria-hidden', dataAriaHidden);
    };
  }, []);
  return <div ref={slot} className="arc-navigation-footer-slot" />;
}

function Navigatore({ panel, tools }: { panel: HTMLElement; tools: boolean }) {
  const slot = useRef<HTMLDivElement>(null);
  const mountedPanel = useRef<HTMLElement | null>(null);
  const switchAnimations = useRef<Animation[]>([]);

  // Strumenti e menu contestuale restano stabili durante lo switch fra tab.
  useLayoutEffect(() => {
    const nodes = [
      ...(tools ? [document.getElementById('navigator-tools')!] : []),
      document.getElementById('context-menu')!,
    ].map(node => ({ node, parent: node.parentNode!, next: node.nextSibling }));
    nodes.forEach(({ node }) => slot.current!.append(node));
    return () => {
      nodes.forEach(({ node, parent, next }) => {
        if (node.parentNode === slot.current) (parent.isConnected ? parent : document.body).insertBefore(node, next?.parentNode === parent && parent.isConnected ? next : null);
      });
    };
  }, [tools]);

  useLayoutEffect(() => {
    // Stessi nodi e controller: il passaggio mobile non ricrea alberi o controlli Arc.
    const parent = panel.parentNode!;
    const next = panel.nextSibling;
    const scroll = [...panel.querySelectorAll<HTMLElement>('*')].filter(node => node.scrollTop).map(node => [node, node.scrollTop] as const);
    const body = panel.querySelector<HTMLElement>('.navigator-section-body') || panel;
    const collapsed = body.classList.contains('hidden');
    const hidden = panel.classList.contains('hidden');
    const width = panel.style.width;
    const ariaHidden = panel.getAttribute('aria-hidden');
    const dataAriaHidden = panel.getAttribute('data-aria-hidden');
    const switched = mountedPanel.current !== null && mountedPanel.current !== panel;
    mountedPanel.current = panel;
    panel.style.removeProperty('width');
    panel.classList.remove('hidden');
    body.classList.remove('hidden');
    // Un pannello spostato in-place da document.body può ereditare aria-hidden messo da Radix Dialog.
    panel.removeAttribute('aria-hidden');
    panel.removeAttribute('data-aria-hidden');
    slot.current!.prepend(panel);
    scroll.forEach(([node, top]) => { node.scrollTop = top; });
    switchAnimations.current.forEach(animation => animation.cancel());
    switchAnimations.current = [];
    if (switched) {
      fadeInElement(panel, switchAnimations.current);
      fadeInElement(slot.current?.closest('.arc-navigation-sheet')?.querySelector<HTMLElement>('[data-sheet-head-text]'), switchAnimations.current);
    }
    return () => {
      switchAnimations.current.forEach(animation => animation.cancel());
      switchAnimations.current = [];
      const currentScroll = [...panel.querySelectorAll<HTMLElement>('*')].filter(node => node.scrollTop).map(node => [node, node.scrollTop] as const);
      if (panel.parentNode === slot.current) (parent.isConnected ? parent : document.body).insertBefore(panel, next?.parentNode === parent && parent.isConnected ? next : null);
      panel.style.width = width;
      body.classList.toggle('hidden', collapsed);
      panel.classList.toggle('hidden', hidden);
      if (ariaHidden !== null) panel.setAttribute('aria-hidden', ariaHidden);
      if (dataAriaHidden !== null) panel.setAttribute('data-aria-hidden', dataAriaHidden);
      currentScroll.forEach(([node, top]) => { node.scrollTop = top; });
    };
  }, [panel]);

  return <div ref={slot} className="arc-navigation-slot" />;
}

type SheetCloseHandler = (info?: { replaced?: boolean }) => void;

let root: ReturnType<typeof createRoot> | undefined;
let current: { element: ReactElement<BottomSheetProps>; notify: SheetCloseHandler; closing: boolean; fitContent: boolean; navigation: boolean } | undefined;
export function closeNavigationSheet(immediate = false) {
  const entry = current;
  if (!entry) return;
  const finish = () => {
    if (current !== entry) return;
    current = undefined;
    flushSync(() => root!.render(null));
    entry.notify({ replaced: false });
  };
  if (immediate) { finish(); return; }
  if (entry.closing) return;
  entry.closing = true;
  flushSync(() => root!.render(cloneElement(entry.element, { open: false, onExitComplete: () => queueMicrotask(finish) })));
}
export function openNavigationSheet(panel: HTMLElement, onClose: SheetCloseHandler, options: { title?: string; description?: string; tools?: boolean; navigation?: boolean; fitContent?: boolean } = {}) {
  const fitContent = Boolean(options.fitContent);
  const navigation = options.navigation !== false;
  const canSwapInPlace = Boolean(current && !current.closing && current.fitContent === fitContent && current.navigation === navigation);
  const previousNotify = canSwapInPlace ? current!.notify : undefined;
  if (!canSwapInPlace) closeNavigationSheet(true);
  if (!root) {
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  }
  const connections = panel.id === 'conn-sidebar';
  const element = <BottomSheet open title={options.title ?? (connections ? 'Connessioni' : document.getElementById('explorer-title')!.textContent!.trim())}
    description={options.description ?? (connections ? 'Scegli una connessione o aggiungine una nuova.' : document.getElementById('explorer-context')?.textContent?.trim())}
    fitContent={options.fitContent} detents={[.7, .94]} initialDetent={(window.visualViewport?.height ?? window.innerHeight) < 600 ? 1 : 0} className="arc-navigation-sheet"
    pinnedFooter={navigation ? <BarraFissa /> : undefined}
    onOpenChange={open => { if (!open) closeNavigationSheet(); }}
    onCloseAutoFocus={event => event.preventDefault()}
    onEscapeKeyDown={event => {
      // Escape chiude prima il menu e restituisce il fuoco al suo pulsante.
      if (document.querySelector('.toolbar-dropdown-menu:not(.hidden)')) {
        event.preventDefault();
        document.querySelectorAll<HTMLElement>('.toolbar-dropdown-menu:not(.hidden)').forEach(menu => {
          menu.classList.add('hidden');
          document.getElementById(menu.dataset.dropdownTrigger || '')?.focus({ preventScroll: true });
        });
        document.querySelectorAll('[aria-haspopup="true"][aria-expanded="true"]').forEach(button => button.setAttribute('aria-expanded', 'false'));
      }
      else if (document.querySelector('.overlay:not(.hidden), #context-menu:not(.hidden), [data-state="open"][role="menu"]')) event.preventDefault();
      else event.stopImmediatePropagation(); // Escape appartiene al drawer, non alla selezione sul canvas sottostante.
    }}>
    <Navigatore panel={panel} tools={options.tools !== false} />
  </BottomSheet>;
  current = { element, notify: onClose, closing: false, fitContent, navigation };
  flushSync(() => root!.render(element));
  previousNotify?.({ replaced: true });
}
