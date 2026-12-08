import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { ReactNode } from 'react';
import { Download, Ellipsis, Plus, Settings, Upload } from 'lucide-react';
import { DropdownMenu, type DropdownItem } from './components/arc/dropdown-menu/dropdown-menu';

function mountCommandMenu(options: {
  triggerId: string;
  commandsId: string;
  hostClass: string;
  label: string;
  icon: ReactNode;
  iconOnly?: boolean;
  itemIcons?: Record<string, ReactNode>;
}) {
  const original = document.getElementById(options.triggerId);
  const commands = document.getElementById(options.commandsId);
  if (!original || !commands) return;
  const host = document.createElement('div');
  host.className = options.hostClass;
  original.replaceWith(host);
  // Gli ID dei comandi restano disponibili a RBAC, aggiornamenti e scorciatoie.
  // Il menu React legge da questa unica sorgente e invoca gli stessi listener.
  const root = createRoot(host);
  function render() {
    const items: DropdownItem[] = [];
    let separatorBefore = false;
    for (const node of commands!.children) {
      if (node.classList.contains('menu-divider')) { separatorBefore = true; continue; }
      if (!(node instanceof HTMLButtonElement) || node.classList.contains('hidden')) continue;
      items.push({ label: node.textContent!.trim(), disabled: node.disabled, separatorBefore, icon: options.itemIcons?.[node.id],
        // La finestra ricorda il pulsante stabile, non la voce che Radix sta smontando.
        onSelect: () => requestAnimationFrame(() => { document.getElementById(options.triggerId)?.focus({ preventScroll: true }); node.click(); }) });
      separatorBefore = false;
    }
    flushSync(() => root.render(
      <DropdownMenu triggerId={options.triggerId} label={options.label} icon={options.icon} iconOnly={options.iconOnly} items={items} />
    ));
  }
  new MutationObserver(render).observe(commands, { attributes: true, attributeFilter: ['class', 'disabled'], subtree: true, childList: true, characterData: true });
  render();
}

export function initSettings() {
  mountCommandMenu({
    triggerId: 'conn-settings-btn',
    commandsId: 'settings-menu',
    hostClass: 'arc-settings',
    label: 'Strumenti',
    icon: <Settings size={16} />,
  });
  mountCommandMenu({
    triggerId: 'conn-menu-btn',
    commandsId: 'conn-actions-menu',
    hostClass: 'arc-conn-menu',
    label: 'Azioni connessioni',
    icon: <Ellipsis size={16} />,
    iconOnly: true,
    itemIcons: {
      'conn-add-btn': <Plus size={16} />,
      'conn-export-btn': <Download size={16} />,
      'conn-import-btn': <Upload size={16} />,
    },
  });
}
