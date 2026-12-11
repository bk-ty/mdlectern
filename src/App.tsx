import { CSSProperties, ReactNode, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getCurrentWindow, type DragDropEvent } from '@tauri-apps/api/window';
import {
  ChevronsDownUp,
  ChevronsUpDown,
  Pin,
  PinOff,
  ArrowDownAZ,
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Braces,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  FileDown,
  FolderSearch,
  FolderOpen,
  Files,
  FolderTree,
  Info,
  Link,
  Link2,
  Layers,
  List,
  Ellipsis,
  ListTree,
  LoaderCircle,
  Search,
  Settings,
  SquarePen,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  addPaths,
  chooseFiles,
  chooseFolder,
  choosePdfOutput,
  clearWorkspace,
  deleteNamedWorkspace,
  exportPdf,
  getBacklinks,
  getIgnoredDirs,
  getLinkReport,
  getSnapshot,
  getStartupErrors,
  onOpenFile,
  listNamedWorkspaces,
  onWorkspaceError,
  onWorkspaceUpdated,
  openInEditor,
  openNamedWorkspace,
  openRelativeFile,
  openRelativeMarkdownLink,
  readFile,
  removeWorkspaceRoot,
  revealPath,
  saveNamedWorkspace,
  searchWorkspace,
  setIgnoredDirs,
} from './api';
import { groupByPath, nestGroups, pathGroupId, type NestedGroup, type PathGroup } from './grouping';
import { buildWorkspaceTree, filterSortTree, flattenFiles, VIEW_MODES, type SortMode, type ViewMode } from './tree';
import { useResizable } from './useResizable';
import { ErrorBoundary } from './ErrorBoundary';
import { QuickSwitcher } from './QuickSwitcher';
import { FONT_STACKS, loadSettings, saveSettings, type AppSettings } from './settings';
import {
  BacklinksPanel,
  DEFAULT_IGNORED_DIRS,
  LinkHealthPanel,
  SettingsDialog,
  TabStrip,
  WorkspacesPopover,
} from './Panels';
import { MarkdownRenderer, type TocHeading } from './MarkdownRenderer';
import type {
  Backlink,
  BrokenLink,
  MarkdownFile,
  NamedWorkspace,
  PdfExportOptions,
  PdfExportSettings,
  PdfMarginPreset,
  PdfOrientation,
  PdfPageSize,
  PdfTheme,
  SearchResult,
  TreeNode,
  WorkspaceSnapshot,
} from './types';

const PDF_EXPORT_SETTINGS_KEY = 'mo.pdfExportSettings.v1';

const PDF_THEME_OPTIONS: Array<{ value: PdfTheme; label: string }> = [
  { value: 'github', label: 'GitHub' },
  { value: 'default', label: 'Default' },
  { value: 'academic', label: 'Academic' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'compact', label: 'Compact' },
  { value: 'modern', label: 'Modern' },
];

const PDF_PAGE_SIZE_OPTIONS: Array<{ value: PdfPageSize; label: string }> = [
  { value: 'letter', label: 'Letter' },
  { value: 'a4', label: 'A4' },
  { value: 'legal', label: 'Legal' },
  { value: 'a3', label: 'A3' },
  { value: 'a5', label: 'A5' },
];

const PDF_MARGIN_PRESETS: Record<PdfMarginPreset, number> = {
  narrow: 12.7,
  normal: 25.4,
  wide: 38.1,
  custom: 25.4,
};

const DEFAULT_PDF_EXPORT_SETTINGS: PdfExportSettings = {
  theme: 'github',
  pageSize: 'letter',
  orientation: 'portrait',
  marginPreset: 'normal',
  marginMm: PDF_MARGIN_PRESETS.normal,
  fontSizePt: 10,
  tocEnabled: false,
};

const EMPTY_SNAPSHOT: WorkspaceSnapshot = {
  roots: [],
  files: [],
  stats: {
    rootCount: 0,
    fileCount: 0,
    totalBytes: 0,
  },
  version: 0,
};

const LARGE_FILE_BYTES = 2 * 1024 * 1024;
const SEEN_KEY = 'mo-seen-modified';
const SeenContext = createContext<Record<string, number>>({});

const PIN_KEY = 'mo-pins';
const SCROLL_KEY = 'mo-scroll-positions';
const PinContext = createContext<{ pins: Set<string>; toggle: (path: string) => void }>({
  pins: new Set(),
  toggle: () => undefined,
});

function loadPins(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PIN_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

// Per-file scroll offsets survive restarts; capped so the store cannot grow without bound.
function loadScroll(): Map<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SCROLL_KEY) ?? '{}');
    const entries = Object.entries((parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>);
    return new Map(entries.filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
  } catch {
    return new Map();
  }
}

let scrollTimer = 0;
function persistScroll(positions: Map<string, number>) {
  window.clearTimeout(scrollTimer);
  scrollTimer = window.setTimeout(() => {
    localStorage.setItem(SCROLL_KEY, JSON.stringify(Object.fromEntries([...positions].slice(-200))));
  }, 400);
}

