use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use markdown2pdf::{
    config::{load_config_strict_with_overrides, ConfigSource},
    parse_into_file_with_style,
};
use notify::{Event, EventKind, RecommendedWatcher, Watcher};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State};
use walkdir::WalkDir;

const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_FILES_PER_ROOT: usize = 20_000;
const DEFAULT_IGNORED_DIRS: [&str; 9] = [
    "node_modules",
    ".git",
    "target",
    "dist",
    "build",
    ".next",
    "vendor",
    ".venv",
    "__pycache__",
];

#[derive(Clone, Default)]
struct WorkspaceState {
    inner: Arc<Mutex<WorkspaceInner>>,
}

#[derive(Default)]
struct WorkspaceInner {
    roots: BTreeMap<PathBuf, RootEntry>,
    files: BTreeMap<String, MarkdownFile>,
    recent: Vec<RecentWorkspace>,
    watcher: Option<RecommendedWatcher>,
    rescan_scheduled: bool,
    startup_errors: Vec<String>,
    version: u64,
    ignored_dirs: Option<Vec<String>>,
    named_workspaces: Vec<NamedWorkspace>,
    warnings: Vec<String>,
}

#[derive(Clone)]
struct RootEntry {
    path: PathBuf,
    name: String,
    kind: RootKind,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum RootKind {
    Directory,
    File,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRoot {
    path: String,
    name: String,
    kind: RootKind,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MarkdownFile {
    id: String,
    path: String,
    root_path: String,
    name: String,
    relative_path: String,
    size: u64,
    modified: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceStats {
    root_count: usize,
    file_count: usize,
    total_bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceSnapshot {
    roots: Vec<WorkspaceRoot>,
    files: Vec<MarkdownFile>,
    stats: WorkspaceStats,
    version: u64,
    warnings: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchResult {
    path: String,
    relative_path: String,
    line_number: usize,
    line: String,
    kind: SearchMatchKind,
    score: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "lowercase")]
enum SearchMatchKind {
    Path,
    Heading,
    Content,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentWorkspace {
    path: String,
    name: String,
    kind: RootKind,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistedWorkspace {
    last_roots: Vec<String>,
    recent: Vec<RecentWorkspace>,
    #[serde(default)]
    ignored_dirs: Option<Vec<String>>,
    #[serde(default)]
    named_workspaces: Vec<NamedWorkspace>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct NamedWorkspace {
    name: String,
    roots: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "lowercase")]
enum BrokenLinkKind {
    File,
    Image,
    Anchor,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrokenLink {
    line: u32,
    href: String,
    kind: BrokenLinkKind,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Backlink {
    path: String,
    relative_path: String,
    line: u32,
    text: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RelativeMarkdownOpen {
    path: String,
    anchor: Option<String>,
    snapshot: WorkspaceSnapshot,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RelativeAsset {
    path: String,
    mime_type: String,
    data_url: String,
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PdfExportOptions {
    theme: Option<String>,
    page_size: Option<String>,
    orientation: Option<String>,
    margin_mm: Option<f32>,
    font_size_pt: Option<f32>,
    toc_enabled: Option<bool>,
    config_path: Option<String>,
    overrides_toml: Option<String>,
}

impl WorkspaceState {
    fn add_paths(&self, app: &AppHandle, paths: Vec<String>) -> Result<WorkspaceSnapshot, String> {
        let entries = root_entries_from_paths(paths)?;
        if entries.is_empty() {
            return Err("Choose at least one Markdown file or folder.".to_string());
        }

        self.add_entries(app, entries, false)
    }

    fn add_startup_paths(&self, app: &AppHandle, paths: Vec<String>) -> Result<(), String> {
        let (entries, errors) = partition_root_entries(paths);

        for error in errors {
            self.record_startup_error(error);
        }

        if !entries.is_empty() {
            self.add_entries(app, entries, true)?;
        }

        Ok(())
    }

    fn restore_persisted_workspace(
        &self,
        app: &AppHandle,
        persisted: PersistedWorkspace,
    ) -> Result<(), String> {
        self.set_recent_workspaces(persisted.recent)?;

        if !persisted.last_roots.is_empty() {
            self.add_startup_paths(app, persisted.last_roots)?;
        }

        Ok(())
    }

    fn set_recent_workspaces(&self, recent: Vec<RecentWorkspace>) -> Result<(), String> {
        let mut inner = self.lock()?;
        inner.recent = sanitize_recent(recent);
        Ok(())
    }

    fn add_entries(
        &self,
        app: &AppHandle,
        entries: Vec<RootEntry>,
        replace: bool,
    ) -> Result<WorkspaceSnapshot, String> {
        let snapshot = {
            let mut inner = self.lock()?;
            if replace {
                inner.roots.clear();
                inner.files.clear();
                inner.watcher = None;
            }
            remember_recent_entries(&mut inner, &entries);
            for entry in entries {
                inner.roots.insert(entry.path.clone(), entry);
            }
            self.replace_watcher(app, &mut inner)?;
            rescan_locked(&mut inner)?
        };

        self.persist(app)?;
        let _ = app.emit("workspace-updated", &snapshot);
        Ok(snapshot)
    }

    fn open_recent(&self, app: &AppHandle, path: String) -> Result<WorkspaceSnapshot, String> {
        let entry = root_entry_from_path(path.trim())?;
        self.add_entries(app, vec![entry], true)
    }

    fn remove_root(&self, app: &AppHandle, path: String) -> Result<WorkspaceSnapshot, String> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err("Choose a workspace root to remove.".to_string());
        }

        let snapshot = {
            let mut inner = self.lock()?;
            inner
                .roots
                .retain(|root_path, _| path_to_string(root_path) != trimmed);
            inner.files.retain(|_, file| file.root_path != trimmed);
            self.replace_watcher(app, &mut inner)?;
            rescan_locked(&mut inner)?
        };

        self.persist(app)?;
        let _ = app.emit("workspace-updated", &snapshot);
        Ok(snapshot)
    }

    fn open_relative_markdown(
        &self,
        app: &AppHandle,
        from_path: String,
        href: String,
    ) -> Result<RelativeMarkdownOpen, String> {
        let (target, anchor) = resolve_relative_target(&from_path, &href)?;
        if !is_markdown_file(&target) {
            return Err(format!(
                "{} is not a Markdown file.",
                path_to_string(&target)
            ));
        }

        let snapshot =
            {
                let mut inner = self.lock()?;
                if !is_path_allowed_locked(&inner, &target) {
                    return Err("Linked file is outside the current workspace.".to_string());
                }

                let target_path = path_to_string(&target);
                let mut snapshot = snapshot_locked(&inner);
                if !inner.files.contains_key(&target_path) {
                    if inner.roots.values().any(|root| {
                        root.kind == RootKind::Directory && target.starts_with(&root.path)
                    }) {
                        snapshot = rescan_locked(&mut inner)?;
                    }

                    if !inner.files.contains_key(&target_path) {
                        let entry = root_entry_from_path(&target_path)?;
                        remember_recent_entries(&mut inner, std::slice::from_ref(&entry));
                        inner.roots.insert(entry.path.clone(), entry);
                        self.replace_watcher(app, &mut inner)?;
                        snapshot = rescan_locked(&mut inner)?;
                    }
                }
                snapshot
            };

        self.persist(app)?;
        let _ = app.emit("workspace-updated", &snapshot);

        Ok(RelativeMarkdownOpen {
            path: path_to_string(&target),
            anchor,
            snapshot,
        })
    }

    fn read_relative_asset(
        &self,
        from_path: String,
        href: String,
    ) -> Result<Option<RelativeAsset>, String> {
        let (target, _) = resolve_relative_target(&from_path, &href)?;
        let inner = self.lock()?;
        if !is_path_allowed_locked(&inner, &target) {
            return Ok(None);
        }
        drop(inner);
        relative_asset_from_path(&target)
    }

    fn open_relative_file(&self, from_path: String, href: String) -> Result<String, String> {
        let (target, _) = resolve_relative_target(&from_path, &href)?;
        let inner = self.lock()?;
        if !is_path_allowed_locked(&inner, &target) {
            return Err("Linked file is outside the current workspace.".to_string());
        }
        drop(inner);

        system_open_path(&target)?;
        Ok(path_to_string(&target))
    }

    fn reveal_path(&self, path: String) -> Result<String, String> {
        let canonical = fs::canonicalize(&path)
            .map_err(|err| format!("Unable to resolve {}: {err}", path.trim()))?;
        let inner = self.lock()?;
        if !is_path_allowed_locked(&inner, &canonical) {
            return Err("Path is outside the current workspace.".to_string());
        }
        drop(inner);

        system_reveal_path(&canonical)?;
        Ok(path_to_string(&canonical))
    }

    fn export_pdf(
        &self,
        path: String,
        output_path: String,
        options: Option<PdfExportOptions>,
    ) -> Result<String, String> {
        let source_path = self.known_file_path(&path)?;
        let source_display_path = path_to_string(&source_path);
        let markdown = fs::read_to_string(&source_path)
            .map_err(|err| format!("Unable to read {}: {err}", source_display_path))?;
        let output_path = pdf_output_path(&output_path)?;

        if let Some(parent) = output_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("Unable to create {}: {err}", path_to_string(parent)))?;
            }
        }

        let markdown = rewrite_relative_image_paths(&markdown, &source_path);
        let options = options.unwrap_or_default();
        let theme = pdf_theme(options.theme.as_deref())?;
        let config_source = pdf_config_source(options.config_path.as_deref())?;
        let overrides_toml = pdf_overrides_toml(&options)?;
        let style = load_config_strict_with_overrides(
            config_source,
            Some(theme),
            non_empty_str(&overrides_toml),
        )
        .map_err(|err| format!("Invalid PDF export settings: {err}"))?;

        parse_into_file_with_style(markdown, &output_path, style, None)
            .map_err(|err| format!("Unable to export PDF: {err}"))?;

        Ok(path_to_string(&output_path))
    }

    fn clear(&self, app: &AppHandle) -> Result<WorkspaceSnapshot, String> {
        let snapshot = {
            let mut inner = self.lock()?;
            inner.roots.clear();
            inner.files.clear();
            inner.watcher = None;
            inner.rescan_scheduled = false;
            inner.startup_errors.clear();
            inner.warnings.clear();
            inner.version += 1;
            snapshot_locked(&inner)
        };

        self.persist(app)?;
        let _ = app.emit("workspace-updated", &snapshot);
        Ok(snapshot)
    }

    fn snapshot(&self) -> Result<WorkspaceSnapshot, String> {
        let inner = self.lock()?;
        Ok(snapshot_locked(&inner))
    }

    fn startup_errors(&self) -> Result<Vec<String>, String> {
        let inner = self.lock()?;
        Ok(inner.startup_errors.clone())
    }

    fn recent_workspaces(&self) -> Result<Vec<RecentWorkspace>, String> {
        let inner = self.lock()?;
        Ok(inner.recent.clone())
    }

    fn remove_recent(&self, app: &AppHandle, path: String) -> Result<Vec<RecentWorkspace>, String> {
        let recent = {
            let mut inner = self.lock()?;
            inner.recent.retain(|workspace| workspace.path != path);
            inner.recent.clone()
        };

        self.persist(app)?;
        Ok(recent)
    }

    fn record_startup_error(&self, error: String) {
        if let Ok(mut inner) = self.lock() {
            inner.startup_errors.push(error);
        }
    }

    fn persist(&self, app: &AppHandle) -> Result<(), String> {
        let persisted = {
            let inner = self.lock()?;
            persisted_workspace_locked(&inner)
        };
        save_persisted_workspace(app, &persisted)
    }

    fn replace_watcher(&self, app: &AppHandle, inner: &mut WorkspaceInner) -> Result<(), String> {
        inner.watcher = None;

        if inner.roots.is_empty() {
            return Ok(());
        }

        let state = self.clone();
        let app_handle = app.clone();
        // Captured by value: locking state from the notify thread could deadlock
        // with the watcher drop that happens while the state lock is held.
        let roots: Vec<PathBuf> = inner.roots.keys().cloned().collect();
        let ignored = ignored_dirs_locked(inner);
        let mut watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
            if let Ok(event) = event {
                if should_rescan_for_event(&event) && !event_is_ignored(&event, &roots, &ignored) {
                    schedule_rescan(state.clone(), app_handle.clone());
                }
            }
        })
        .map_err(|err| format!("Unable to start file watcher: {err}"))?;

        // One batched call, not one `watch` per root: on macOS every `watch` on a running
        // FSEvents watcher stops and restarts its runloop thread, and notify's `stop` can lose the
        // race against a runloop that has not started yet (CFRunLoopStop is a no-op then), which
        // leaves `join` blocked forever with the state lock held and freezes the app.
        // A root can vanish while mo is running (file deleted or regenerated). That must not
        // abort the rebuild, so a missing root is skipped, and a missing file root falls back to
        // its parent folder so a file that comes back is noticed.
        let mut ops: Vec<notify::PathOp> = Vec::new();
        let mut seen_parents: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
        for root in inner.roots.values() {
            let exists = root.path.exists();
            if root.kind == RootKind::Directory {
                if exists {
                    ops.push(notify::PathOp::watch_recursive(root.path.clone()));
                }
            } else if exists {
                ops.push(notify::PathOp::watch_non_recursive(root.path.clone()));
            } else if let Some(parent) = root.path.parent() {
                if parent.exists() && seen_parents.insert(parent.to_path_buf()) {
                    ops.push(notify::PathOp::watch_non_recursive(parent.to_path_buf()));
                }
            }
        }
        if !ops.is_empty() {
            let _ = watcher.update_paths(ops);
        }

        inner.watcher = Some(watcher);
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, WorkspaceInner>, String> {
        self.inner
            .lock()
            .map_err(|_| "Workspace state lock is poisoned.".to_string())
    }

    fn known_file_path(&self, path: &str) -> Result<PathBuf, String> {
        let canonical = fs::canonicalize(path)
            .map_err(|err| format!("Unable to open {}: {err}", path_to_string(Path::new(path))))?;
        let canonical_path = path_to_string(&canonical);
        let is_known = {
            let inner = self.lock()?;
            inner.files.contains_key(&canonical_path)
        };

        if !is_known {
            return Err("File is not part of the current workspace.".to_string());
        }

        Ok(canonical)
    }

    fn set_saved_settings(&self, ignored: Option<Vec<String>>, named: Vec<NamedWorkspace>) {
        if let Ok(mut inner) = self.lock() {
            inner.ignored_dirs = ignored;
            inner.named_workspaces = named;
        }
    }

    fn get_ignored_dirs(&self) -> Result<Vec<String>, String> {
        Ok(ignored_dirs_locked(&*self.lock()?))
    }

    fn set_ignored_dirs(
        &self,
        app: &AppHandle,
        dirs: Vec<String>,
    ) -> Result<WorkspaceSnapshot, String> {
        let mut cleaned: Vec<String> = Vec::new();
        for dir in dirs {
            let dir = dir.trim().to_string();
            if !dir.is_empty() && !cleaned.contains(&dir) {
                cleaned.push(dir);
            }
        }

        let snapshot = {
            let mut inner = self.lock()?;
            inner.ignored_dirs = Some(cleaned);
            self.replace_watcher(app, &mut inner)?;
            rescan_locked(&mut inner)?
        };

        self.persist(app)?;
        let _ = app.emit("workspace-updated", &snapshot);
        Ok(snapshot)
    }

    fn list_named_workspaces(&self) -> Result<Vec<NamedWorkspace>, String> {
        Ok(self.lock()?.named_workspaces.clone())
    }

    fn save_named_workspace(
        &self,
        app: &AppHandle,
        name: String,
    ) -> Result<Vec<NamedWorkspace>, String> {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err("Enter a name for the workspace.".to_string());
        }

        let list = {
            let mut inner = self.lock()?;
            let roots: Vec<String> = inner.roots.keys().map(|path| path_to_string(path)).collect();
            if roots.is_empty() {
                return Err("Open a folder or file before saving a workspace.".to_string());
            }
            inner.named_workspaces.retain(|saved| saved.name != name);
            inner.named_workspaces.push(NamedWorkspace { name, roots });
            inner.named_workspaces.clone()
        };

        self.persist(app)?;
        Ok(list)
    }

    fn delete_named_workspace(
        &self,
        app: &AppHandle,
        name: String,
    ) -> Result<Vec<NamedWorkspace>, String> {
        let list = {
            let mut inner = self.lock()?;
            inner.named_workspaces.retain(|saved| saved.name != name);
            inner.named_workspaces.clone()
        };

        self.persist(app)?;
        Ok(list)
    }

    fn open_named_workspace(
        &self,
        app: &AppHandle,
        name: String,
    ) -> Result<WorkspaceSnapshot, String> {
        let roots = {
            let inner = self.lock()?;
            inner
                .named_workspaces
                .iter()
                .find(|saved| saved.name == name)
                .map(|saved| saved.roots.clone())
                .ok_or_else(|| format!("No saved workspace named {name}."))?
        };

        let (entries, errors) = partition_root_entries(roots);
        if entries.is_empty() {
            return Err(if errors.is_empty() {
                format!("Workspace {name} has no folders.")
            } else {
                errors.join(" ")
            });
        }
        self.add_entries(app, entries, true)
    }

    fn allowed_path(&self, path: &str) -> Result<PathBuf, String> {
        let canonical = fs::canonicalize(path.trim())
            .map_err(|err| format!("Unable to resolve {}: {err}", path.trim()))?;
        let inner = self.lock()?;
        if !is_path_allowed_locked(&inner, &canonical) {
            return Err("Path is outside the current workspace.".to_string());
        }
        Ok(canonical)
    }

    fn get_link_report(&self, path: String) -> Result<Vec<BrokenLink>, String> {
        link_report_for(&self.allowed_path(&path)?)
    }

    fn get_backlinks(&self, path: String) -> Result<Vec<Backlink>, String> {
        let target = self.allowed_path(&path)?;
        let files: Vec<(PathBuf, String)> = {
            let inner = self.lock()?;
            inner
                .files
                .values()
                .map(|file| (PathBuf::from(&file.path), file.relative_path.clone()))
                .collect()
        };
        Ok(backlinks_for(&target, &files))
    }

    fn open_in_editor(&self, path: String) -> Result<String, String> {
        let canonical = self.allowed_path(&path)?;
        let status = editor_command(&canonical)
            .status()
            .map_err(|err| format!("Unable to open {}: {err}", path_to_string(&canonical)))?;
        if !status.success() {
            return Err(format!(
                "Unable to open {} in an editor.",
                path_to_string(&canonical)
            ));
        }
        Ok(path_to_string(&canonical))
    }
}

fn schedule_rescan(state: WorkspaceState, app: AppHandle) {
    let should_spawn = {
        let mut inner = match state.lock() {
            Ok(inner) => inner,
            Err(err) => {
                let _ = app.emit("workspace-error", err);
                return;
            }
        };

        if inner.rescan_scheduled {
            false
        } else {
            inner.rescan_scheduled = true;
            true
        }
    };

    if !should_spawn {
        return;
    }

    thread::spawn(move || {
        thread::sleep(Duration::from_millis(180));
        let result = {
            let mut inner = match state.lock() {
                Ok(inner) => inner,
                Err(err) => {
                    let _ = app.emit("workspace-error", err);
                    return;
                }
            };
            inner.rescan_scheduled = false;
            rescan_locked(&mut inner)
        };

        match result {
            Ok(snapshot) => {
                let _ = app.emit("workspace-updated", snapshot);
            }
            Err(err) => {
                let _ = app.emit("workspace-error", err);
            }
        }
    });
}

fn should_rescan_for_event(event: &Event) -> bool {
    matches!(
        event.kind,
        EventKind::Any
            | EventKind::Create(_)
            | EventKind::Modify(_)
            | EventKind::Remove(_)
            | EventKind::Other
    )
}

fn ignored_dirs_locked(inner: &WorkspaceInner) -> Vec<String> {
    inner.ignored_dirs.clone().unwrap_or_else(|| {
        DEFAULT_IGNORED_DIRS
            .iter()
            .map(|dir| dir.to_string())
            .collect()
    })
}

fn path_is_ignored(path: &Path, roots: &[PathBuf], ignored: &[String]) -> bool {
    roots
        .iter()
        .find_map(|root| path.strip_prefix(root).ok())
        .is_some_and(|relative| {
            relative.components().any(|part| {
                part.as_os_str()
                    .to_str()
                    .is_some_and(|name| ignored.iter().any(|dir| dir == name))
            })
        })
}

fn event_is_ignored(event: &Event, roots: &[PathBuf], ignored: &[String]) -> bool {
    !event.paths.is_empty()
        && event
            .paths
            .iter()
            .all(|path| path_is_ignored(path, roots, ignored))
}

fn rescan_locked(inner: &mut WorkspaceInner) -> Result<WorkspaceSnapshot, String> {
    let ignored = ignored_dirs_locked(inner);
    let mut files = BTreeMap::new();
    let mut warnings = Vec::new();

    for root in inner.roots.values() {
        scan_root(root, &ignored, &mut files, &mut warnings)?;
    }

    inner.files = files;
    inner.warnings = warnings;
    inner.version += 1;
    Ok(snapshot_locked(inner))
}

fn root_entries_from_paths(paths: Vec<String>) -> Result<Vec<RootEntry>, String> {
    let mut entries = Vec::new();
    for path in paths {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            continue;
        }
        entries.push(root_entry_from_path(trimmed)?);
    }
    Ok(entries)
}

fn partition_root_entries(paths: Vec<String>) -> (Vec<RootEntry>, Vec<String>) {
    let mut entries = Vec::new();
    let mut errors = Vec::new();

    for path in paths {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            continue;
        }

        match root_entry_from_path(trimmed) {
            Ok(entry) => entries.push(entry),
            Err(error) => errors.push(error),
        }
    }

    (entries, errors)
}

fn remember_recent_entries(inner: &mut WorkspaceInner, entries: &[RootEntry]) {
    for entry in entries.iter().rev() {
        let recent = RecentWorkspace {
            path: path_to_string(&entry.path),
            name: entry.name.clone(),
            kind: entry.kind.clone(),
        };
        inner
            .recent
            .retain(|workspace| workspace.path != recent.path);
        inner.recent.insert(0, recent);
    }

    inner.recent = sanitize_recent(std::mem::take(&mut inner.recent));
}

fn sanitize_recent(recent: Vec<RecentWorkspace>) -> Vec<RecentWorkspace> {
    let mut deduped = Vec::new();
    for workspace in recent {
        if workspace.path.trim().is_empty() {
            continue;
        }
        if deduped
            .iter()
            .any(|existing: &RecentWorkspace| existing.path == workspace.path)
        {
            continue;
        }
        deduped.push(workspace);
        if deduped.len() >= 10 {
            break;
        }
    }
    deduped
}

fn persisted_workspace_locked(inner: &WorkspaceInner) -> PersistedWorkspace {
    PersistedWorkspace {
        last_roots: inner
            .roots
            .values()
            .map(|root| path_to_string(&root.path))
            .collect(),
        recent: inner.recent.clone(),
        ignored_dirs: inner.ignored_dirs.clone(),
        named_workspaces: inner.named_workspaces.clone(),
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("workspace.json"))
        .map_err(|err| format!("Unable to resolve app config directory: {err}"))
}

fn load_persisted_workspace(app: &AppHandle) -> Result<PersistedWorkspace, String> {
    let path = settings_path(app)?;
    if !path.exists() {
        return Ok(PersistedWorkspace::default());
    }

    let content = fs::read_to_string(&path)
        .map_err(|err| format!("Unable to read {}: {err}", path_to_string(&path)))?;
    serde_json::from_str(&content)
        .map_err(|err| format!("Unable to parse {}: {err}", path_to_string(&path)))
}

fn save_persisted_workspace(app: &AppHandle, persisted: &PersistedWorkspace) -> Result<(), String> {
    let path = settings_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Unable to create {}: {err}", path_to_string(parent)))?;
    }

    let content = serde_json::to_string_pretty(persisted)
        .map_err(|err| format!("Unable to serialize workspace settings: {err}"))?;
    fs::write(&path, content)
        .map_err(|err| format!("Unable to write {}: {err}", path_to_string(&path)))
}

fn resolve_relative_target(
    from_path: &str,
    href: &str,
) -> Result<(PathBuf, Option<String>), String> {
    let (href_path, anchor) = split_local_href(href);
    if href_path.trim().is_empty() {
        return Err("Link does not include a file path.".to_string());
    }

    let decoded_path = percent_decode_str(href_path.trim())
        .decode_utf8_lossy()
        .to_string();
    let from = fs::canonicalize(from_path)
        .map_err(|err| format!("Unable to resolve source file {}: {err}", from_path))?;
    let joined = if Path::new(&decoded_path).is_absolute() {
        PathBuf::from(decoded_path)
    } else {
        from.parent()
            .unwrap_or_else(|| Path::new(""))
            .join(decoded_path)
    };
    let canonical = fs::canonicalize(&joined).map_err(|err| {
        format!(
            "Unable to resolve linked path {}: {err}",
            path_to_string(&joined)
        )
    })?;

    Ok((canonical, anchor))
}

fn split_local_href(href: &str) -> (&str, Option<String>) {
    let trimmed = href.trim();
    let (without_fragment, anchor) = match trimmed.split_once('#') {
        Some((path, fragment)) => {
            let decoded = percent_decode_str(fragment).decode_utf8_lossy().to_string();
            (
                path,
                if decoded.is_empty() {
                    None
                } else {
                    Some(decoded)
                },
            )
        }
        None => (trimmed, None),
    };
    let path = without_fragment
        .split_once('?')
        .map(|(path, _)| path)
        .unwrap_or(without_fragment);
    (path, anchor)
}

fn is_path_allowed_locked(inner: &WorkspaceInner, path: &Path) -> bool {
    inner.roots.values().any(|root| match root.kind {
        RootKind::Directory => path.starts_with(&root.path),
        RootKind::File => {
            path == root.path
                || root
                    .path
                    .parent()
                    .map(|parent| path.starts_with(parent))
                    .unwrap_or(false)
        }
    })
}

fn relative_asset_from_path(path: &Path) -> Result<Option<RelativeAsset>, String> {
    if !path.is_file() {
        return Ok(None);
    }

    let Some(mime_type) = mime_type_for_asset(path) else {
        return Ok(None);
    };

    let metadata = fs::metadata(path)
        .map_err(|err| format!("Unable to inspect {}: {err}", path_to_string(path)))?;
    if metadata.len() > 25 * 1024 * 1024 {
        return Err(format!("{} is too large to inline.", path_to_string(path)));
    }

    let bytes =
        fs::read(path).map_err(|err| format!("Unable to read {}: {err}", path_to_string(path)))?;
    let encoded = BASE64.encode(bytes);
    Ok(Some(RelativeAsset {
        path: path_to_string(path),
        mime_type: mime_type.to_string(),
        data_url: format!("data:{mime_type};base64,{encoded}"),
    }))
}

fn pdf_output_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Choose where to save the PDF.".to_string());
    }

