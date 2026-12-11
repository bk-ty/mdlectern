import { useState } from 'react';
import { Trash2, X } from 'lucide-react';
import { setDefaultMarkdownApp } from './api';
import { DEFAULT_SETTINGS, type AppSettings, type FontFamily } from './settings';
import type { Backlink, BrokenLink, MarkdownFile, NamedWorkspace } from './types';

export const DEFAULT_IGNORED_DIRS = [
  'node_modules',
  '.git',
  'target',
  'dist',
  'build',
  '.next',
  'vendor',
  '.venv',
  '__pycache__',
];

export function SettingsDialog({
  settings,
  dirs,
  onClose,
  onSave,
}: {
  settings: AppSettings;
  dirs: string[];
  onClose: () => void;
  onSave: (settings: AppSettings, dirs: string[]) => void;
}) {
  const [draft, setDraft] = useState(settings);
  const [text, setText] = useState(dirs.join('\n'));
  const [defaultAppMessage, setDefaultAppMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const set = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const parse = () =>
    text
      .split(/[\n,]/)
      .map((part) => part.trim())
      .filter(Boolean);

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <form
        className="pdf-export-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          onSave(draft, parse());
        }}
      >
        <div className="pdf-dialog-header">
          <div className="pdf-dialog-title-block">
            <h2 id="settings-title">Settings</h2>
          </div>
          <button className="dialog-icon-button" type="button" onClick={onClose} aria-label="Close" title="Close">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="pdf-dialog-grid">
          <div className="settings-section">Reading</div>
          <label className="pdf-field">
            <span>Font</span>
            <select value={draft.fontFamily} onChange={(event) => set('fontFamily', event.currentTarget.value as FontFamily)}>
              <option value="sans">Sans-serif</option>
              <option value="serif">Serif</option>
              <option value="mono">Monospace</option>
            </select>
          </label>
          <label className="pdf-field">
            <span>Font size (px)</span>
            <input
              type="number"
              min={12}
              max={24}
              value={draft.fontSize}
              onChange={(event) => set('fontSize', Number(event.currentTarget.value) || DEFAULT_SETTINGS.fontSize)}
            />
          </label>
          <label className="pdf-field">
            <span>Line height</span>
            <input
              type="number"
              min={1.2}
              max={2.2}
              step={0.05}
              value={draft.lineHeight}
              onChange={(event) => set('lineHeight', Number(event.currentTarget.value) || DEFAULT_SETTINGS.lineHeight)}
            />
          </label>
          <label className="pdf-field">
            <span>Content width</span>
            <select
              value={draft.contentWidth}
              onChange={(event) => set('contentWidth', Number(event.currentTarget.value))}
            >
              <option value={680}>Narrow (680 px)</option>
              <option value={860}>Default (860 px)</option>
              <option value={1100}>Wide (1100 px)</option>
              <option value={0}>Full width</option>
            </select>
          </label>

          <div className="settings-section">When opening a file</div>
          <label className="pdf-toggle">
            <input type="checkbox" checked={draft.showToc} onChange={(event) => set('showToc', event.currentTarget.checked)} />
            <span>Show table of contents</span>
          </label>
          <label className="pdf-toggle">
            <input
              type="checkbox"
              checked={draft.showFrontmatter}
              onChange={(event) => set('showFrontmatter', event.currentTarget.checked)}
            />
            <span>Show front matter</span>
          </label>
          <label className="pdf-toggle">
            <input type="checkbox" checked={draft.startRaw} onChange={(event) => set('startRaw', event.currentTarget.checked)} />
            <span>Start in raw Markdown view</span>
          </label>

          <div className="settings-section">System</div>
          <div className="settings-wide">
            <button
              className="button"
              type="button"
              onClick={() =>
                setDefaultMarkdownApp()
                  .then((message) => setDefaultAppMessage({ ok: true, text: message }))
                  .catch((err: unknown) => setDefaultAppMessage({ ok: false, text: String(err) }))
              }
            >
              Make mdlectern the default Markdown app
            </button>
            {defaultAppMessage ? (
              <div className={`settings-note${defaultAppMessage.ok ? '' : ' error'}`} role="status">
                {defaultAppMessage.text}
              </div>
            ) : null}
          </div>

          <div className="settings-section">Ignored folders</div>
          <div className="settings-wide">
            <div className="settings-note">Folder names skipped when scanning (comma or one per line)</div>
            <textarea
              className="settings-textarea"
              value={text}
              onChange={(event) => setText(event.currentTarget.value)}
              rows={6}
              spellCheck={false}
            />
          </div>
        </div>
        <div className="pdf-dialog-footer">
          <button
            className="button quiet"
            type="button"
            onClick={() => {
              setDraft(DEFAULT_SETTINGS);
              setText(DEFAULT_IGNORED_DIRS.join('\n'));
            }}
          >
            Reset to defaults
          </button>
          <div className="pdf-dialog-actions">
            <button className="button" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="button primary" type="submit">
              Save
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

