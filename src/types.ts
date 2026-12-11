export type RootKind = 'directory' | 'file';

export interface WorkspaceRoot {
  path: string;
  name: string;
  kind: RootKind;
}

export interface RecentWorkspace {
  path: string;
  name: string;
  kind: RootKind;
}

export interface MarkdownFile {
  id: string;
  path: string;
  rootPath: string;
  name: string;
  relativePath: string;
  size: number;
  modified?: number | null;
}

export interface WorkspaceStats {
  rootCount: number;
  fileCount: number;
  totalBytes: number;
}

export interface WorkspaceSnapshot {
  roots: WorkspaceRoot[];
  files: MarkdownFile[];
  stats: WorkspaceStats;
  version: number;
  warnings?: string[];
}

export interface NamedWorkspace {
  name: string;
  roots: string[];
}

export interface BrokenLink {
  line: number;
  href: string;
  kind: 'file' | 'image' | 'anchor';
}

export interface Backlink {
  path: string;
  relativePath: string;
  line: number;
  text: string;
}

export interface RelativeMarkdownOpen {
  path: string;
  anchor?: string | null;
  snapshot: WorkspaceSnapshot;
}

export interface RelativeAsset {
  path: string;
  mimeType: string;
  dataUrl: string;
}

export type PdfTheme = 'default' | 'github' | 'academic' | 'minimal' | 'compact' | 'modern';
export type PdfPageSize = 'letter' | 'a4' | 'legal' | 'a3' | 'a5';
export type PdfOrientation = 'portrait' | 'landscape';
export type PdfMarginPreset = 'narrow' | 'normal' | 'wide' | 'custom';

export interface PdfExportSettings {
  theme: PdfTheme;
  pageSize: PdfPageSize;
  orientation: PdfOrientation;
  marginPreset: PdfMarginPreset;
  marginMm: number;
  fontSizePt: number;
  tocEnabled: boolean;
}

export interface PdfExportOptions {
  theme: PdfTheme;
  pageSize: PdfPageSize;
  orientation: PdfOrientation;
  marginMm: number;
  fontSizePt: number;
  tocEnabled: boolean;
}

export type SearchMatchKind = 'path' | 'heading' | 'content';

export interface SearchResult {
  path: string;
  relativePath: string;
  lineNumber: number;
  line: string;
  kind: SearchMatchKind;
  score: number;
}

export interface TreeNode {
  id: string;
  name: string;
  path?: string;
  file?: MarkdownFile;
  children: TreeNode[];
}