    let mut output_path = PathBuf::from(trimmed);
    let has_pdf_extension = output_path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);

    if !has_pdf_extension {
        output_path.set_extension("pdf");
    }

    Ok(output_path)
}

fn pdf_config_source(config_path: Option<&str>) -> Result<ConfigSource<'_>, String> {
    let Some(path) = config_path.map(str::trim).filter(|path| !path.is_empty()) else {
        return Ok(ConfigSource::Default);
    };

    let path_buf = PathBuf::from(path);
    if !path_buf.is_file() {
        return Err(format!("PDF config {} does not exist.", path));
    }

    Ok(ConfigSource::File(path))
}

fn pdf_theme(theme: Option<&str>) -> Result<&'static str, String> {
    match theme
        .unwrap_or("github")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "default" => Ok("default"),
        "github" => Ok("github"),
        "academic" => Ok("academic"),
        "minimal" => Ok("minimal"),
        "compact" => Ok("compact"),
        "modern" => Ok("modern"),
        other => Err(format!("Unknown PDF theme: {other}")),
    }
}

fn pdf_page_size(page_size: Option<&str>) -> Result<Option<&'static str>, String> {
    match page_size.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(None),
        Some(value) => match value.to_ascii_lowercase().as_str() {
            "letter" => Ok(Some("Letter")),
            "a4" => Ok(Some("A4")),
            "legal" => Ok(Some("Legal")),
            "a3" => Ok(Some("A3")),
            "a5" => Ok(Some("A5")),
            other => Err(format!("Unknown PDF page size: {other}")),
        },
    }
}

