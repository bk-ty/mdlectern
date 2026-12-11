// Sidebar accordion grouping: an item's group is the folder X levels above it
// (1 = direct parent, 2 = grandparent). Fewer than X ancestors clamps to the
// topmost ancestor. Applies to the Workspace list (open roots) and to files
// within a folder root; not a UI setting. 1 keeps a file under the folder it
// actually lives in; nesting then shows the hierarchy (docs > feedback > replay).
export const SIDEBAR_GROUP_LEVELS = 1;

// `dirs` = ancestor folder segments of the item. Returns the segments naming its group.
export function groupKey(dirs: string[], levels = SIDEBAR_GROUP_LEVELS): string[] {
  if (dirs.length === 0) {
    return [];
  }
  return dirs.slice(0, Math.max(1, dirs.length - levels + 1));
}

export function workspaceGroupId(rootPath: string, key: string[]) {
  return `group:${rootPath}/${key.join('/')}`;
}

export interface PathGroup<T> {
  id: string;
  label: string;
  path: string;
  items: T[];
}

export function pathGroupId(path: string, levels = SIDEBAR_GROUP_LEVELS) {
  const dirs = path.split(/[\\/]/).slice(0, -1);
  // dirs[0] is '' for absolute paths, so the key keeps the leading '/'.
  return `rootgroup:${groupKey(dirs, levels).join('/') || '/'}`;
}

// Groups items by the ancestor folder of their absolute path, keeping input order.
export function groupByPath<T>(items: T[], pathOf: (item: T) => string): PathGroup<T>[] {
  const groups = new Map<string, PathGroup<T>>();
  for (const item of items) {
    const id = pathGroupId(pathOf(item));
    let group = groups.get(id);
    if (!group) {
      const path = id.slice('rootgroup:'.length);
      group = { id, path, label: tildePath(path), items: [] };
      groups.set(id, group);
    }
    group.items.push(item);
  }
  return [...groups.values()];
}

export interface NestedGroup<T> {
  group: PathGroup<T>;
  // Label relative to the parent group; top-level groups show the ~ path.
  label: string;
  children: NestedGroup<T>[];
  // Items of this group and every nested group, for the header count.
  all: T[];
}

// Places each group under the longest other group whose path is a folder prefix of it.
export function nestGroups<T>(input: PathGroup<T>[]): NestedGroup<T>[] {
  const groups = [...input];
  const known = new Set(groups.map((group) => group.path));
  // Sibling groups (docs/plans, docs/runbooks) get a shared parent group, as long
  // as it is deeper than the home folder, so related folders sit together.
  const homeDepthOf = (path: string) => (/^\/(?:Users|home)\//.test(path) ? 3 : 1);
  for (let i = 0; i < input.length; i++) {
    for (let j = i + 1; j < input.length; j++) {
      const a = input[i].path.split('/');
      const b = input[j].path.split('/');
      let n = 0;
      while (n < a.length && n < b.length && a[n] === b[n]) {
        n++;
      }
      const path = a.slice(0, n).join('/');
      if (n > homeDepthOf(path) && !known.has(path)) {
        known.add(path);
        groups.push({ id: `rootgroup:${path}`, path, label: tildePath(path), items: [] });
      }
    }
  }
  const nodes = groups.map((group) => ({ group, label: '', children: [] as NestedGroup<T>[], all: [] as T[] }));
  const top: NestedGroup<T>[] = [];
  for (const node of nodes) {
    let parent: (typeof nodes)[number] | null = null;
    for (const other of nodes) {
      if (
        other !== node &&
        other.group.path !== '/' &&
        node.group.path.startsWith(`${other.group.path}/`) &&
        (!parent || other.group.path.length > parent.group.path.length)
      ) {
        parent = other;
      }
    }
    node.label = parent ? node.group.path.slice(parent.group.path.length + 1) : tildePath(node.group.path);
    (parent ? parent.children : top).push(node);
  }
  const fill = (node: NestedGroup<T>): T[] => {
    node.all = [...node.group.items, ...node.children.flatMap(fill)];
    return node.all;
  };
  top.forEach(fill);
  return top;
}

// Replaces the home folder prefix with ~ (macOS/Linux layouts).
export function tildePath(path: string) {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, '~');
}