function PinButton({ path, name }: { path: string; name: string }) {
  const { pins, toggle } = useContext(PinContext);
  const pinned = pins.has(path);
  return (
    <button
      className={`root-action${pinned ? ' pinned' : ''}`}
      type="button"
      aria-pressed={pinned}
      aria-label={`${pinned ? 'Unpin' : 'Pin'} ${name}`}
      title={pinned ? 'Unpin' : 'Pin to top'}
      onClick={(event) => {
        event.stopPropagation();
        toggle(path);
      }}
    >
      {pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
    </button>
  );
}

// Dot on a collapsed folder when any file inside changed since it was last viewed.
function FolderDot({ nodes, show }: { nodes: TreeNode[]; show: boolean }) {
  const seen = useContext(SeenContext);
  if (!show) {
    return null;
  }
  const unread = flattenFiles(nodes).some((node) => {
    const file = node.file;
    return Boolean(file?.modified && seen[file.path] !== undefined && file.modified > seen[file.path]);
  });
  return unread ? <span className="recent-dot" title="Contains files changed since you last viewed them" /> : null;
}

function PinnedPanel({
  files,
  activePath,
  onSelect,
}: {
  files: MarkdownFile[];
  activePath: string | null;
  onSelect: (path: string) => void;
}) {
  if (files.length === 0) {
    return null;
  }
  return (
    <section className="roots-section pinned-section" aria-label="Pinned files">
      <div className="section-label">
        <Pin size={13} aria-hidden="true" />
        <span>Pinned</span>
      </div>
      <nav className="tree-list" aria-label="Pinned files">
        {files.map((file) => (
          <div
            key={file.path}
            className={`tree-row file-row${file.path === activePath ? ' active' : ''}`}
            style={{ '--depth': 0 } as CSSProperties}
          >
            <button className="tree-row-main" type="button" onClick={() => onSelect(file.path)} title={file.path}>
              <span>{file.name}</span>
              <UnreadDot file={file} />
            </button>
            <span className="row-actions">
              <PinButton path={file.path} name={file.name} />
            </span>
          </div>
        ))}
      </nav>
    </section>
  );
}

function loadSeenModified(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function UnreadDot({ file }: { file?: MarkdownFile }) {
  const seen = useContext(SeenContext);
  if (!file?.modified || seen[file.path] === undefined || file.modified <= seen[file.path]) {
    return null;
  }
  return <span className="recent-dot" title="Changed since you last viewed it" />;
}

function loadExpandedIds() {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem('mo-expanded-ids') ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set<string>();
  }
}

type DropState = 'idle' | 'hover' | 'loading';

export default function App() {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot>(EMPTY_SNAPSHOT);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(loadExpandedIds);
  const [documentText, setDocumentText] = useState('');
  const [documentState, setDocumentState] = useState<'idle' | 'loading' | 'error'>('idle');
  // Path whose text is currently in documentText; lets a reload of the same file keep the page mounted.
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef(loadScroll());
  // True while a saved position is being re-applied; scroll events then come from layout, not the user.
  const restoringRef = useRef(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [rawView, setRawView] = useState(settings.startRaw);
  const [showFrontmatter, setShowFrontmatter] = useState(settings.showFrontmatter);
  const [showToc, setShowToc] = useState(settings.showToc);
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null);
  const [headings, setHeadings] = useState<TocHeading[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dropState, setDropState] = useState<DropState>('idle');
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [isPdfDialogOpen, setIsPdfDialogOpen] = useState(false);
  const [pdfSettings, setPdfSettings] = useState<PdfExportSettings>(loadPdfExportSettings);
  const [seenModified, setSeenModified] = useState<Record<string, number>>(loadSeenModified);
  const [pins, setPins] = useState<string[]>(loadPins);
  const [showSwitcher, setShowSwitcher] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showMore) {
      return;
    }
    const close = (event: MouseEvent) => {
      if (!moreRef.current?.contains(event.target as Node)) {
        setShowMore(false);
      }
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [showMore]);
  const [sortMode, setSortMode] = useState<SortMode>(() =>
    localStorage.getItem('mo-sort-mode') === 'modified' ? 'modified' : 'name',
  );
  const sidebarSize = useResizable('mo-sidebar-width', 320, 220, 640, 'left');
  const tocSize = useResizable('mo-toc-width-v2', 220, 180, 560, 'right');
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    const saved = localStorage.getItem('mo-view-mode');
    return VIEW_MODES.find((mode) => mode === saved) ?? 'grouped';
  });
  const [filterText, setFilterText] = useState('');
  const [tabs, setTabs] = useState<string[]>([]);
  const [nav, setNav] = useState<{ stack: string[]; index: number }>({ stack: [], index: -1 });
  const [readError, setReadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [ignoredDirs, setIgnoredDirsState] = useState<string[]>(DEFAULT_IGNORED_DIRS);
  const [showSettings, setShowSettings] = useState(false);
  const [workspaces, setWorkspaces] = useState<NamedWorkspace[]>([]);
  const [showWorkspaces, setShowWorkspaces] = useState(false);
  const [dismissedWarnings, setDismissedWarnings] = useState('');
  const [links, setLinks] = useState<BrokenLink[]>([]);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [showLinks, setShowLinks] = useState(false);
  const [showBacklinks, setShowBacklinks] = useState(false);

  const tree = useMemo(
    () => buildWorkspaceTree(snapshot.roots, snapshot.files),
    [snapshot.files, snapshot.roots],
  );
  const visibleTree = useMemo(() => filterSortTree(tree, filterText, sortMode), [tree, filterText, sortMode]);
  // While filtering, expand everything so matches are visible.
  const treeExpanded = useMemo(() => {
    if (!filterText.trim()) {
      return expandedIds;
    }
    const all = new Set(expandedIds);
    const collect = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        all.add(node.id);
        collect(node.children);
      }
    };
    collect(visibleTree);
    for (const node of visibleTree) {
      all.add(pathGroupId(node.id));
    }
    return all;
  }, [expandedIds, filterText, visibleTree]);
  const activeFile = useMemo(
    () => snapshot.files.find((file) => file.path === activePath) ?? null,
    [activePath, snapshot.files],
  );
  const isDeleted = Boolean(activePath && !activeFile);
  const togglePin = useCallback((path: string) => {
    setPins((current) => (current.includes(path) ? current.filter((p) => p !== path) : [...current, path]));
  }, []);
  const pinCtx = useMemo(() => ({ pins: new Set(pins), toggle: togglePin }), [pins, togglePin]);
  const pinnedFiles = useMemo(
    () => pins.flatMap((path) => snapshot.files.filter((file) => file.path === path)),
    [pins, snapshot.files],
  );
  useEffect(() => {
    localStorage.setItem(PIN_KEY, JSON.stringify(pins));
  }, [pins]);
  const isLarge = (activeFile?.size ?? 0) > LARGE_FILE_BYTES;
  const warnings = snapshot.warnings ?? [];

  const applySnapshot = useCallback((nextSnapshot: WorkspaceSnapshot) => {
    setSnapshot(nextSnapshot);
    setError(null);
  }, []);

  const pushNav = useCallback((path: string) => {
    setNav((current) =>
      current.stack[current.index] === path
        ? current
        : { stack: [...current.stack.slice(0, current.index + 1), path], index: current.index + 1 },
    );
  }, []);

  const selectFile = useCallback(
    (path: string) => {
      setPendingAnchor(null);
      setActivePath(path);
      pushNav(path);
    },
    [pushNav],
  );

  const goHistory = useCallback(
    (delta: number) => {
      const path = nav.stack[nav.index + delta];
      if (path === undefined) {
        return;
      }
      setNav({ ...nav, index: nav.index + delta });
      setPendingAnchor(null);
      setActivePath(path);
    },
    [nav],
  );

  useEffect(() => {
    let mounted = true;

    Promise.all([getSnapshot(), getStartupErrors()])
      .then(([nextSnapshot, startupErrors]) => {
        if (mounted) {
          applySnapshot(nextSnapshot);
          if (startupErrors.length > 0) {
            setError(startupErrors.join('\n'));
          }
        }
      })
      .catch((err: unknown) => setError(String(err)));

    const unlistenUpdate = onWorkspaceUpdated((nextSnapshot) => {
      if (mounted) {
        applySnapshot(nextSnapshot);
      }
    });
    const unlistenOpen = onOpenFile((path) => {
      if (mounted) {
        selectFile(path);
      }
    });
    const unlistenError = onWorkspaceError((message) => {
      if (mounted) {
        setError(message);
      }
    });

    return () => {
      mounted = false;
      void unlistenUpdate.then((unlisten) => unlisten());
      void unlistenOpen.then((unlisten) => unlisten());
      void unlistenError.then((unlisten) => unlisten());
    };
  }, [applySnapshot, selectFile]);

  useEffect(() => {
    setActivePath((current) => {
      if (current && snapshot.files.some((file) => file.path === current)) {
        return current;
      }
      // A file deleted under a root that is still open keeps its slot so the reader can say so.
      if (current && snapshot.roots.some((root) => current === root.path || current.startsWith(`${root.path}/`))) {
        return current;
      }
      return snapshot.files[0]?.path ?? null;
    });
  }, [snapshot.files, snapshot.roots]);

  useEffect(() => {
    if (snapshot.roots.length === 0) {
      return;
    }

    setExpandedIds((current) => {
      const next = new Set(current);
      for (const root of snapshot.roots) {
        next.add(root.path);
      }
      return next;
    });
  }, [snapshot.roots]);

  // Drop expansion ids that vanished after a rescan and keep the active
  // file's ancestor groups expanded.
  useEffect(() => {
    const valid = new Set<string>();
    const open: string[] = [];
    const collect = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        valid.add(node.id);
        collect(node.children);
      }
    };
    for (const node of tree) {
      const segments = pathGroupId(node.id).slice('rootgroup:'.length).split('/');
      for (let i = 2; i <= segments.length; i++) {
        valid.add(`rootgroup:${segments.slice(0, i).join('/')}`);
      }
    }
    collect(tree);
    const ancestors = activePath ? ancestorIds(tree, activePath) : null;
    if (ancestors && activePath) {
      // A file opened on its own is a file-kind root: a leaf with no ancestors, but it still sits inside path groups.
      const topId = ancestors[0] ?? activePath;
      const groupPath = pathGroupId(topId).slice('rootgroup:'.length).split('/');
      for (let i = 2; i <= groupPath.length; i++) {
        open.push(`rootgroup:${groupPath.slice(0, i).join('/')}`);
      }
      open.push(...ancestors);
    }
    if (tree.length === 0) {
      return;
    }
    setExpandedIds((current) => {
      const next = new Set([...current].filter((id) => valid.has(id)));
      for (const id of open) {
        next.add(id);
      }
      return next;
    });
  }, [tree, activePath]);

  // Bring the active row into view once its groups have expanded (e.g. a file opened from Finder).
  useEffect(() => {
    if (!activePath) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      document.querySelector('.tree-list .tree-row.active')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [activePath]);

  useEffect(() => {
    if (!activePath) {
      setDocumentText('');
      setLoadedPath(null);
      setDocumentState('idle');
      return;
    }

    let cancelled = false;
    setDocumentState('loading');
    readFile(activePath)
      .then((content) => {
        if (!cancelled) {
          setDocumentText(content);
          setLoadedPath(activePath);
          setDocumentState('idle');
          setReadError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDocumentText('');
          setLoadedPath(null);
          setDocumentState('error');
          setReadError(String(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activePath, snapshot.version, reloadKey]);

  // Hold the file's saved scroll position while the page height settles (code highlighting, diagrams,
  // images) and across reloads of the same file. User input ends it; skipped when jumping to an anchor.
  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!loadedPath || !pane || pendingAnchor) {
      return;
    }
    const target = scrollPositions.current.get(loadedPath) ?? 0;
    const article = pane.querySelector('.markdown-body');
    let timer = 0;
    const stop = () => {
      observer.disconnect();
      window.clearTimeout(timer);
      pane.removeEventListener('wheel', stop);
      pane.removeEventListener('touchstart', stop);
      pane.removeEventListener('pointerdown', stop);
      window.removeEventListener('keydown', stop);
      restoringRef.current = false;
    };
    const reapply = () => {
      pane.scrollTop = target;
      window.clearTimeout(timer);
      timer = window.setTimeout(stop, 400);
    };
    const observer = new ResizeObserver(reapply);
    restoringRef.current = true;
    if (article) {
      observer.observe(article);
    }
    pane.addEventListener('wheel', stop, { passive: true });
    pane.addEventListener('touchstart', stop, { passive: true });
    pane.addEventListener('pointerdown', stop, { passive: true });
    window.addEventListener('keydown', stop);
    reapply();
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedPath, documentText]);

  useEffect(() => {
    if (!activePath) {
      setLinks([]);
      setBacklinks([]);
      return;
    }
    let cancelled = false;
    getLinkReport(activePath)
      .then((result) => !cancelled && setLinks(result))
      .catch(() => !cancelled && setLinks([]));
    getBacklinks(activePath)
      .then((result) => !cancelled && setBacklinks(result))
      .catch(() => !cancelled && setBacklinks([]));
    return () => {
      cancelled = true;
    };
  }, [activePath, snapshot.version]);

  useEffect(() => {
    if (activePath) {
      setTabs((current) => (current.includes(activePath) ? current : [...current, activePath]));
    }
  }, [activePath]);

  useEffect(() => {
    setTabs((current) => {
      const next = current.filter((path) => snapshot.files.some((file) => file.path === path));
      return next.length === current.length ? current : next;
    });
  }, [snapshot.files]);

  useEffect(() => {
    localStorage.setItem('mo-expanded-ids', JSON.stringify([...expandedIds]));
  }, [expandedIds]);

  useEffect(() => {
    localStorage.setItem('mo-sort-mode', sortMode);
  }, [sortMode]);

  useEffect(() => {
    localStorage.setItem('mo-view-mode', viewMode);
  }, [viewMode]);

  // Remember the modified time each file had when it was last on screen. First sight
  // of a file counts as seen, so only changes after that show the dot.
  useEffect(() => {
    setSeenModified((current) => {
      const next: Record<string, number> = {};
      let changed = false;
      for (const file of snapshot.files) {
        if (!file.modified) {
          continue;
        }
        const prev = current[file.path];
        next[file.path] = prev === undefined || file.path === activePath ? file.modified : prev;
        changed ||= next[file.path] !== prev;
      }
      if (snapshot.files.length === 0) {
        return current;
      }
      changed ||= Object.keys(current).length !== Object.keys(next).length;
      return changed ? next : current;
    });
  }, [snapshot.files, activePath]);

  useEffect(() => {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seenModified));
  }, [seenModified]);

  useEffect(() => {
    getIgnoredDirs().then(setIgnoredDirsState).catch(() => undefined);
    listNamedWorkspaces().then(setWorkspaces).catch(() => undefined);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        setShowSwitcher(true);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && (event.key === '[' || event.key === ']')) {
        event.preventDefault();
        goHistory(event.key === '[' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goHistory]);

  useEffect(() => {
    const query = searchQuery.trim();
    if (!query) {
      setSearchResults([]);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      searchWorkspace(query)
        .then((results) => {
          if (!cancelled) {
            setSearchResults(results);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setError(String(err));
          }
        });
    }, 160);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, snapshot.version]);

  useEffect(() => {
    savePdfExportSettings(pdfSettings);
  }, [pdfSettings]);

  useEffect(() => {
    if (!isPdfDialogOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isExportingPdf) {
        setIsPdfDialogOpen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isExportingPdf, isPdfDialogOpen]);

  const loadPaths = useCallback(
    async (paths: string[]) => {
      const nextPaths = paths.filter((path) => path.trim().length > 0);
      if (nextPaths.length === 0) {
        return;
      }

      setPendingAnchor(null);
      setSearchQuery('');
      const nextSnapshot = await addPaths(nextPaths);
      applySnapshot(nextSnapshot);

      // Focus the file that was just opened: an exact file match first,
      // otherwise the first file under a newly added directory root.
      const targetPath =
        nextSnapshot.files.find((file) => nextPaths.includes(file.path))?.path ??
        nextSnapshot.files.find((file) => nextPaths.includes(file.rootPath))?.path;
      if (targetPath) {
        setActivePath(targetPath);
        pushNav(targetPath);
      }
    },
    [applySnapshot, pushNav],
  );

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | null = null;

    const handleDrop = async (payload: DragDropEvent) => {
      if (payload.type === 'enter' || payload.type === 'over') {
        if (mounted) {
          setDropState('hover');
        }
        return;
      }

      if (payload.type === 'leave') {
        if (mounted) {
          setDropState('idle');
        }
        return;
      }

      if (payload.paths.length === 0) {
        if (mounted) {
          setDropState('idle');
        }
        return;
      }

      if (mounted) {
        setDropState('loading');
      }

      try {
        await loadPaths(payload.paths);
      } catch (err: unknown) {
        if (mounted) {
          setError(String(err));
        }
      } finally {
        if (mounted) {
          setDropState('idle');
        }
      }
    };

    getCurrentWindow()
      .onDragDropEvent((event) => {
        void handleDrop(event.payload);
      })
      .then((nextUnlisten) => {
        if (mounted) {
          unlisten = nextUnlisten;
        } else {
          nextUnlisten();
        }
      })
      .catch((err: unknown) => {
        if (mounted) {
          setError(String(err));
        }
      });

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [loadPaths]);

  const openFolder = useCallback(async () => {
    try {
      await loadPaths(await chooseFolder());
    } catch (err: unknown) {
      setError(String(err));
    }
  }, [loadPaths]);

  const openFiles = useCallback(async () => {
    try {
      await loadPaths(await chooseFiles());
    } catch (err: unknown) {
      setError(String(err));
    }
  }, [loadPaths]);

  const clear = useCallback(async () => {
    applySnapshot(await clearWorkspace());
    setActivePath(null);
    setPendingAnchor(null);
    setSearchQuery('');
  }, [applySnapshot]);

  const removeRoot = useCallback(
    async (path: string) => {
      try {
        applySnapshot(await removeWorkspaceRoot(path));
      } catch (err: unknown) {
        setError(String(err));
      }
    },
    [applySnapshot],
  );

  const revealWorkspacePath = useCallback(async (path: string) => {
    try {
      await revealPath(path);
    } catch (err: unknown) {
      setError(String(err));
    }
  }, []);

  const copyWorkspacePath = useCallback(async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
    } catch (err: unknown) {
      setError(`Unable to copy path: ${String(err)}`);
    }
  }, []);

  const exportActivePdf = useCallback(async () => {
    if (!activeFile || isExportingPdf) {
      return;
    }

    try {
      const outputPath = await choosePdfOutput(suggestedPdfPath(activeFile));
      if (!outputPath) {
        return;
      }

      setIsExportingPdf(true);
      setError(null);
      await exportPdf(activeFile.path, outputPath, pdfExportOptions(pdfSettings));
      setIsPdfDialogOpen(false);
    } catch (err: unknown) {
      setError(String(err));
    } finally {
      setIsExportingPdf(false);
    }
  }, [activeFile, isExportingPdf, pdfSettings]);

  const openMarkdownLink = useCallback(
    async (href: string) => {
      if (!activeFile) {
        return;
      }

      try {
        const result = await openRelativeMarkdownLink(activeFile.path, href);
        applySnapshot(result.snapshot);
        setActivePath(result.path);
        setPendingAnchor(result.anchor ?? null);
        pushNav(result.path);
      } catch (err: unknown) {
        setError(String(err));
      }
    },
    [activeFile, applySnapshot, pushNav],
  );

  const openLocalFileLink = useCallback(
    async (href: string) => {
      if (!activeFile) {
        return;
      }

      try {
        await openRelativeFile(activeFile.path, href);
      } catch (err: unknown) {
        setError(String(err));
      }
    },
    [activeFile],
  );

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    const all = new Set<string>();
    const collect = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (!node.file) {
          all.add(node.id);
        }
        collect(node.children);
      }
    };
    collect(tree);
    for (const node of tree) {
      const segments = pathGroupId(node.id).slice('rootgroup:'.length).split('/');
      for (let i = 2; i <= segments.length; i++) {
        all.add(`rootgroup:${segments.slice(0, i).join('/')}`);
      }
    }
    setExpandedIds(all);
  }, [tree]);

  const collapseAll = useCallback(() => setExpandedIds(new Set()), []);

  const copyAsLink = useCallback(async () => {
    if (!activeFile) {
      return;
    }
    try {
      await navigator.clipboard.writeText(`[${activeFile.name}](${encodeURI(activeFile.path)})`);
    } catch (err: unknown) {
      setError(`Unable to copy link: ${String(err)}`);
    }
  }, [activeFile]);

  const editActive = useCallback(async () => {
    if (!activeFile) {
      return;
    }
    try {
      await openInEditor(activeFile.path);
    } catch (err: unknown) {
      setError(String(err));
    }
  }, [activeFile]);

  const closeTab = useCallback(
    (path: string) => {
      const index = tabs.indexOf(path);
      const next = tabs.filter((tab) => tab !== path);
      setTabs(next);
      if (path === activePath && next.length > 0) {
        selectFile(next[Math.min(index, next.length - 1)]);
      }
    },
    [activePath, selectFile, tabs],
  );

  const saveSettingsDialog = useCallback(
    async (nextSettings: AppSettings, dirs: string[]) => {
      setSettings(nextSettings);
      saveSettings(nextSettings);
      try {
        if (dirs.join('\n') !== ignoredDirs.join('\n')) {
          applySnapshot(await setIgnoredDirs(dirs));
          setIgnoredDirsState(dirs);
        }
        setShowSettings(false);
      } catch (err: unknown) {
        setError(String(err));
      }
    },
    [applySnapshot, ignoredDirs],
  );

  const saveWorkspace = useCallback(async (name: string) => {
    try {
      setWorkspaces(await saveNamedWorkspace(name));
    } catch (err: unknown) {
      setError(String(err));
    }
  }, []);

  const openWorkspace = useCallback(
    async (name: string) => {
      try {
        applySnapshot(await openNamedWorkspace(name));
        setActivePath(null);
        setShowWorkspaces(false);
      } catch (err: unknown) {
        setError(String(err));
      }
    },
    [applySnapshot],
  );

  const deleteWorkspace = useCallback(async (name: string) => {
    try {
      setWorkspaces(await deleteNamedWorkspace(name));
    } catch (err: unknown) {
      setError(String(err));
    }
  }, []);

  return (
    <div
      className="app-shell"
      style={
        {
          '--sidebar-w': `${sidebarSize.width}px`,
          '--reader-font-size': `${settings.fontSize}px`,
          '--reader-line-height': settings.lineHeight,
          '--reader-width': settings.contentWidth > 0 ? `${settings.contentWidth}px` : 'none',
          '--reader-font': FONT_STACKS[settings.fontFamily],
        } as CSSProperties
      }
    >
      {dropState !== 'idle' ? (
        <div className="drop-overlay" role="status" aria-live="polite">
          <div className="drop-panel">
            {dropState === 'loading' ? (
              <LoaderCircle size={20} aria-hidden="true" className="spin" />
            ) : (
              <Files size={20} aria-hidden="true" />
            )}
            <span>{dropState === 'loading' ? 'Opening' : 'Open workspace'}</span>
          </div>
        </div>
      ) : null}
      {showSwitcher ? (
        <QuickSwitcher
          files={snapshot.files}
          recent={[...nav.stack].reverse()}
          onSelect={selectFile}
          onClose={() => setShowSwitcher(false)}
        />
      ) : null}
      <aside className="sidebar" aria-label="Workspace files">
        <div className="brand-row">
          <div className="brand-mark">md</div>
          <div>
            <div className="brand-title">mdlectern</div>
            <div className="brand-subtitle">Markdown workspace</div>
          </div>
        </div>

        <div className="toolbar">
          <button className="button primary" type="button" onClick={openFolder}>
            <FolderOpen size={16} aria-hidden="true" />
            <span>Open Folder</span>
          </button>
          <button className="icon-button" type="button" onClick={openFiles} aria-label="Open files" title="Open files">
            <Files size={16} aria-hidden="true" />
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={clear}
            disabled={snapshot.roots.length === 0}
            aria-label="Clear workspace"
            title="Clear workspace"
          >
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </div>
        {showWorkspaces ? (
          <WorkspacesPopover
            workspaces={workspaces}
            canSave={snapshot.roots.length > 0}
            onSave={saveWorkspace}
            onOpen={openWorkspace}
            onDelete={deleteWorkspace}
          />
        ) : null}

        <div className="filter-row">
          <label className="search-field filter-field">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              value={filterText}
              placeholder="Filter (Enter: search)"
              aria-label="Filter files; press Enter to search file contents"
              onChange={(event) => {
                setFilterText(event.currentTarget.value);
                setSearchQuery('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  setSearchQuery(filterText.trim());
                } else if (event.key === 'Escape') {
                  setFilterText('');
                  setSearchQuery('');
                }
              }}
            />
          </label>
          <button
            className="icon-button sort-button"
            type="button"
            onClick={() => setSortMode((mode) => (mode === 'name' ? 'modified' : 'name'))}
            aria-label={`Sort: ${sortMode === 'name' ? 'name' : 'recently modified'}`}
            title={sortMode === 'name' ? 'Sorted by name' : 'Sorted by recently modified'}
          >
            {sortMode === 'name' ? (
              <ArrowDownAZ size={16} aria-hidden="true" />
            ) : (
              <Clock size={16} aria-hidden="true" />
            )}
            <span>{sortMode === 'name' ? 'A–Z' : 'Recent'}</span>
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={() => setShowSettings(true)}
            aria-label="Ignored folders"
            title="Ignored folders"
          >
            <Settings size={16} aria-hidden="true" />
          </button>
          <button
            className={`icon-button${showWorkspaces ? ' active' : ''}`}
            type="button"
            onClick={() => setShowWorkspaces((value) => !value)}
            aria-label="Saved workspaces"
            title="Saved workspaces"
          >
            <Bookmark size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="workspace-meta">
          <span>{snapshot.stats.fileCount} files</span>
          <span>{formatBytes(snapshot.stats.totalBytes)}</span>
        </div>

        {error ? (
          <div className="error-message" role="alert">
            <div>{error}</div>
            <button
              className="root-action visible"
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              title="Dismiss"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {warnings.length > 0 && warnings.join('\n') !== dismissedWarnings ? (
          <div className="warning-message" role="status">
            <div>{warnings.join('\n')}</div>
            <button
              className="root-action visible"
              type="button"
              onClick={() => setDismissedWarnings(warnings.join('\n'))}
              aria-label="Dismiss warnings"
              title="Dismiss"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        <div className="sidebar-scroll">
          {searchQuery.trim() ? (
            <SearchPanel
              query={searchQuery}
              results={searchResults}
              activePath={activePath}
              onSelect={selectFile}
            />
          ) : (
            <>
              <SeenContext.Provider value={seenModified}>
                <PinContext.Provider value={pinCtx}>
                  <PinnedPanel files={pinnedFiles} activePath={activePath} onSelect={selectFile} />
                  <TreePanel
                    tree={visibleTree}
                    expandedIds={treeExpanded}
                    activePath={activePath}
                    onToggle={toggleExpanded}
                    onSelect={selectFile}
                    onCopyRoot={copyWorkspacePath}
                    onRemoveRoot={removeRoot}
                    onRevealRoot={revealWorkspacePath}
                    viewMode={viewMode}
                    sortMode={sortMode}
                    onViewModeChange={() => setViewMode((mode) => VIEW_MODES[(VIEW_MODES.indexOf(mode) + 1) % VIEW_MODES.length])}
                    onExpandAll={expandAll}
                    onCollapseAll={collapseAll}
                  />
                </PinContext.Provider>
              </SeenContext.Provider>
            </>
          )}
        </div>
      </aside>
      <div
        className="resizer"
        style={{ left: sidebarSize.width - 4 }}
        aria-label="Resize sidebar"
        title="Drag to resize, double-click to reset"
        {...sidebarSize.props}
      />

      <main className="reader">
        <header className="reader-header">
          <div className="reader-left">
            <div className="reader-actions" aria-label="History">
              <button
                className="reader-action"
                type="button"
                onClick={() => goHistory(-1)}
                disabled={nav.index <= 0}
                aria-label="Back"
                title="Back (Cmd+[)"
              >
                <ArrowLeft size={16} aria-hidden="true" />
              </button>
              <button
                className="reader-action"
                type="button"
                onClick={() => goHistory(1)}
                disabled={nav.index >= nav.stack.length - 1}
                aria-label="Forward"
                title="Forward (Cmd+])"
              >
                <ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="reader-title-block">
              <div className="reader-title">{activeFile?.name ?? 'No file selected'}</div>
              <div className="reader-path" title={activeFile?.path}>
                {activeFile
                  ? [
                      activeFile.path.replace(/^\/(?:Users|home)\/[^/]+/, '~'),
                      formatBytes(activeFile.size),
                      activeFile.modified ? formatDate(activeFile.modified) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : 'No workspace'}
              </div>
            </div>
          </div>
          {activeFile ? (
            <div className="reader-header-actions">
              <div className="reader-actions" aria-label="File actions">
                <button
                  className="reader-action"
                  type="button"
                  onClick={() => setIsPdfDialogOpen(true)}
                  disabled={isExportingPdf}
                  aria-label="Export PDF"
                  title="Export PDF"
                >
                  {isExportingPdf ? (
                    <LoaderCircle size={16} aria-hidden="true" className="spin" />
                  ) : (
                    <FileDown size={16} aria-hidden="true" />
                  )}
                </button>
                <button
                  className="reader-action"
                  type="button"
                  onClick={() => revealWorkspacePath(activeFile.path)}
                  aria-label="Reveal file in Finder"
                  title="Reveal in Finder"
                >
                  <FolderSearch size={16} aria-hidden="true" />
                </button>
                <button
                  className="reader-action"
                  type="button"
                  onClick={() => copyWorkspacePath(activeFile.path)}
                  aria-label="Copy file path"
                  title="Copy path"
                >
                  <Copy size={16} aria-hidden="true" />
                </button>
                <div className="more-menu" ref={moreRef}>
                  <button
                    className={`reader-action${showMore ? ' active' : ''}`}
                    type="button"
                    onClick={() => setShowMore((value) => !value)}
                    aria-haspopup="menu"
                    aria-expanded={showMore}
                    aria-label="More actions"
                    title="More actions"
                  >
                    <Ellipsis size={16} aria-hidden="true" />
                  </button>
                  {showMore ? (
                    <div className="more-popover" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowMore(false);
                          copyAsLink();
                        }}
                      >
                        <Link size={14} aria-hidden="true" />
                        <span>Copy as Markdown link</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowMore(false);
                          editActive();
                        }}
                      >
                        <SquarePen size={14} aria-hidden="true" />
                        <span>Open in editor</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowMore(false);
                          setShowFrontmatter((value) => !value);
                        }}
                      >
                        <Info size={14} aria-hidden="true" />
                        <span>{showFrontmatter ? 'Hide metadata' : 'Show metadata'}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="reader-actions" aria-label="Link insights">
                <button
                  className={`reader-action badged${showLinks ? ' active' : ''}`}
                  type="button"
                  onClick={() => setShowLinks((value) => !value)}
                  aria-pressed={showLinks}
                  aria-label="Link health"
                  title="Broken links"
                >
                  <TriangleAlert size={16} aria-hidden="true" />
                  {links.length > 0 ? <span className="action-badge">{links.length}</span> : null}
                </button>
                <button
                  className={`reader-action badged${showBacklinks ? ' active' : ''}`}
                  type="button"
                  onClick={() => setShowBacklinks((value) => !value)}
                  aria-pressed={showBacklinks}
                  aria-label="Backlinks"
                  title="Backlinks"
                >
                  <Link2 size={16} aria-hidden="true" />
                  {backlinks.length > 0 ? <span className="action-badge">{backlinks.length}</span> : null}
                </button>
              </div>
              <div className="reader-actions" aria-label="Reader controls">
                <button
                  className={`reader-action${showToc ? ' active' : ''}`}
                  type="button"
                  onClick={() => setShowToc((value) => !value)}
                  aria-pressed={showToc}
                  aria-label="Toggle table of contents"
                  title="Table of contents"
                >
                  <ListTree size={16} aria-hidden="true" />
                </button>
                <button
                  className={`reader-action${rawView || isLarge ? ' active' : ''}`}
                  type="button"
                  disabled={isLarge}
                  onClick={() => setRawView((value) => !value)}
                  aria-pressed={rawView}
                  aria-label="Toggle raw markdown"
                  title="Raw markdown"
                >
                  {rawView ? (
                    <Code2 size={16} aria-hidden="true" />
                  ) : (
                    <Braces size={16} aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
          ) : null}
        </header>

        {activeFile ? (
          <div className="reader-extra">
            <TabStrip
              tabs={tabs}
              files={snapshot.files}
              activePath={activePath}
              onSelect={selectFile}
              onClose={closeTab}
            />
            {showLinks ? <LinkHealthPanel links={links} /> : null}
            {showBacklinks ? <BacklinksPanel backlinks={backlinks} onSelect={selectFile} /> : null}
          </div>
        ) : (
          <div className="reader-extra" />
        )}
        <section className="reader-body" aria-live="polite">
          <div
            className={`reader-content-layout${showToc && activeFile ? ' with-toc' : ''}`}
            style={{ '--toc-w': `${tocSize.width}px` } as CSSProperties}
          >
            <div
              ref={paneRef}
              className="reader-document-pane"
              onScroll={(event) => {
                if (!restoringRef.current && loadedPath && loadedPath === activePath) {
                  scrollPositions.current.delete(loadedPath);
                  scrollPositions.current.set(loadedPath, event.currentTarget.scrollTop);
                  persistScroll(scrollPositions.current);
                }
              }}
            >
              {isDeleted ? (
                <div className="pane-status error" role="alert">
                  <span>This file was deleted or moved: {activePath}</span>
                  <button
                    className="button"
                    type="button"
                    onClick={() => setActivePath(snapshot.files[0]?.path ?? null)}
                  >
                    Close
                  </button>
                </div>
              ) : documentState !== 'error' && activeFile && loadedPath !== activePath ? (
                <div className="pane-status">
                  <LoaderCircle size={20} aria-hidden="true" className="spin" />
                  <span>Loading</span>
                </div>
              ) : documentState === 'error' ? (
                <div className="pane-status error" role="alert">
                  <span>Unable to read file{readError ? `: ${readError}` : ''}</span>
                  <button className="button" type="button" onClick={() => setReloadKey((n) => n + 1)}>
                    Retry
                  </button>
                </div>
              ) : activeFile ? (
                <>
                  {isLarge ? (
                    <div className="notice-banner">
                      Large file ({formatBytes(activeFile.size)}): shown as raw text.
                    </div>
                  ) : null}
                  <ErrorBoundary resetKey={activePath} label="Unable to render this document">
                  <MarkdownRenderer
                    content={documentText}
                    fileName={activeFile.name}
                    currentPath={activeFile.path}
                    raw={rawView || isLarge}
                    showFrontmatter={showFrontmatter}
                    scrollToAnchor={pendingAnchor}
                    onAnchorScrolled={() => setPendingAnchor(null)}
                    onHeadingsChange={setHeadings}
                    onOpenLocalFileLink={openLocalFileLink}
                    onOpenMarkdownLink={openMarkdownLink}
                  />
                  </ErrorBoundary>
                </>
              ) : (
                <div className="empty-workspace">
                  <FolderOpen size={42} aria-hidden="true" />
                  <h1>No workspace</h1>
                  <div className="empty-actions">
                    <button className="button primary" type="button" onClick={openFolder}>
                      <FolderOpen size={16} aria-hidden="true" />
                      <span>Open Folder</span>
                    </button>
                    <button className="button" type="button" onClick={openFiles}>
                      <Files size={16} aria-hidden="true" />
                      <span>Files</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
            {showToc && activeFile ? (
              <>
                <TocPanel headings={headings} />
                <div
                  className="resizer"
                  style={{ right: tocSize.width - 4 }}
                  aria-label="Resize table of contents"
                  title="Drag to resize, double-click to reset"
                  {...tocSize.props}
                />
              </>
            ) : null}
          </div>
        </section>
      </main>
      {activeFile && isPdfDialogOpen ? (
        <PdfExportDialog
          file={activeFile}
          isExporting={isExportingPdf}
          onClose={() => setIsPdfDialogOpen(false)}
          onExport={exportActivePdf}
          onReset={() => setPdfSettings(DEFAULT_PDF_EXPORT_SETTINGS)}
          onSettingsChange={setPdfSettings}
          settings={pdfSettings}
        />
      ) : null}
      {showSettings ? (
        <SettingsDialog
          settings={settings}
          dirs={ignoredDirs}
          onClose={() => setShowSettings(false)}
          onSave={saveSettingsDialog}
        />
      ) : null}
    </div>
  );
}

interface TreePanelProps {
  tree: TreeNode[];
  expandedIds: Set<string>;
  activePath: string | null;
  onToggle: (id: string) => void;
  onSelect: (path: string) => void;
  onCopyRoot: (path: string) => void;
  onRemoveRoot: (path: string) => void;
  onRevealRoot: (path: string) => void;
  viewMode: ViewMode;
  sortMode: SortMode;
  onViewModeChange: () => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
}

function ancestorIds(nodes: TreeNode[], path: string): string[] | null {
  for (const node of nodes) {
    if (node.path === path && node.file) {
      return [];
    }
    const found = ancestorIds(node.children, path);
    if (found) {
      return [node.id, ...found];
    }
  }
  return null;
}

interface PdfExportDialogProps {
  file: MarkdownFile;
  isExporting: boolean;
  onClose: () => void;
  onExport: () => void;
  onReset: () => void;
  onSettingsChange: (settings: PdfExportSettings) => void;
  settings: PdfExportSettings;
}

function PdfExportDialog({
  file,
  isExporting,
  onClose,
  onExport,
  onReset,
  onSettingsChange,
  settings,
}: PdfExportDialogProps) {
  const updateSettings = (next: Partial<PdfExportSettings>) => {
    onSettingsChange({ ...settings, ...next });
  };

  return (
    <div
      className="modal-overlay"
      onMouseDown={() => {
        if (!isExporting) {
          onClose();
        }
      }}
    >
      <form
        aria-labelledby="pdf-export-title"
        className="pdf-export-dialog"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          onExport();
        }}
        role="dialog"
        aria-modal="true"
      >
        <div className="pdf-dialog-header">
          <div className="pdf-dialog-title-block">
            <h2 id="pdf-export-title">Export PDF</h2>
            <div className="pdf-dialog-path">{file.relativePath}</div>
          </div>
          <button
            className="dialog-icon-button"
            type="button"
            onClick={onClose}
            disabled={isExporting}
            aria-label="Close PDF export"
            title="Close"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="pdf-dialog-grid">
          <label className="pdf-field">
            <span>Theme</span>
            <select
              value={settings.theme}
              onChange={(event) =>
                updateSettings({ theme: event.currentTarget.value as PdfTheme })
              }
            >
              {PDF_THEME_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <label className="pdf-field">
            <span>Page</span>
            <select
              value={settings.pageSize}
              onChange={(event) =>
                updateSettings({ pageSize: event.currentTarget.value as PdfPageSize })
              }
            >
              {PDF_PAGE_SIZE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <div className="pdf-field">
            <span>Orientation</span>
            <div className="pdf-segmented" role="group" aria-label="PDF orientation">
              {(['portrait', 'landscape'] as PdfOrientation[]).map((orientation) => (
                <button
                  key={orientation}
                  className={`pdf-segment${settings.orientation === orientation ? ' active' : ''}`}
                  type="button"
                  onClick={() => updateSettings({ orientation })}
                  aria-pressed={settings.orientation === orientation}
                >
                  {orientation === 'portrait' ? 'Portrait' : 'Landscape'}
                </button>
              ))}
            </div>
          </div>

          <label className="pdf-field">
            <span>Margins</span>
            <select
              value={settings.marginPreset}
              onChange={(event) => {
                const marginPreset = event.currentTarget.value as PdfMarginPreset;
                updateSettings({
                  marginPreset,
                  marginMm:
                    marginPreset === 'custom'
                      ? settings.marginMm
                      : PDF_MARGIN_PRESETS[marginPreset],
                });
              }}
            >
              <option value="narrow">Narrow</option>
              <option value="normal">Normal</option>
              <option value="wide">Wide</option>
              <option value="custom">Custom</option>
            </select>
          </label>

          {settings.marginPreset === 'custom' ? (
            <label className="pdf-field">
              <span>Margin mm</span>
              <input
                type="number"
                min="2"
                max="80"
                step="0.5"
                value={settings.marginMm}
                onChange={(event) =>
                  updateSettings({
                    marginMm: clampPdfNumber(Number(event.currentTarget.value), 2, 80),
                  })
                }
              />
            </label>
          ) : null}

          <label className="pdf-field">
            <span>Font pt</span>
            <input
              type="number"
              min="6"
              max="36"
              step="0.5"
              value={settings.fontSizePt}
              onChange={(event) =>
                updateSettings({
                  fontSizePt: clampPdfNumber(Number(event.currentTarget.value), 6, 36),
                })
              }
            />
          </label>

          <label className="pdf-toggle">
            <input
              type="checkbox"
              checked={settings.tocEnabled}
              onChange={(event) => updateSettings({ tocEnabled: event.currentTarget.checked })}
            />
            <span>Table of contents</span>
          </label>
        </div>

        <div className="pdf-dialog-footer">
          <button className="button quiet" type="button" onClick={onReset} disabled={isExporting}>
            Reset
          </button>
          <div className="pdf-dialog-actions">
            <button className="button quiet" type="button" onClick={onClose} disabled={isExporting}>
              Cancel
            </button>
            <button className="button primary" type="submit" disabled={isExporting}>
              {isExporting ? (
                <LoaderCircle size={16} aria-hidden="true" className="spin" />
              ) : (
                <FileDown size={16} aria-hidden="true" />
              )}
              <span>Export</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

const VIEW_MODE_INFO: Record<ViewMode, { label: string; Icon: typeof List }> = {
  grouped: { label: 'Grouped by folder', Icon: Layers },
  flat: { label: 'Flat list', Icon: List },
  'flat-parent': { label: 'Flat list with parent folder', Icon: FolderTree },
};

function TreePanel({
  tree,
  expandedIds,
  activePath,
  viewMode,
  sortMode,
  onViewModeChange,
  onExpandAll,
  onCollapseAll,
  onToggle,
  onSelect,
  onCopyRoot,
  onRemoveRoot,
  onRevealRoot,
}: TreePanelProps) {
  if (tree.length === 0) {
    return <div className="muted-list-row">No files</div>;
  }

  const { label, Icon } = VIEW_MODE_INFO[viewMode];
  const nextLabel = VIEW_MODE_INFO[VIEW_MODES[(VIEW_MODES.indexOf(viewMode) + 1) % VIEW_MODES.length]].label;

  // Flat modes list every file once, so sort across roots and label by name or parent/name.
  const flatNodes =
    viewMode === 'grouped'
      ? []
      : flattenFiles(tree)
          .map((node) => {
            const file = node.file as MarkdownFile;
            const parent = file.path.split('/').slice(-2, -1)[0];
            const name = viewMode === 'flat-parent' && parent ? `${parent}/${file.name}` : file.name;
            return { ...node, name };
          })
          .sort((left, right) =>
            sortMode === 'modified'
              ? (right.file?.modified ?? 0) - (left.file?.modified ?? 0)
              : left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }),
          );
  const rootIds = new Set(tree.map((node) => node.id));

  return (
    <section className="roots-section" aria-label="Workspace">
      <div className="section-label">
        <FolderOpen size={13} aria-hidden="true" />
        <span>Workspace</span>
        <button
          className="root-action section-action"
          type="button"
          onClick={onViewModeChange}
          aria-label={`View: ${label}. Switch to ${nextLabel}`}
          title={`${label} (click for ${nextLabel})`}
        >
          <Icon size={14} aria-hidden="true" />
        </button>
        <button
          className="root-action section-action"
          type="button"
          onClick={onExpandAll}
          aria-label="Expand all folders"
          title="Expand all"
        >
          <ChevronsUpDown size={14} aria-hidden="true" />
        </button>
        <button
          className="root-action section-action"
          type="button"
          onClick={onCollapseAll}
          aria-label="Collapse all folders"
          title="Collapse all"
        >
          <ChevronsDownUp size={14} aria-hidden="true" />
        </button>
      </div>
      <nav className="tree-list" aria-label="Markdown files">
        {viewMode !== 'grouped'
          ? flatNodes.map((node) => (
              <TreeBranch
                key={node.id}
                node={node}
                depth={0}
                groupedRoot={rootIds.has(node.id)}
                expandedIds={expandedIds}
                activePath={activePath}
                onToggle={onToggle}
                onSelect={onSelect}
                onCopyRoot={onCopyRoot}
                onRemoveRoot={onRemoveRoot}
                onRevealRoot={onRevealRoot}
              />
            ))
          : null}
        {viewMode === 'grouped' ? (() => {
          const renderNested = (nested: NestedGroup<TreeNode>, depth: number): ReactNode => {
            const only = nested.group.items[0];
            // A group holding a single root and nothing else would be a header
            // plus a one-child row; show the root alone, labelled by its path.
            if (nested.group.items.length === 1 && nested.children.length === 0 && only && !only.file) {
              const name = nested.label ? `${nested.label}/${only.name}` : only.name;
              return (
                <TreeBranch
                  key={only.id}
                  node={{ ...only, name }}
                  depth={depth}
                  groupedRoot
                  expandedIds={expandedIds}
                  activePath={activePath}
                  onToggle={onToggle}
                  onSelect={onSelect}
                  onCopyRoot={onCopyRoot}
                  onRemoveRoot={onRemoveRoot}
                  onRevealRoot={onRevealRoot}
                />
              );
            }
            return (
              <GroupHeader
                key={nested.group.id}
                group={{ ...nested.group, label: nested.label, items: nested.all }}
                depth={depth}
                expandedIds={expandedIds}
                onToggle={onToggle}
              >
                {nested.group.items.map((node) => (
                  <TreeBranch
                    key={node.id}
                    node={node}
                    depth={depth + 1}
                    groupedRoot
                    expandedIds={expandedIds}
                    activePath={activePath}
                    onToggle={onToggle}
                    onSelect={onSelect}
                    onCopyRoot={onCopyRoot}
                    onRemoveRoot={onRemoveRoot}
                    onRevealRoot={onRevealRoot}
                  />
                ))}
                {nested.children.map((child) => renderNested(child, depth + 1))}
              </GroupHeader>
            );
          };
          return nestGroups(groupByPath(tree, (node) => node.id)).map((nested) => renderNested(nested, 0));
        })() : null}
      </nav>
    </section>
  );
}

function GroupHeader({
  group,
  depth,
  expandedIds,
  onToggle,
  children,
}: {
  group: PathGroup<TreeNode>;
  depth: number;
  expandedIds: Set<string>;
  onToggle: (id: string) => void;
  children: ReactNode;
}) {
  const isExpanded = expandedIds.has(group.id);
  return (
    <div className="tree-group">
      <div className="tree-row folder-row" style={{ '--depth': depth } as CSSProperties}>
        <button
          className="tree-row-main"
          type="button"
          aria-expanded={isExpanded}
          onClick={() => onToggle(group.id)}
          title={group.path}
        >
          {isExpanded ? (
            <ChevronDown size={15} aria-hidden="true" />
          ) : (
            <ChevronRight size={15} aria-hidden="true" />
          )}
          <span className="group-title">
            <span className="group-label" title={group.path}>
              <bdi dir="ltr">{group.label}</bdi>
            </span>
            <span className="group-count">({flattenFiles(group.items).length})</span>
          </span>
          <FolderDot nodes={group.items} show={!isExpanded} />
        </button>
      </div>
      {isExpanded ? children : null}
    </div>
  );
}

interface TreeBranchProps {
  node: TreeNode;
  depth: number;
  expandedIds: Set<string>;
  activePath: string | null;
  onToggle: (id: string) => void;
  onSelect: (path: string) => void;
  onCopyRoot: (path: string) => void;
  onRemoveRoot: (path: string) => void;
  onRevealRoot: (path: string) => void;
  groupedRoot?: boolean;
}

function TreeBranch({
  node,
  depth,
  expandedIds,
  activePath,
  onToggle,
  onSelect,
  onCopyRoot,
  onRemoveRoot,
  onRevealRoot,
  groupedRoot = false,
}: TreeBranchProps) {
  const isFolder = !node.file;
  const isExpanded = expandedIds.has(node.id);
  const isActive = Boolean(node.path && node.path === activePath);
  const isRoot = depth === 0 || groupedRoot;
  const indentStyle = { '--depth': depth } as CSSProperties;

  const rootActions = isRoot ? (
    <span className="row-actions">
      {!isFolder && node.path ? <PinButton path={node.path} name={node.name} /> : null}
      <button
        className="root-action"
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onRevealRoot(node.id);
        }}
        aria-label={`Reveal ${node.name} in Finder`}
        title="Reveal in Finder"
      >
        <FolderSearch size={13} aria-hidden="true" />
      </button>
      <button
        className="root-action"
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onCopyRoot(node.id);
        }}
        aria-label={`Copy path for ${node.name}`}
        title="Copy path"
      >
        <Copy size={13} aria-hidden="true" />
      </button>
      <button
        className="root-action"
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onRemoveRoot(node.id);
        }}
        aria-label={`Remove ${node.name} from workspace`}
        title="Remove"
      >
        <X size={13} aria-hidden="true" />
      </button>
    </span>
  ) : null;

  if (!isFolder) {
    return (
      <div className={`tree-row file-row${isActive ? ' active' : ''}${isRoot ? ' root-row' : ''}`} style={indentStyle}>
        <button
          className="tree-row-main"
          type="button"
          onClick={() => node.path && onSelect(node.path)}
        >
          {node.name.lastIndexOf('/') > 0 ? (
            <span className="tree-label" title={node.name}>
              <span className="tree-label-dir">{node.name.slice(0, node.name.lastIndexOf('/'))}</span>
              <span className="tree-label-sep">/</span>
              <span className="tree-label-name">{node.name.slice(node.name.lastIndexOf('/') + 1)}</span>
            </span>
          ) : (
            <span>{node.name}</span>
          )}
          <UnreadDot file={node.file} />
        </button>
        {rootActions ??
          (node.path ? (
            <span className="row-actions">
              <PinButton path={node.path} name={node.name} />
            </span>
          ) : null)}
      </div>
    );
  }

  return (
    <div className="tree-group">
      <div className={`tree-row folder-row${isRoot ? ' root-row' : ''}`} style={indentStyle}>
        <button
          className="tree-row-main"
          type="button"
          aria-expanded={isExpanded}
          onClick={() => onToggle(node.id)}
        >
          {isExpanded ? (
            <ChevronDown size={15} aria-hidden="true" />
          ) : (
            <ChevronRight size={15} aria-hidden="true" />
          )}
          {isRoot ? (
            <span className="root-path" title={node.id}>
              <bdi dir="ltr">{node.name}</bdi>
            </span>
          ) : (
            <span>{node.children.length > 0 ? `${node.name} (${flattenFiles(node.children).length})` : node.name}</span>
          )}
          <FolderDot nodes={node.children} show={!isExpanded} />
        </button>
        {rootActions}
      </div>
      {isExpanded
        ? node.children.map((child) => (
            <TreeBranch
              key={child.id}
              node={child}
              depth={depth + 1}
              expandedIds={expandedIds}
              activePath={activePath}
              onToggle={onToggle}
              onSelect={onSelect}
              onCopyRoot={onCopyRoot}
              onRemoveRoot={onRemoveRoot}
              onRevealRoot={onRevealRoot}
            />
          ))
        : null}
    </div>
  );
}