fn pdf_orientation(orientation: Option<&str>) -> Result<Option<&'static str>, String> {
    match orientation.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(None),
        Some(value) => match value.to_ascii_lowercase().as_str() {
            "portrait" => Ok(Some("portrait")),
            "landscape" => Ok(Some("landscape")),
            other => Err(format!("Unknown PDF orientation: {other}")),
        },
    }
}

fn pdf_export_number(
    value: Option<f32>,
    name: &str,
    min: f32,
    max: f32,
) -> Result<Option<f32>, String> {
    let Some(value) = value else {
        return Ok(None);
    };

    if !value.is_finite() || value < min || value > max {
        return Err(format!("{name} must be between {min} and {max}."));
    }

    Ok(Some(value))
}

fn pdf_overrides_toml(options: &PdfExportOptions) -> Result<String, String> {
    let mut sections = Vec::new();
    let mut page_lines = Vec::new();

    if let Some(page_size) = pdf_page_size(options.page_size.as_deref())? {
        page_lines.push(format!("size = \"{page_size}\""));
    }
    if let Some(orientation) = pdf_orientation(options.orientation.as_deref())? {
        page_lines.push(format!("orientation = \"{orientation}\""));
    }
    if let Some(margin_mm) = pdf_export_number(options.margin_mm, "PDF margin", 2.0, 80.0)? {
        page_lines.push(format!("margins = {margin_mm:.2}"));
    }
    if !page_lines.is_empty() {
        sections.push(format!("[page]\n{}", page_lines.join("\n")));
    }

    if let Some(font_size_pt) = pdf_export_number(options.font_size_pt, "PDF font size", 6.0, 36.0)?
    {
        sections.push(format!("[defaults]\nfont_size_pt = {font_size_pt:.2}"));
    }

    if let Some(toc_enabled) = options.toc_enabled {
        sections.push(format!("[toc]\nenabled = {toc_enabled}"));
    }

    if let Some(raw) = options
        .overrides_toml
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        sections.push(raw.to_string());
    }

    Ok(sections.join("\n\n"))
}