export function WorkspacesPopover({
  workspaces,
  canSave,
  onSave,
  onOpen,
  onDelete,
}: {
  workspaces: NamedWorkspace[];
  canSave: boolean;
  onSave: (name: string) => void;
  onOpen: (name: string) => void;
  onDelete: (name: string) => void;
}) {
  const [name, setName] = useState('');
  return (
    <div className="popover-panel" aria-label="Saved workspaces">
      <form
        className="popover-row"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) {
            onSave(name.trim());
            setName('');
          }
        }}
      >
        <input
          className="popover-input"
          value={name}
          placeholder="Save current as…"
          aria-label="Workspace name"
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <button className="button primary" type="submit" disabled={!canSave || !name.trim()}>
          Save
        </button>
      </form>
      {workspaces.length === 0 ? <div className="muted-list-row">No saved workspaces</div> : null}
      {workspaces.map((workspace) => (
        <div className="popover-row" key={workspace.name}>
          <button
            className="popover-item"
            type="button"
            onClick={() => onOpen(workspace.name)}
            title={workspace.roots.join('\n')}
          >
            {workspace.name} ({workspace.roots.length})
          </button>
          <button
            className="root-action visible"
            type="button"
            onClick={() => onDelete(workspace.name)}
            aria-label={`Delete ${workspace.name}`}
            title="Delete"
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}

export function TabStrip({
  tabs,
  files,
  activePath,
  onSelect,
  onClose,
}: {
  tabs: string[];
  files: MarkdownFile[];
  activePath: string | null;
  onSelect: (path: string) => void;
  onClose: (path: string) => void;
}) {
  if (tabs.length < 2) {
    return null;
  }
  const byPath = new Map(files.map((file) => [file.path, file]));
  return (
    <div className="tab-strip" role="tablist">
      {tabs.map((path) => {
        const file = byPath.get(path);
        if (!file) {
          return null;
        }
        return (
          <div
            key={path}
            className={`tab${path === activePath ? ' active' : ''}`}
            onAuxClick={(event) => {
              if (event.button === 1) {
                onClose(path);
              }
            }}
          >
            <button
              className="tab-main"
              type="button"
              role="tab"
              aria-selected={path === activePath}
              title={file.relativePath}
              onClick={() => onSelect(path)}
            >
              {file.name}
            </button>
            <button className="tab-close" type="button" onClick={() => onClose(path)} aria-label={`Close ${file.name}`}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function LinkHealthPanel({ links }: { links: BrokenLink[] }) {
  return (
    <div className="info-panel" aria-label="Link health">
      <div className="info-panel-title">Broken links ({links.length})</div>
      {links.length === 0 ? <div className="info-panel-row muted">No broken links</div> : null}
      {links.map((link, index) => (
        <div className="info-panel-row" key={`${link.line}:${index}`}>
          <span className={`search-kind ${link.kind}`}>{link.kind}</span>
          <span>line {link.line}</span>
          <code>{link.href}</code>
        </div>
      ))}
    </div>
  );
}

export function BacklinksPanel({
  backlinks,
  onSelect,
}: {
  backlinks: Backlink[];
  onSelect: (path: string) => void;
}) {
  return (
    <div className="info-panel" aria-label="Backlinks">
      <div className="info-panel-title">Backlinks ({backlinks.length})</div>
      {backlinks.length === 0 ? <div className="info-panel-row muted">No backlinks</div> : null}
      {backlinks.map((link, index) => (
        <button
          className="info-panel-row clickable"
          type="button"
          key={`${link.path}:${link.line}:${index}`}
          onClick={() => onSelect(link.path)}
        >
          <span>{link.relativePath}</span>
          <span>line {link.line}</span>
          <code>{link.text}</code>
        </button>
      ))}
    </div>
  );
}
