import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  Cpu,
  DatabaseBackup,
  Download,
  DownloadCloud,
  Ellipsis,
  History,
  Info,
  KeyRound,
  Keyboard,
  LogOut,
  Palette,
  Plus,
  Settings,
  ShieldCheck,
  Terminal,
  Upload,
  Vibrate,
  Wrench,
} from 'lucide-react';
import { DropdownMenu, type DropdownItem } from './components/arc/dropdown-menu/dropdown-menu';
import menuStyles from './components/arc/dropdown-menu/dropdown-menu.module.css';

function trailingOf(node: HTMLButtonElement): ReactNode {
  const badgeText = node.dataset.badgeText;
  if (badgeText) {
    return (
      <span className={menuStyles.statusPill} data-part="pill" data-tone={node.dataset.badgeTone || 'muted'}>
        <span className={menuStyles.statusPillDot} />
        {badgeText}
      </span>
    );
  }
  const dotTone = node.dataset.dotTone;
  if (dotTone) {
    return <span className={menuStyles.statusDot} data-part="dot" data-tone={dotTone} />;
  }
  const kbd = node.dataset.kbd;
  if (kbd) {
    return <kbd className={menuStyles.kbdBadge} data-part="kbd">{kbd}</kbd>;
  }
  const meta = node.dataset.meta;
  if (meta) {
    return <span className={menuStyles.metaText} data-part="meta">{meta}</span>;
  }
  return undefined;
}

function mountCommandMenu(options: {
  triggerId: string;
  commandsId: string;
  hostClass: string;
  label: string;
  icon: ReactNode;
  iconOnly?: boolean;
  structured?: boolean;
  accentTriggerIcon?: boolean;
  align?: 'start' | 'center' | 'end';
  openEvent?: string;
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
    let pendingSection: string | undefined;
    for (const node of commands!.children) {
      if (node.classList.contains('menu-divider')) {
        if (items.length > 0) separatorBefore = true;
        continue;
      }
      if (node.classList.contains('menu-section-label')) {
        pendingSection = node.textContent?.trim() || undefined;
        continue;
      }
      if (!(node instanceof HTMLButtonElement) || node.classList.contains('hidden')) continue;
      items.push({
        id: node.id || undefined,
        label: node.textContent!.trim(),
        disabled: node.disabled,
        destructive: node.dataset.destructive === 'true',
        separatorBefore,
        sectionLabel: pendingSection,
        icon: options.itemIcons?.[node.id],
        trailing: trailingOf(node),
        shortcut: node.dataset.kbd || undefined,
        title: node.title || undefined,
        // La finestra ricorda il pulsante stabile, non la voce che Radix sta smontando.
        onSelect: () => requestAnimationFrame(() => { document.getElementById(options.triggerId)?.focus({ preventScroll: true }); node.click(); }),
      });
      separatorBefore = false;
      pendingSection = undefined;
    }
    flushSync(() => root.render(
      <DropdownMenu
        triggerId={options.triggerId}
        label={options.label}
        icon={options.icon}
        iconOnly={options.iconOnly}
        structured={options.structured}
        accentTriggerIcon={options.accentTriggerIcon}
        align={options.align}
        onOpenChange={open => { if (open && options.openEvent) document.dispatchEvent(new CustomEvent(options.openEvent)); }}
        items={items}
      />
    ));
  }
  new MutationObserver(render).observe(commands, {
    attributes: true,
    attributeFilter: ['class', 'disabled', 'title', 'data-badge-text', 'data-badge-tone', 'data-dot-tone', 'data-kbd', 'data-meta', 'data-destructive'],
    subtree: true,
    childList: true,
    characterData: true,
  });
  render();
}

export function initSettings() {
  mountCommandMenu({
    triggerId: 'conn-settings-btn',
    commandsId: 'settings-menu',
    hostClass: 'arc-settings',
    label: 'Strumenti',
    icon: <Wrench size={16} />,
    structured: true,
    accentTriggerIcon: true,
    align: 'start',
    openEvent: 'codedb:settings-menu-open',
    itemIcons: {
      'btn-mcp': <Cpu size={16} />,
      'btn-backup-manager': <DatabaseBackup size={16} />,
      'btn-health': <Activity size={16} />,
      'btn-sessions': <Terminal size={16} />,
      'btn-audit-log': <History size={16} />,
      'btn-admin-rbac': <ShieldCheck size={16} />,
      'btn-change-passphrase': <KeyRound size={16} />,
      'btn-app-settings': <Settings size={16} />,
      'btn-scorciatoie': <Keyboard size={16} />,
      'btn-theme': <Palette size={16} />,
      'btn-feedback-aptico': <Vibrate size={16} />,
      'btn-onboarding': <BookOpen size={16} />,
      'btn-updates': <DownloadCloud size={16} />,
      'btn-about': <Info size={16} />,
      'btn-logout': <LogOut size={16} />,
    },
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