fn non_empty_str(value: &str) -> Option<&str> {
    if value.trim().is_empty() {
        None
    } else {
        Some(value)
    }
}

fn rewrite_relative_image_paths(markdown: &str, source_path: &Path) -> String {
    let Some(base_dir) = source_path.parent() else {
        return markdown.to_string();
    };

    let mut rewritten = String::with_capacity(markdown.len());
    let mut cursor = 0;

    while let Some(offset) = markdown[cursor..].find("![") {
        let image_start = cursor + offset;
        let alt_start = image_start + 2;
        let Some(alt_end) = find_matching_image_alt_end(markdown, alt_start) else {
            rewritten.push_str(&markdown[cursor..alt_start]);
            cursor = alt_start;
            continue;
        };

        let link_open = alt_end + 1;
        if markdown.as_bytes().get(link_open) != Some(&b'(') {
            rewritten.push_str(&markdown[cursor..link_open]);
            cursor = link_open;
            continue;
        }

        let destination_start = link_open + 1;
        let Some(link_close) = find_matching_link_paren(markdown, destination_start) else {
            rewritten.push_str(&markdown[cursor..destination_start]);
            cursor = destination_start;
            continue;
        };

        let destination = &markdown[destination_start..link_close];
        rewritten.push_str(&markdown[cursor..destination_start]);
        rewritten.push_str(&rewrite_image_destination(destination, base_dir));
        cursor = link_close;
    }

    rewritten.push_str(&markdown[cursor..]);
    rewritten
}

fn find_matching_image_alt_end(markdown: &str, start: usize) -> Option<usize> {
    let bytes = markdown.as_bytes();
    let mut depth = 1usize;
    let mut index = start;

    while index < bytes.len() {
        match bytes[index] {
            b'\\' => {
                index += if index + 1 < bytes.len() { 2 } else { 1 };
            }
            b'[' => {
                depth += 1;
                index += 1;
            }
            b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(index);
                }
                index += 1;
            }
            _ => index += 1,
        }
    }

    None
}

fn find_matching_link_paren(markdown: &str, start: usize) -> Option<usize> {
    let bytes = markdown.as_bytes();
    let mut index = start;
    let mut depth = 0usize;
    let mut angle_destination = false;
    let mut quote: Option<u8> = None;

    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'\\' {
            index += if index + 1 < bytes.len() { 2 } else { 1 };
            continue;
        }

        if angle_destination {
            if byte == b'>' {
                angle_destination = false;
            } else if byte == b'\n' {
                return None;
            }
            index += 1;
            continue;
        }

        if let Some(quote_byte) = quote {
            if byte == quote_byte {
                quote = None;
            } else if byte == b'\n' {
                return None;
            }
            index += 1;
            continue;
        }

        match byte {
            b'<' => {
                angle_destination = true;
                index += 1;
            }
            b'"' | b'\'' => {
                quote = Some(byte);
                index += 1;
            }
            b'(' => {
                depth += 1;
                index += 1;
            }
            b')' => {
                if depth == 0 {
                    return Some(index);
                }
                depth -= 1;
                index += 1;
            }
            _ => index += 1,
        }
    }

    None
}

fn rewrite_image_destination(destination: &str, base_dir: &Path) -> String {
    let Some((prefix, path, suffix)) = split_link_destination(destination) else {
        return destination.to_string();
    };

    if !should_rewrite_image_destination(path) {
        return destination.to_string();
    }

    let decoded_path = percent_decode_str(path).decode_utf8_lossy().to_string();
    let Ok(canonical) = fs::canonicalize(base_dir.join(decoded_path)) else {
        return destination.to_string();
    };

    format!(
        "{}{}{}",
        prefix,
        markdown_angle_destination(&canonical),
        suffix
    )
}

fn split_link_destination(destination: &str) -> Option<(&str, &str, &str)> {
    let bytes = destination.as_bytes();
    let mut index = 0usize;

    while index < bytes.len() && matches!(bytes[index], b' ' | b'\t' | b'\n') {
        index += 1;
    }

    if index >= bytes.len() {
        return None;
    }

    let prefix = &destination[..index];
    if bytes[index] == b'<' {
        let path_start = index + 1;
        let mut cursor = path_start;
        while cursor < bytes.len() {
            match bytes[cursor] {
                b'\\' => cursor += if cursor + 1 < bytes.len() { 2 } else { 1 },
                b'>' => {
                    return Some((
                        prefix,
                        &destination[path_start..cursor],
                        &destination[cursor + 1..],
                    ))
                }
                b'\n' => return None,
                _ => cursor += 1,
            }
        }
        return None;
    }

    let path_start = index;
    let mut cursor = path_start;
    let mut depth = 0usize;
    while cursor < bytes.len() {
        match bytes[cursor] {
            b'\\' => cursor += if cursor + 1 < bytes.len() { 2 } else { 1 },
            b'(' => {
                depth += 1;
                cursor += 1;
            }
            b')' if depth > 0 => {
                depth -= 1;
                cursor += 1;
            }
            b' ' | b'\t' | b'\n' if depth == 0 => break,
            _ => cursor += 1,
        }
    }

    if cursor == path_start {
        None
    } else {
        Some((
            prefix,
            &destination[path_start..cursor],
            &destination[cursor..],
        ))
    }
}

fn should_rewrite_image_destination(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') || Path::new(trimmed).is_absolute() {
        return false;
    }

    let lowercase = trimmed.to_ascii_lowercase();
    !(lowercase.starts_with("http://")
        || lowercase.starts_with("https://")
        || lowercase.starts_with("data:")
        || lowercase.starts_with("file:")
        || lowercase.starts_with("mailto:"))
}

fn markdown_angle_destination(path: &Path) -> String {
    let mut destination = String::from("<");
    for character in path_to_string(path).chars() {
        match character {
            '\\' | '<' | '>' => {
                destination.push('\\');
                destination.push(character);
            }
            '\n' | '\r' => destination.push(' '),
            _ => destination.push(character),
        }
    }
    destination.push('>');
    destination
}

fn system_open_path(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err(format!("{} does not exist.", path_to_string(path)));
    }

    let status = open_command(path)
        .status()
        .map_err(|err| format!("Unable to open {}: {err}", path_to_string(path)))?;

    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "Unable to open {} with the system default app.",
            path_to_string(path)
        ))
    }
}

fn system_reveal_path(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err(format!("{} does not exist.", path_to_string(path)));
    }

    let status = reveal_command(path)
        .status()
        .map_err(|err| format!("Unable to reveal {}: {err}", path_to_string(path)))?;

    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "Unable to reveal {} with the system file manager.",
            path_to_string(path)
        ))
    }
}

fn open_command(path: &Path) -> Command {
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("open");
        command.arg(path);
        command
    }

    #[cfg(target_os = "windows")]
    {
        let mut command = Command::new("cmd");
        command.args(["/C", "start", ""]).arg(path);
        command
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut command = Command::new("xdg-open");
        command.arg(path);
        command
    }
}

fn editor_command(path: &Path) -> Command {
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("open");
        command.arg("-t").arg(path);
        command
    }

    #[cfg(target_os = "windows")]
    {
        let mut command = Command::new("notepad");
        command.arg(path);
        command
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut command = Command::new("xdg-open");
        command.arg(path);
        command
    }
}

fn read_text_capped(path: &Path) -> Result<String, String> {
    let len = fs::metadata(path)
        .map_err(|err| format!("Unable to read {}: {err}", path_to_string(path)))?
        .len();
    if len > MAX_FILE_BYTES {
        return Err(format!(
            "{} is larger than 20 MB.",
            path_to_string(path)
        ));
    }
    fs::read_to_string(path).map_err(|err| format!("Unable to read {}: {err}", path_to_string(path)))
}

struct MdLink {
    line: u32,
    href: String,
    image: bool,
}

fn is_fence(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with("```") || trimmed.starts_with("~~~")
}

fn is_external_href(href: &str) -> bool {
    if href.starts_with("//") {
        return true;
    }
    match href.split_once(':') {
        Some((scheme, _)) => {
            scheme.len() >= 2
                && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
        }
        None => false,
    }
}

// ponytail: line-based inline-link scan (no reference-style links, no multi-line
// links); swap for a real markdown parser if misses matter.
fn extract_links(markdown: &str) -> Vec<MdLink> {
    let mut links = Vec::new();
    let mut in_fence = false;

    for (index, line) in markdown.lines().enumerate() {
        if is_fence(line) {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }

        let mut in_code = false;
        let cleaned: String = line
            .chars()
            .map(|c| {
                if c == '`' {
                    in_code = !in_code;
                    ' '
                } else if in_code {
                    ' '
                } else {
                    c
                }
            })
            .collect();

        let mut from = 0;
        while let Some(found) = cleaned[from..].find("](") {
            let close_bracket = from + found;
            let start = close_bracket + 2;
            let mut depth = 0;
            let mut end = None;
            for (offset, c) in cleaned[start..].char_indices() {
                match c {
                    '(' => depth += 1,
                    ')' if depth == 0 => {
                        end = Some(start + offset);
                        break;
                    }
                    ')' => depth -= 1,
                    _ => {}
                }
            }
            let Some(end) = end else { break };

            let raw = cleaned[start..end].trim();
            let href = match raw.strip_prefix('<') {
                Some(rest) => rest.split('>').next().unwrap_or("").to_string(),
                None => raw.split_whitespace().next().unwrap_or("").to_string(),
            };
            let image = cleaned[..close_bracket]
                .rfind('[')
                .is_some_and(|open| open > 0 && cleaned.as_bytes()[open - 1] == b'!');
            if !href.is_empty() {
                links.push(MdLink {
                    line: (index + 1) as u32,
                    href,
                    image,
                });
            }
            from = end + 1;
        }
    }

    links
}

