import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import type {
  Backlink,
  BrokenLink,
  NamedWorkspace,
  PdfExportOptions,
  RecentWorkspace,
  RelativeAsset,
  RelativeMarkdownOpen,
  SearchResult,
  WorkspaceSnapshot,
} from './types';

export function getIgnoredDirs() {
  return invoke<string[]>('get_ignored_dirs');
}

export function setIgnoredDirs(dirs: string[]) {
  return invoke<WorkspaceSnapshot>('set_ignored_dirs', { dirs });
}

export function listNamedWorkspaces() {
  return invoke<NamedWorkspace[]>('list_named_workspaces');
}

export function saveNamedWorkspace(name: string) {
  return invoke<NamedWorkspace[]>('save_named_workspace', { name });
}

export function openNamedWorkspace(name: string) {
  return invoke<WorkspaceSnapshot>('open_named_workspace', { name });
}

export function deleteNamedWorkspace(name: string) {
  return invoke<NamedWorkspace[]>('delete_named_workspace', { name });
}

export function getLinkReport(path: string) {
  return invoke<BrokenLink[]>('get_link_report', { path });
}

export function getBacklinks(path: string) {
  return invoke<Backlink[]>('get_backlinks', { path });
}

export function openInEditor(path: string) {
  return invoke<string>('open_in_editor', { path });
}

export function getSnapshot() {
  return invoke<WorkspaceSnapshot>('get_snapshot');
}

export function getStartupErrors() {
  return invoke<string[]>('get_startup_errors');
}

export function getRecentWorkspaces() {
  return invoke<RecentWorkspace[]>('get_recent_workspaces');
}

export function addPaths(paths: string[]) {
  return invoke<WorkspaceSnapshot>('add_paths', { paths });
}

export function openRecentWorkspace(path: string) {
  return invoke<WorkspaceSnapshot>('open_recent_workspace', { path });
}

export function openRelativeMarkdownLink(fromPath: string, href: string) {
  return invoke<RelativeMarkdownOpen>('open_relative_markdown_link', { fromPath, href });
}

export function openRelativeFile(fromPath: string, href: string) {
  return invoke<string>('open_relative_file', { fromPath, href });
}

export function readRelativeAsset(fromPath: string, href: string) {
  return invoke<RelativeAsset | null>('read_relative_asset', { fromPath, href });
}

export function removeRecentWorkspace(path: string) {
  return invoke<RecentWorkspace[]>('remove_recent_workspace', { path });
}

export function removeWorkspaceRoot(path: string) {
  return invoke<WorkspaceSnapshot>('remove_workspace_root', { path });
}

export function revealPath(path: string) {
  return invoke<string>('reveal_path', { path });
}

export function exportPdf(path: string, outputPath: string, options: PdfExportOptions) {
  return invoke<string>('export_pdf', { path, outputPath, options });
}

export function clearWorkspace() {
  return invoke<WorkspaceSnapshot>('clear_workspace');
}

export function readFile(path: string) {
  return invoke<string>('read_file', { path });
}

export function searchWorkspace(query: string) {
  return invoke<SearchResult[]>('search_workspace', { query });
}

export async function chooseFolder() {
  const selected = await open({
    directory: true,
    multiple: false,
    title: 'Open Markdown Folder',
  });
  return normalizeDialogPaths(selected);
}

export async function chooseFiles() {
  const selected = await open({
    directory: false,
    multiple: true,
    title: 'Open Markdown Files',
    filters: [
      {
        name: 'Markdown',
        extensions: ['md', 'mdx', 'markdown', 'mdown', 'mkd', 'mkdn'],
      },
    ],
  });
  return normalizeDialogPaths(selected);
}

export async function choosePdfOutput(defaultPath: string) {
  return save({
    defaultPath,
    filters: [
      {
        name: 'PDF',
        extensions: ['pdf'],
      },
    ],
    title: 'Export PDF',
  });
}

export function onWorkspaceUpdated(callback: (snapshot: WorkspaceSnapshot) => void) {
  return listen<WorkspaceSnapshot>('workspace-updated', (event) => callback(event.payload));
}

export function onOpenFile(callback: (path: string) => void) {
  return listen<string>('workspace-open-file', (event) => callback(event.payload));
}

export function onWorkspaceError(callback: (message: string) => void) {
  return listen<string>('workspace-error', (event) => callback(event.payload));
}

export function setDefaultMarkdownApp() {
  return invoke<string>('set_default_markdown_app');
}

function normalizeDialogPaths(selected: string | string[] | null) {
  if (!selected) {
    return [];
  }
  return Array.isArray(selected) ? selected : [selected];
}