interface SearchPanelProps {
  query: string;
  results: SearchResult[];
  activePath: string | null;
  onSelect: (path: string) => void;
}

function SearchPanel({ query, results, activePath, onSelect }: SearchPanelProps) {
  if (results.length === 0) {
    return <div className="muted-list-row">No matches</div>;
  }

  return (
    <section className="search-section" aria-label="Search results">
      <div className="search-summary">{results.length} matches</div>
      <div className="search-results">
        {results.map((result) => (
          <button
            key={`${result.path}:${result.kind}:${result.lineNumber}`}
            className={`search-result${result.path === activePath ? ' active' : ''}`}
            type="button"
            onClick={() => onSelect(result.path)}
          >
            <span className={`search-kind ${result.kind}`}>{searchKindLabel(result)}</span>
            <span className="search-result-path">{highlightQuery(result.relativePath, query)}</span>
            <span className="search-result-line">
              {highlightQuery(searchResultLine(result), query)}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function searchKindLabel(result: SearchResult) {
  if (result.kind === 'path') {
    return 'Path';
  }
  if (result.kind === 'heading') {
    return 'Head';
  }
  return `L${result.lineNumber}`;
}

function searchResultLine(result: SearchResult) {
  if (result.kind === 'path') {
    return result.line;
  }
  return result.line || ' ';
}

function highlightQuery(text: string, query: string) {
  const terms = highlightTerms(query);
  if (terms.length === 0 || text.length === 0) {
    return text;
  }

  const matcher = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
  return text.split(matcher).map((part, index) => {
    if (terms.includes(part.toLowerCase())) {
      return <mark key={`${part}-${index}`}>{part}</mark>;
    }
    return part;
  });
}

function highlightTerms(query: string) {
  const terms = query
    .split(/\s+/)
    .map((term) => term.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(terms)).sort((left, right) => right.length - left.length);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pdfExportOptions(settings: PdfExportSettings): PdfExportOptions {
  return {
    theme: settings.theme,
    pageSize: settings.pageSize,
    orientation: settings.orientation,
    marginMm: settings.marginMm,
    fontSizePt: settings.fontSizePt,
    tocEnabled: settings.tocEnabled,
  };
}

function loadPdfExportSettings() {
  if (typeof window === 'undefined') {
    return DEFAULT_PDF_EXPORT_SETTINGS;
  }

  try {
    const raw = window.localStorage.getItem(PDF_EXPORT_SETTINGS_KEY);
    if (!raw) {
      return DEFAULT_PDF_EXPORT_SETTINGS;
    }
    return normalizePdfExportSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_PDF_EXPORT_SETTINGS;
  }
}

function savePdfExportSettings(settings: PdfExportSettings) {
  try {
    window.localStorage.setItem(PDF_EXPORT_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Local storage can be unavailable in hardened WebView contexts.
  }
}

function normalizePdfExportSettings(value: unknown): PdfExportSettings {
  if (typeof value !== 'object' || value === null) {
    return DEFAULT_PDF_EXPORT_SETTINGS;
  }

  const candidate = value as Partial<PdfExportSettings>;
  const marginPreset = isPdfMarginPreset(candidate.marginPreset)
    ? candidate.marginPreset
    : DEFAULT_PDF_EXPORT_SETTINGS.marginPreset;

  return {
    theme: isPdfTheme(candidate.theme) ? candidate.theme : DEFAULT_PDF_EXPORT_SETTINGS.theme,
    pageSize: isPdfPageSize(candidate.pageSize)
      ? candidate.pageSize
      : DEFAULT_PDF_EXPORT_SETTINGS.pageSize,
    orientation: isPdfOrientation(candidate.orientation)
      ? candidate.orientation
      : DEFAULT_PDF_EXPORT_SETTINGS.orientation,
    marginPreset,
    marginMm:
      numberInRange(candidate.marginMm, 2, 80) ??
      (marginPreset === 'custom' ? DEFAULT_PDF_EXPORT_SETTINGS.marginMm : PDF_MARGIN_PRESETS[marginPreset]),
    fontSizePt:
      numberInRange(candidate.fontSizePt, 6, 36) ?? DEFAULT_PDF_EXPORT_SETTINGS.fontSizePt,
    tocEnabled:
      typeof candidate.tocEnabled === 'boolean'
        ? candidate.tocEnabled
        : DEFAULT_PDF_EXPORT_SETTINGS.tocEnabled,
  };
}

function isPdfTheme(value: unknown): value is PdfTheme {
  return typeof value === 'string' && PDF_THEME_OPTIONS.some((option) => option.value === value);
}

function isPdfPageSize(value: unknown): value is PdfPageSize {
  return (
    typeof value === 'string' && PDF_PAGE_SIZE_OPTIONS.some((option) => option.value === value)
  );
}

function isPdfOrientation(value: unknown): value is PdfOrientation {
  return value === 'portrait' || value === 'landscape';
}

function isPdfMarginPreset(value: unknown): value is PdfMarginPreset {
  return value === 'narrow' || value === 'normal' || value === 'wide' || value === 'custom';
}

function numberInRange(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function clampPdfNumber(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function suggestedPdfPath(file: MarkdownFile) {
  return `${file.path.replace(/\.[^./\\]+$/, '')}.pdf`;
}

function TocPanel({ headings }: { headings: TocHeading[] }) {
  return (
    <aside className="toc-panel" aria-label="Table of contents">
      <div className="toc-title">Contents</div>
      {headings.length === 0 ? (
        <div className="toc-empty">No headings</div>
      ) : (
        <nav className="toc-list">
          {headings.map((heading) => (
            <a
              key={heading.id}
              className="toc-link"
              href={`#${heading.id}`}
              style={{ paddingLeft: 8 + Math.max(0, heading.level - 1) * 12 }}
              onClick={(event) => {
                const target = document.getElementById(heading.id);
                if (!target) {
                  return;
                }
                event.preventDefault();
                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
              title={heading.text}
            >
              {heading.text}
            </a>
          ))}
        </nav>
      )}
    </aside>
  );
}

function formatBytes(bytes: number) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatDate(millis: number) {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(millis));
}