fn github_slug(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_'))
        .map(|c| if c == ' ' { '-' } else { c })
        .collect()
}

fn heading_slugs(markdown: &str) -> HashSet<String> {
    let mut slugs = HashSet::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut in_fence = false;

    for line in markdown.lines() {
        if is_fence(line) {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }

        let trimmed = line.trim_start();
        let hashes = trimmed.chars().take_while(|c| *c == '#').count();
        if !(1..=6).contains(&hashes) {
            continue;
        }
        let rest = &trimmed[hashes..];
        if !rest.is_empty() && !rest.starts_with(' ') {
            continue;
        }

        let base = github_slug(rest.trim().trim_end_matches('#').trim());
        let count = seen.entry(base.clone()).or_insert(0);
        let slug = if *count == 0 {
            base
        } else {
            format!("{base}-{count}")
        };
        *count += 1;
        slugs.insert(slug);
    }

    slugs
}

fn link_report_for(path: &Path) -> Result<Vec<BrokenLink>, String> {
    let markdown = read_text_capped(path)?;
    let dir = path.parent().unwrap_or_else(|| Path::new(""));
    let mut slug_cache: HashMap<PathBuf, HashSet<String>> = HashMap::new();
    let mut broken = Vec::new();

    for link in extract_links(&markdown) {
        if is_external_href(&link.href) {
            continue;
        }
        let (href_path, anchor) = split_local_href(&link.href);
        let href_path = href_path.trim();
        if href_path.is_empty() && anchor.is_none() {
            continue;
        }

        let target = if href_path.is_empty() {
            path.to_path_buf()
        } else {
            dir.join(percent_decode_str(href_path).decode_utf8_lossy().as_ref())
        };

        let mut report = |kind| {
            broken.push(BrokenLink {
                line: link.line,
                href: link.href.clone(),
                kind,
            })
        };

        if !target.exists() {
            report(if link.image {
                BrokenLinkKind::Image
            } else {
                BrokenLinkKind::File
            });
            continue;
        }

        if let Some(anchor) = anchor {
            if !link.image && is_markdown_file(&target) {
                let slugs = slug_cache.entry(target.clone()).or_insert_with(|| {
                    read_text_capped(&target)
                        .map(|text| heading_slugs(&text))
                        .unwrap_or_default()
                });
                if !slugs.contains(&anchor.to_lowercase()) {
                    report(BrokenLinkKind::Anchor);
                }
            }
        }
    }

    Ok(broken)
}

fn backlinks_for(target: &Path, files: &[(PathBuf, String)]) -> Vec<Backlink> {
    let mut backlinks = Vec::new();

    for (path, relative_path) in files {
        if path == target {
            continue;
        }
        let Ok(markdown) = read_text_capped(path) else {
            continue;
        };
        let dir = path.parent().unwrap_or_else(|| Path::new(""));
        let lines: Vec<&str> = markdown.lines().collect();

        for link in extract_links(&markdown) {
            if is_external_href(&link.href) {
                continue;
            }
            let (href_path, _) = split_local_href(&link.href);
            let href_path = href_path.trim();
            if href_path.is_empty() {
                continue;
            }
            let joined = dir.join(percent_decode_str(href_path).decode_utf8_lossy().as_ref());
            if fs::canonicalize(&joined).ok().as_deref() == Some(target) {
                let text = lines
                    .get(link.line as usize - 1)
                    .map(|line| line.trim().chars().take(200).collect())
                    .unwrap_or_default();
                backlinks.push(Backlink {
                    path: path_to_string(path),
                    relative_path: relative_path.clone(),
                    line: link.line,
                    text,
                });
            }
        }
    }

    backlinks
}

fn reveal_command(path: &Path) -> Command {
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("open");
        command.args(["-R"]).arg(path);
        command
    }

    #[cfg(target_os = "windows")]
    {
        let mut command = Command::new("explorer");
        command.arg(format!("/select,{}", path_to_string(path)));
        command
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if path.is_dir() {
            path.to_path_buf()
        } else {
            path.parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| path.to_path_buf())
        };
        let mut command = Command::new("xdg-open");
        command.arg(target);
        command
    }
}

fn mime_type_for_asset(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("apng") => Some("image/apng"),
        Some("avif") => Some("image/avif"),
        Some("bmp") => Some("image/bmp"),
        Some("gif") => Some("image/gif"),
        Some("ico") => Some("image/x-icon"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("png") => Some("image/png"),
        Some("svg") => Some("image/svg+xml"),
        Some("webp") => Some("image/webp"),
        _ => None,
    }
}

fn scan_root(
    root: &RootEntry,
    ignored: &[String],
    files: &mut BTreeMap<String, MarkdownFile>,
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    match root.kind {
        RootKind::File => {
            if root.path.exists() && is_markdown_file(&root.path) {
                let file = markdown_file_from_path(root, &root.path)?;
                files.insert(file.path.clone(), file);
            }
        }
        RootKind::Directory => {
            if !root.path.exists() {
                return Ok(());
            }

            let mut skipped = 0usize;
            let mut count = 0usize;
            let entries = WalkDir::new(&root.path)
                .follow_links(false)
                .into_iter()
                .filter_entry(|entry| should_visit_entry(entry, ignored));

            for entry in entries {
                let Ok(entry) = entry else {
                    skipped += 1;
                    continue;
                };
                if !(entry.file_type().is_file() && is_markdown_file(entry.path())) {
                    continue;
                }
                if count >= MAX_FILES_PER_ROOT {
                    warnings.push(format!(
                        "Stopped scanning {} at {MAX_FILES_PER_ROOT} files",
                        path_to_string(&root.path)
                    ));
                    break;
                }
                match markdown_file_from_path(root, entry.path()) {
                    Ok(file) => {
                        files.insert(file.path.clone(), file);
                        count += 1;
                    }
                    Err(_) => skipped += 1,
                }
            }

            if skipped > 0 {
                warnings.push(format!(
                    "Skipped {skipped} unreadable entries under {}",
                    path_to_string(&root.path)
                ));
            }
        }
    }

    Ok(())
}

fn snapshot_locked(inner: &WorkspaceInner) -> WorkspaceSnapshot {
    let mut roots: Vec<_> = inner
        .roots
        .values()
        .map(|root| WorkspaceRoot {
            path: path_to_string(&root.path),
            name: root.name.clone(),
            kind: root.kind.clone(),
        })
        .collect();
    roots.sort_by(|left, right| left.name.cmp(&right.name).then(left.path.cmp(&right.path)));

    let mut files: Vec<_> = inner.files.values().cloned().collect();
    files.sort_by(|left, right| {
        left.root_path
            .cmp(&right.root_path)
            .then(left.relative_path.cmp(&right.relative_path))
    });

    let total_bytes = files.iter().map(|file| file.size).sum();

    WorkspaceSnapshot {
        roots,
        stats: WorkspaceStats {
            root_count: inner.roots.len(),
            file_count: files.len(),
            total_bytes,
        },
        files,
        version: inner.version,
        warnings: inner.warnings.clone(),
    }
}

fn root_entry_from_path(path: &str) -> Result<RootEntry, String> {
    let path = PathBuf::from(path);
    let canonical = fs::canonicalize(&path)
        .map_err(|err| format!("Unable to open {}: {err}", path_to_string(&path)))?;
    let metadata = fs::metadata(&canonical)
        .map_err(|err| format!("Unable to read {}: {err}", path_to_string(&canonical)))?;

    if metadata.is_dir() {
        return Ok(RootEntry {
            name: file_name(&canonical),
            path: canonical,
            kind: RootKind::Directory,
        });
    }

    if metadata.is_file() && is_markdown_file(&canonical) {
        return Ok(RootEntry {
            name: file_name(&canonical),
            path: canonical,
            kind: RootKind::File,
        });
    }

    Err(format!(
        "{} is not a Markdown file or folder.",
        path_to_string(&canonical)
    ))
}

fn markdown_file_from_path(root: &RootEntry, path: &Path) -> Result<MarkdownFile, String> {
    let metadata = fs::metadata(path)
        .map_err(|err| format!("Unable to read {}: {err}", path_to_string(path)))?;
    let display_path = path_to_string(path);
    let relative_path = match root.kind {
        RootKind::File => file_name(path),
        RootKind::Directory => path
            .strip_prefix(&root.path)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/"),
    };

    Ok(MarkdownFile {
        id: display_path.clone(),
        path: display_path,
        root_path: path_to_string(&root.path),
        name: file_name(path),
        relative_path,
        size: metadata.len(),
        modified: metadata.modified().ok().and_then(system_time_millis),
    })
}

fn should_visit_entry(entry: &walkdir::DirEntry, ignored: &[String]) -> bool {
    entry.depth() == 0
        || !entry.file_type().is_dir()
        || entry
            .file_name()
            .to_str()
            .is_none_or(|name| !ignored.iter().any(|dir| dir == name))
}

fn is_markdown_file(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase())
            .as_deref(),
        Some("md" | "mdx" | "markdown" | "mdown" | "mkd" | "mkdn")
    )
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| path_to_string(path))
}

fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn system_time_millis(time: SystemTime) -> Option<u64> {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as u64)
}

fn startup_paths_from_args<I>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = String>,
{
    args.into_iter()
        .filter_map(|arg| {
            let trimmed = arg.trim();
            if trimmed.is_empty()
                || trimmed == "--"
                || trimmed.starts_with("-psn_")
                || trimmed.starts_with('-')
            {
                return None;
            }
            Some(trimmed.to_string())
        })
        .collect()
}

fn paths_from_opened_urls(urls: Vec<tauri::Url>) -> Vec<String> {
    urls.into_iter()
        .filter_map(|url| {
            if url.scheme() != "file" {
                return None;
            }
            url.to_file_path().ok().map(|path| path_to_string(&path))
        })
        .collect()
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn add_paths(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    paths: Vec<String>,
) -> Result<WorkspaceSnapshot, String> {
    state.add_paths(&app, paths)
}

#[tauri::command]
fn clear_workspace(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
) -> Result<WorkspaceSnapshot, String> {
    state.clear(&app)
}

#[tauri::command]
fn get_snapshot(state: State<'_, WorkspaceState>) -> Result<WorkspaceSnapshot, String> {
    state.snapshot()
}

#[tauri::command]
fn get_startup_errors(state: State<'_, WorkspaceState>) -> Result<Vec<String>, String> {
    state.startup_errors()
}

#[tauri::command]
fn get_recent_workspaces(state: State<'_, WorkspaceState>) -> Result<Vec<RecentWorkspace>, String> {
    state.recent_workspaces()
}

#[tauri::command]
fn open_recent_workspace(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    path: String,
) -> Result<WorkspaceSnapshot, String> {
    state.open_recent(&app, path)
}

#[tauri::command]
fn open_relative_markdown_link(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    from_path: String,
    href: String,
) -> Result<RelativeMarkdownOpen, String> {
    state.open_relative_markdown(&app, from_path, href)
}

#[tauri::command]
fn read_relative_asset(
    state: State<'_, WorkspaceState>,
    from_path: String,
    href: String,
) -> Result<Option<RelativeAsset>, String> {
    state.read_relative_asset(from_path, href)
}

#[tauri::command]
fn open_relative_file(
    state: State<'_, WorkspaceState>,
    from_path: String,
    href: String,
) -> Result<String, String> {
    state.open_relative_file(from_path, href)
}

#[tauri::command]
fn remove_recent_workspace(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    path: String,
) -> Result<Vec<RecentWorkspace>, String> {
    state.remove_recent(&app, path)
}

#[tauri::command]
fn remove_workspace_root(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    path: String,
) -> Result<WorkspaceSnapshot, String> {
    state.remove_root(&app, path)
}

#[tauri::command]
fn reveal_path(state: State<'_, WorkspaceState>, path: String) -> Result<String, String> {
    state.reveal_path(path)
}

#[tauri::command]
fn export_pdf(
    state: State<'_, WorkspaceState>,
    path: String,
    output_path: String,
    options: Option<PdfExportOptions>,
) -> Result<String, String> {
    state.export_pdf(path, output_path, options)
}

#[tauri::command]
fn read_file(state: State<'_, WorkspaceState>, path: String) -> Result<String, String> {
    let canonical = state.known_file_path(&path)?;
    read_text_capped(&canonical)
}

#[tauri::command]
fn get_ignored_dirs(state: State<'_, WorkspaceState>) -> Result<Vec<String>, String> {
    state.get_ignored_dirs()
}

#[tauri::command]
fn set_ignored_dirs(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    dirs: Vec<String>,
) -> Result<WorkspaceSnapshot, String> {
    state.set_ignored_dirs(&app, dirs)
}

#[tauri::command]
fn list_named_workspaces(state: State<'_, WorkspaceState>) -> Result<Vec<NamedWorkspace>, String> {
    state.list_named_workspaces()
}

#[tauri::command]
fn save_named_workspace(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    name: String,
) -> Result<Vec<NamedWorkspace>, String> {
    state.save_named_workspace(&app, name)
}

#[tauri::command]
fn open_named_workspace(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    name: String,
) -> Result<WorkspaceSnapshot, String> {
    state.open_named_workspace(&app, name)
}

#[tauri::command]
fn delete_named_workspace(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    name: String,
) -> Result<Vec<NamedWorkspace>, String> {
    state.delete_named_workspace(&app, name)
}

#[tauri::command]
fn get_link_report(
    state: State<'_, WorkspaceState>,
    path: String,
) -> Result<Vec<BrokenLink>, String> {
    state.get_link_report(path)
}

#[tauri::command]
fn get_backlinks(state: State<'_, WorkspaceState>, path: String) -> Result<Vec<Backlink>, String> {
    state.get_backlinks(path)
}

#[tauri::command]
fn open_in_editor(state: State<'_, WorkspaceState>, path: String) -> Result<String, String> {
    state.open_in_editor(path)
}

const MARKDOWN_EXTENSIONS: [&str; 6] = ["md", "markdown", "mdx", "mdown", "mkd", "mkdn"];

#[cfg(target_os = "macos")]
mod launch_services {
    use std::ffi::{c_char, c_void, CString};

    type CFTypeRef = *const c_void;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_LS_ROLES_ALL: u32 = 0xFFFF_FFFF;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(alloc: CFTypeRef, c_str: *const c_char, encoding: u32) -> CFTypeRef;
        fn CFStringGetCString(s: CFTypeRef, buf: *mut c_char, size: isize, encoding: u32) -> bool;
        fn CFRelease(cf: CFTypeRef);
    }

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn UTTypeCreatePreferredIdentifierForTag(tag_class: CFTypeRef, tag: CFTypeRef, conforming: CFTypeRef) -> CFTypeRef;
        fn LSSetDefaultRoleHandlerForContentType(content_type: CFTypeRef, roles: u32, handler: CFTypeRef) -> i32;
        fn LSCopyDefaultRoleHandlerForContentType(content_type: CFTypeRef, roles: u32) -> CFTypeRef;
    }

    fn cf(value: &str) -> Option<CFTypeRef> {
        let c = CString::new(value).ok()?;
        let s = unsafe { CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), K_CF_STRING_ENCODING_UTF8) };
        (!s.is_null()).then_some(s)
    }

    fn to_string(s: CFTypeRef) -> Option<String> {
        let mut buf = [0 as c_char; 512];
        let ok = unsafe { CFStringGetCString(s, buf.as_mut_ptr(), buf.len() as isize, K_CF_STRING_ENCODING_UTF8) };
        ok.then(|| unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned())
    }

    /// UTI LaunchServices assigns to a filename extension (a `dyn.*` id when none is declared).
    pub fn uti_for_extension(extension: &str) -> Option<String> {
        let class = cf("public.filename-extension")?;
        let tag = cf(extension)?;
        let uti = unsafe { UTTypeCreatePreferredIdentifierForTag(class, tag, std::ptr::null()) };
        unsafe {
            CFRelease(class);
            CFRelease(tag);
        }
        if uti.is_null() {
            return None;
        }
        let out = to_string(uti);
        unsafe { CFRelease(uti) };
        out
    }

    /// Sets `bundle_id` as handler for all roles of `uti`; Err carries the OSStatus.
    pub fn set_default_handler(uti: &str, bundle_id: &str) -> Result<(), i32> {
        let (Some(uti_cf), Some(id_cf)) = (cf(uti), cf(bundle_id)) else {
            return Err(-1);
        };
        let status = unsafe { LSSetDefaultRoleHandlerForContentType(uti_cf, K_LS_ROLES_ALL, id_cf) };
        unsafe {
            CFRelease(uti_cf);
            CFRelease(id_cf);
        }
        if status == 0 { Ok(()) } else { Err(status) }
    }

    pub fn default_handler(uti: &str) -> Option<String> {
        let uti_cf = cf(uti)?;
        let handler = unsafe { LSCopyDefaultRoleHandlerForContentType(uti_cf, K_LS_ROLES_ALL) };
        unsafe { CFRelease(uti_cf) };
        if handler.is_null() {
            return None;
        }
        let out = to_string(handler);
        unsafe { CFRelease(handler) };
        out
    }
}

// Uses LaunchServices directly. It only works for an installed bundle, so a `tauri dev`
// binary registers nothing. Extensions with no declared UTI resolve to a `dyn.*` id, which
// LaunchServices refuses (-50); those are skipped, and the declared Markdown UTI is covered.
#[cfg(target_os = "macos")]
#[tauri::command]
fn set_default_markdown_app(app: AppHandle) -> Result<String, String> {
    let identifier = app.config().identifier.clone();
    let mut utis = vec!["net.daringfireball.markdown".to_string()];
    for extension in MARKDOWN_EXTENSIONS {
        if let Some(uti) = launch_services::uti_for_extension(extension) {
            if !utis.contains(&uti) {
                utis.push(uti);
            }
        }
    }

    let mut applied = Vec::new();
    let mut skipped = Vec::new();
    for uti in &utis {
        match launch_services::set_default_handler(uti, &identifier) {
            Ok(()) => applied.push(uti.clone()),
            Err(status) => skipped.push(format!("{uti} ({status})")),
        }
    }
    if applied.is_empty() {
        return Err(format!(
            "LaunchServices refused every Markdown type: {}. In Finder use Get Info > Open with > mdlectern > Change All.",
            skipped.join(", ")
        ));
    }

    // LaunchServices can accept the call without it taking effect, so read it back.
    let confirmed = applied
        .iter()
        .any(|uti| launch_services::default_handler(uti).is_some_and(|h| h.eq_ignore_ascii_case(&identifier)));
    if !confirmed {
        return Err(
            "LaunchServices accepted the request but the default did not change. Run the installed mdlectern.app (not tauri dev), or use Finder > Get Info > Open with > mdlectern > Change All."
                .to_string(),
        );
    }
    let mut message = format!("mdlectern ({identifier}) is now the default app for Markdown files.");
    if !skipped.is_empty() {
        message.push_str(&format!(" Skipped types macOS does not recognise: {}.", skipped.join(", ")));
    }
    Ok(message)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn set_default_markdown_app(_app: AppHandle) -> Result<String, String> {
    Err("Setting the default app is only supported on macOS.".to_string())
}

#[tauri::command]
fn search_workspace(
    state: State<'_, WorkspaceState>,
    query: String,
) -> Result<Vec<SearchResult>, String> {
    let terms = search_terms(&query);
    if terms.is_empty() {
        return Ok(Vec::new());
    }

    let files = {
        let inner = state.lock()?;
        inner.files.values().cloned().collect::<Vec<_>>()
    };

    let mut results = Vec::new();
    for file in files {
        let relative_path = file.relative_path.to_ascii_lowercase();
        let name = file.name.to_ascii_lowercase();
        if matches_search_terms(&relative_path, &terms) || matches_search_terms(&name, &terms) {
            results.push(SearchResult {
                path: file.path.clone(),
                relative_path: file.relative_path.clone(),
                line_number: 0,
                line: file.path.clone(),
                kind: SearchMatchKind::Path,
                score: 120 + exact_phrase_bonus(&relative_path, &terms),
            });
        }

        let Ok(content) = fs::read_to_string(&file.path) else {
            continue;
        };

        for (index, line) in content.lines().enumerate() {
            let lower_line = line.to_ascii_lowercase();
            if matches_search_terms(&lower_line, &terms) {
                let trimmed = line.trim().to_string();
                let is_heading = trimmed.starts_with('#');
                results.push(SearchResult {
                    path: file.path.clone(),
                    relative_path: file.relative_path.clone(),
                    line_number: index + 1,
                    line: trimmed,
                    kind: if is_heading {
                        SearchMatchKind::Heading
                    } else {
                        SearchMatchKind::Content
                    },
                    score: if is_heading { 90 } else { 50 }
                        + exact_phrase_bonus(&lower_line, &terms),
                });
            }
        }
    }

    results.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then(left.relative_path.cmp(&right.relative_path))
            .then(left.line_number.cmp(&right.line_number))
    });
    results.truncate(200);
    Ok(results)
}

fn search_terms(query: &str) -> Vec<String> {
    query
        .split_whitespace()
        .map(|term| term.trim().to_ascii_lowercase())
        .filter(|term| !term.is_empty())
        .collect()
}

fn matches_search_terms(haystack: &str, terms: &[String]) -> bool {
    terms.iter().all(|term| haystack.contains(term))
}

fn exact_phrase_bonus(haystack: &str, terms: &[String]) -> u32 {
    if terms.is_empty() {
        return 0;
    }
    let phrase = terms.join(" ");
    if haystack.contains(&phrase) {
        20
    } else {
        0
    }
}

pub fn run() {
    let startup_paths = startup_paths_from_args(std::env::args().skip(1));

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(WorkspaceState::default())
        .setup(move |app| {
            let state = app.state::<WorkspaceState>();
            let persisted = match load_persisted_workspace(app.handle()) {
                Ok(persisted) => persisted,
                Err(error) => {
                    state.record_startup_error(error);
                    PersistedWorkspace::default()
                }
            };

            state.set_saved_settings(persisted.ignored_dirs.clone(), persisted.named_workspaces.clone());

            if !startup_paths.is_empty() {
                if let Err(error) = state.set_recent_workspaces(persisted.recent) {
                    state.record_startup_error(error);
                }
                if let Err(error) = state.add_startup_paths(app.handle(), startup_paths.clone()) {
                    state.record_startup_error(error);
                }
            } else if let Err(error) = state.restore_persisted_workspace(app.handle(), persisted) {
                state.record_startup_error(error);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            add_paths,
            clear_workspace,
            export_pdf,
            get_recent_workspaces,
            get_startup_errors,
            get_snapshot,
            open_recent_workspace,
            open_relative_markdown_link,
            open_relative_file,
            read_file,
            read_relative_asset,
            remove_recent_workspace,
            remove_workspace_root,
            reveal_path,
            search_workspace,
            get_ignored_dirs,
            set_ignored_dirs,
            list_named_workspaces,
            save_named_workspace,
            open_named_workspace,
            delete_named_workspace,
            get_link_report,
            get_backlinks,
            open_in_editor,
            set_default_markdown_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building mdlectern app");

    app.run(|app_handle, event| match event {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        tauri::RunEvent::Opened { urls } => {
            let paths = paths_from_opened_urls(urls);
            if paths.is_empty() {
                return;
            }

            let state = app_handle.state::<WorkspaceState>();
            match state.add_paths(app_handle, paths.clone()) {
                Ok(snapshot) => {
                    // Tell the UI which file to show: the opened file itself, else the first file under an opened folder.
                    let wanted: Vec<String> = paths
                        .iter()
                        .map(|p| fs::canonicalize(p).map(|c| path_to_string(&c)).unwrap_or_else(|_| p.clone()))
                        .collect();
                    let target = snapshot
                        .files
                        .iter()
                        .find(|f| wanted.contains(&f.path))
                        .or_else(|| snapshot.files.iter().find(|f| wanted.contains(&f.root_path)));
                    if let Some(file) = target {
                        let _ = app_handle.emit("workspace-open-file", file.path.clone());
                    }
                }
                Err(error) => {
                    let _ = app_handle.emit("workspace-error", error);
                }
            }
            focus_main_window(app_handle);
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            focus_main_window(app_handle);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rescan_picks_up_new_markdown_files() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let root_path = fs::canonicalize(temp_dir.path()).expect("canonical temp dir");
        fs::write(root_path.join("plan.md"), "# Plan").expect("write initial file");

        let root = RootEntry {
            path: root_path.clone(),
            name: "docs".to_string(),
            kind: RootKind::Directory,
        };
        let mut inner = WorkspaceInner::default();
        inner.roots.insert(root_path.clone(), root);

        let snapshot = rescan_locked(&mut inner).expect("initial scan");
        assert_eq!(snapshot.stats.file_count, 1);

        fs::create_dir(root_path.join("nested")).expect("nested dir");
        fs::write(root_path.join("nested").join("new.mdx"), "# New").expect("write new file");
        fs::write(root_path.join("nested").join("notes.txt"), "ignored").expect("write text file");

        let snapshot = rescan_locked(&mut inner).expect("second scan");
        let relative_paths = snapshot
            .files
            .iter()
            .map(|file| file.relative_path.as_str())
            .collect::<Vec<_>>();

        assert_eq!(snapshot.stats.file_count, 2);
        assert!(relative_paths.contains(&"plan.md"));
        assert!(relative_paths.contains(&"nested/new.mdx"));
    }

    #[test]
    fn startup_paths_ignore_process_and_flag_arguments() {
        let paths = startup_paths_from_args(vec![
            "-psn_0_123456".to_string(),
            "--".to_string(),
            "--ignored".to_string(),
            "/Users/demo/docs".to_string(),
            "-x".to_string(),
            "README.md".to_string(),
        ]);

        assert_eq!(paths, vec!["/Users/demo/docs", "README.md"]);
    }

    #[test]
    fn paths_from_opened_urls_keeps_file_urls() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let file_path = temp_dir.path().join("plan.md");
        fs::write(&file_path, "# Plan").expect("write file");

        let file_url = tauri::Url::from_file_path(&file_path).expect("file url");
        let ignored_url = tauri::Url::parse("https://example.com/plan.md").expect("url");
        let paths = paths_from_opened_urls(vec![file_url, ignored_url]);

        assert_eq!(paths, vec![path_to_string(&file_path)]);
    }

    #[test]
    fn search_terms_match_all_terms() {
        let terms = search_terms("auth section");

        assert!(matches_search_terms("section-02-auth.md", terms.as_slice()));
        assert!(!matches_search_terms(
            "section-03-submission.md",
            terms.as_slice()
        ));
    }

    #[test]
    fn partition_root_entries_keeps_valid_paths_and_reports_invalid_paths() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let root_path = fs::canonicalize(temp_dir.path()).expect("canonical temp dir");
        let invalid_path = root_path.join("missing.md");

        let (entries, errors) = partition_root_entries(vec![
            path_to_string(&root_path),
            path_to_string(&invalid_path),
        ]);

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, root_path);
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("missing.md"));
    }

    #[test]
    fn split_local_href_separates_query_and_decodes_anchor() {
        let (path, anchor) = split_local_href("nested/a%20file.md?raw=1#Section%201");

        assert_eq!(path, "nested/a%20file.md");
        assert_eq!(anchor.as_deref(), Some("Section 1"));
    }

    #[test]
    fn resolve_relative_target_decodes_and_resolves_links() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let root_path = fs::canonicalize(temp_dir.path()).expect("canonical temp dir");
        let source_path = root_path.join("index.md");
        let nested_dir = root_path.join("nested dir");
        let target_path = nested_dir.join("linked file.md");

        fs::write(&source_path, "# Index").expect("write source");
        fs::create_dir(&nested_dir).expect("create nested dir");
        fs::write(&target_path, "# Linked").expect("write target");

        let (resolved, anchor) = resolve_relative_target(
            &path_to_string(&source_path),
            "nested%20dir/linked%20file.md?raw=1#Details%201",
        )
        .expect("resolve target");

        assert_eq!(
            resolved,
            fs::canonicalize(&target_path).expect("canonical target")
        );
        assert_eq!(anchor.as_deref(), Some("Details 1"));
    }

    #[test]
    fn is_path_allowed_covers_directory_roots_and_file_root_siblings() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let root_path = fs::canonicalize(temp_dir.path()).expect("canonical temp dir");
        let source_file = root_path.join("single.md");
        let sibling_asset = root_path.join("image.png");
        let nested_dir = root_path.join("nested");
        let nested_file = nested_dir.join("page.md");
        let outside_dir = tempfile::tempdir().expect("outside dir");
        let outside_file = outside_dir.path().join("outside.md");

        fs::write(&source_file, "# Single").expect("write source");
        fs::write(&sibling_asset, "image").expect("write sibling asset");
        fs::create_dir(&nested_dir).expect("create nested dir");
        fs::write(&nested_file, "# Nested").expect("write nested file");
        fs::write(&outside_file, "# Outside").expect("write outside file");

        let mut directory_inner = WorkspaceInner::default();
        directory_inner.roots.insert(
            root_path.clone(),
            RootEntry {
                path: root_path.clone(),
                name: "docs".to_string(),
                kind: RootKind::Directory,
            },
        );

        assert!(is_path_allowed_locked(&directory_inner, &nested_file));
        assert!(!is_path_allowed_locked(&directory_inner, &outside_file));

        let canonical_source = fs::canonicalize(&source_file).expect("canonical source");
        let canonical_sibling = fs::canonicalize(&sibling_asset).expect("canonical sibling");
        let canonical_outside = fs::canonicalize(&outside_file).expect("canonical outside");
        let mut file_inner = WorkspaceInner::default();
        file_inner.roots.insert(
            canonical_source.clone(),
            RootEntry {
                path: canonical_source.clone(),
                name: "single.md".to_string(),
                kind: RootKind::File,
            },
        );

        assert!(is_path_allowed_locked(&file_inner, &canonical_source));
        assert!(is_path_allowed_locked(&file_inner, &canonical_sibling));
        assert!(!is_path_allowed_locked(&file_inner, &canonical_outside));
    }

    #[test]
    fn relative_asset_from_path_returns_data_urls_for_supported_images() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let image_path = temp_dir.path().join("diagram.svg");
        let text_path = temp_dir.path().join("notes.txt");

        fs::write(&image_path, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>").expect("write svg");
        fs::write(&text_path, "notes").expect("write text");

        let asset = relative_asset_from_path(&image_path)
            .expect("read image")
            .expect("asset");

        assert_eq!(asset.path, path_to_string(&image_path));
        assert_eq!(asset.mime_type, "image/svg+xml");
        assert!(asset.data_url.starts_with("data:image/svg+xml;base64,"));
        assert!(relative_asset_from_path(&text_path)
            .expect("read text")
            .is_none());
    }

    #[test]
    fn pdf_output_path_adds_missing_pdf_extension() {
        assert_eq!(
            pdf_output_path("report").expect("path"),
            PathBuf::from("report.pdf")
        );
        assert_eq!(
            pdf_output_path("report.PDF").expect("path"),
            PathBuf::from("report.PDF")
        );
    }

    #[test]
    fn pdf_overrides_toml_maps_ui_settings_to_markdown2pdf_config() {
        let options = PdfExportOptions {
            theme: Some("modern".to_string()),
            page_size: Some("a4".to_string()),
            orientation: Some("landscape".to_string()),
            margin_mm: Some(12.7),
            font_size_pt: Some(11.5),
            toc_enabled: Some(true),
            config_path: None,
            overrides_toml: None,
        };

        assert_eq!(
            pdf_theme(options.theme.as_deref()).expect("theme"),
            "modern"
        );
        let toml = pdf_overrides_toml(&options).expect("overrides");

        assert!(toml.contains("[page]"));
        assert!(toml.contains("size = \"A4\""));
        assert!(toml.contains("orientation = \"landscape\""));
        assert!(toml.contains("margins = 12.70"));
        assert!(toml.contains("[defaults]"));
        assert!(toml.contains("font_size_pt = 11.50"));
        assert!(toml.contains("[toc]"));
        assert!(toml.contains("enabled = true"));
    }

    #[test]
    fn pdf_overrides_reject_invalid_ui_values() {
        assert!(pdf_theme(Some("unknown")).is_err());

        let invalid_margin = PdfExportOptions {
            margin_mm: Some(0.5),
            ..PdfExportOptions::default()
        };
        assert!(pdf_overrides_toml(&invalid_margin).is_err());

        let invalid_font_size = PdfExportOptions {
            font_size_pt: Some(72.0),
            ..PdfExportOptions::default()
        };
        assert!(pdf_overrides_toml(&invalid_font_size).is_err());
    }

    #[test]
    fn rewrite_relative_image_paths_resolves_local_inline_images() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let root_path = fs::canonicalize(temp_dir.path()).expect("canonical temp dir");
        let source_path = root_path.join("guide.md");
        let asset_dir = root_path.join("asset dir");
        let image_path = asset_dir.join("logo image.svg");

        fs::create_dir(&asset_dir).expect("create asset dir");
        fs::write(&source_path, "# Guide").expect("write source");
        fs::write(&image_path, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>").expect("write image");

        let markdown = r#"![Logo](asset%20dir/logo%20image.svg "Logo title")
![External](https://example.com/logo.png)
![Missing](missing.png)
[Link](page.md)
"#;
        let rewritten = rewrite_relative_image_paths(markdown, &source_path);
        let expected_destination =
            markdown_angle_destination(&fs::canonicalize(&image_path).expect("canonical image"));

        assert!(rewritten.contains(&format!("![Logo]({expected_destination} \"Logo title\")")));
        assert!(rewritten.contains("![External](https://example.com/logo.png)"));
        assert!(rewritten.contains("![Missing](missing.png)"));
        assert!(rewritten.contains("[Link](page.md)"));
    }

    #[test]
    fn export_pdf_generates_file_for_known_markdown() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let root_path = fs::canonicalize(temp_dir.path()).expect("canonical temp dir");
        let source_path = root_path.join("guide.md");
        let output_path = root_path.join("guide-export.pdf");
        fs::write(&source_path, "# Guide\n\nPDF body.").expect("write source");

        let state = WorkspaceState::default();
        {
            let mut inner = state.lock().expect("lock");
            inner.roots.insert(
                root_path.clone(),
                RootEntry {
                    path: root_path.clone(),
                    name: "docs".to_string(),
                    kind: RootKind::Directory,
                },
            );
            rescan_locked(&mut inner).expect("scan");
        }

        let exported = state
            .export_pdf(
                path_to_string(&source_path),
                path_to_string(&output_path),
                Some(PdfExportOptions {
                    theme: Some("github".to_string()),
                    page_size: Some("letter".to_string()),
                    orientation: Some("portrait".to_string()),
                    margin_mm: Some(25.4),
                    font_size_pt: Some(10.0),
                    toc_enabled: Some(false),
                    config_path: None,
                    overrides_toml: None,
                }),
            )
            .expect("export pdf");

        assert_eq!(exported, path_to_string(&output_path));
        assert!(fs::metadata(output_path).expect("pdf metadata").len() > 0);
    }

    #[test]
    fn system_open_path_rejects_missing_paths_without_launching() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let missing_path = temp_dir.path().join("missing.pdf");

        let error = system_open_path(&missing_path).expect_err("missing path should fail");

        assert!(error.contains("missing.pdf"));
        assert!(error.contains("does not exist"));
    }

    #[test]
    fn open_command_uses_platform_default_launcher() {
        let command = open_command(Path::new("/tmp/example.pdf"));
        let program = command.get_program().to_string_lossy();

        #[cfg(target_os = "macos")]
        assert_eq!(program, "open");

        #[cfg(target_os = "windows")]
        assert_eq!(program, "cmd");

        #[cfg(all(unix, not(target_os = "macos")))]
        assert_eq!(program, "xdg-open");
    }

    #[test]
    fn remember_recent_entries_dedupes_and_limits_recent_workspaces() {
        let mut inner = WorkspaceInner::default();
        let entries = (0..12)
            .map(|index| RootEntry {
                path: PathBuf::from(format!("/tmp/mo-root-{index}")),
                name: format!("root-{index}"),
                kind: RootKind::Directory,
            })
            .collect::<Vec<_>>();

        remember_recent_entries(&mut inner, &entries);

        assert_eq!(inner.recent.len(), 10);
        assert_eq!(inner.recent[0].name, "root-0");
        assert_eq!(inner.recent[9].name, "root-9");

        remember_recent_entries(&mut inner, &[entries[4].clone()]);

        assert_eq!(inner.recent.len(), 10);
        assert_eq!(inner.recent[0].name, "root-4");
        assert_eq!(
            inner
                .recent
                .iter()
                .filter(|workspace| workspace.name == "root-4")
                .count(),
            1
        );
    }

    #[test]
    fn ignored_dirs_are_skipped_and_configurable() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let root_path = fs::canonicalize(temp_dir.path()).expect("canonical temp dir");
        fs::write(root_path.join("keep.md"), "# Keep").unwrap();
        for dir in ["node_modules", "custom"] {
            fs::create_dir(root_path.join(dir)).unwrap();
            fs::write(root_path.join(dir).join("x.md"), "# X").unwrap();
        }

        let mut inner = WorkspaceInner::default();
        inner.roots.insert(
            root_path.clone(),
            RootEntry {
                path: root_path,
                name: "docs".to_string(),
                kind: RootKind::Directory,
            },
        );

        assert_eq!(rescan_locked(&mut inner).unwrap().stats.file_count, 2);
        inner.ignored_dirs = Some(vec!["custom".to_string()]);
        let snapshot = rescan_locked(&mut inner).unwrap();
        assert_eq!(snapshot.stats.file_count, 2);
        assert!(snapshot.files.iter().any(|f| f.relative_path == "node_modules/x.md"));
        assert!(snapshot.warnings.is_empty());
    }

    #[test]
    fn ignored_event_paths_are_detected() {
        let roots = vec![PathBuf::from("/work/build")];
        let ignored = vec!["node_modules".to_string()];
        assert!(path_is_ignored(Path::new("/work/build/node_modules/a.md"), &roots, &ignored));
        assert!(!path_is_ignored(Path::new("/work/build/docs/a.md"), &roots, &ignored));
    }

    #[test]
    fn link_report_flags_missing_files_images_and_anchors() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let dir = fs::canonicalize(temp_dir.path()).unwrap();
        fs::write(dir.join("b.md"), "# Hello World\n\n## Hello World\n").unwrap();
        fs::write(
            dir.join("a.md"),
            "[m](missing.md) [bad](b.md#nope) [ok](b.md#hello-world) [ok2](b.md#hello-world-1)\n\
             ![i](img.png) [ext](https://x.y/z) [self](#top)\n```\n[code](skip.md)\n```\n",
        )
        .unwrap();

        let report = link_report_for(&dir.join("a.md")).unwrap();
        let summary: Vec<_> = report
            .iter()
            .map(|l| (l.line, l.href.as_str(), serde_json::to_string(&l.kind).unwrap()))
            .collect();
        assert_eq!(
            summary,
            vec![
                (1, "missing.md", "\"file\"".to_string()),
                (1, "b.md#nope", "\"anchor\"".to_string()),
                (2, "img.png", "\"image\"".to_string()),
                (2, "#top", "\"anchor\"".to_string()),
            ]
        );
    }

    #[test]
    fn backlinks_find_files_linking_to_target() {
        let temp_dir = tempfile::tempdir().expect("temp dir");
        let dir = fs::canonicalize(temp_dir.path()).unwrap();
        fs::write(dir.join("b.md"), "# B").unwrap();
        fs::write(dir.join("a.md"), "intro\nsee [b](./b.md#x) now\n").unwrap();
        fs::write(dir.join("c.md"), "[other](a.md)").unwrap();

        let files = vec![
            (dir.join("a.md"), "a.md".to_string()),
            (dir.join("b.md"), "b.md".to_string()),
            (dir.join("c.md"), "c.md".to_string()),
        ];
        let links = backlinks_for(&dir.join("b.md"), &files);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].relative_path, "a.md");
        assert_eq!(links[0].line, 2);
        assert_eq!(links[0].text, "see [b](./b.md#x) now");
    }
}
