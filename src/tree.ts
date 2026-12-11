import { workspaceGroupId } from './grouping';
import type { MarkdownFile, TreeNode, WorkspaceRoot } from './types';

export function buildWorkspaceTree(roots: WorkspaceRoot[], files: MarkdownFile[]) {
  return roots.map((root) => {
    const rootFiles = files.filter((file) => file.rootPath === root.path);

    // File-kind roots have exactly one file whose relativePath is just the
    // file name, which previously produced a child node with the same id as
    // the root (self-referencing wrapper), rendering the file twice. Make
    // the root node itself the leaf.
    if (root.kind === 'file') {
      const file = rootFiles[0];
      return {
        id: root.path,
        name: root.name,
        path: root.path,
        file,
        children: [],
      };
    }

    const rootNode: TreeNode = {
      id: root.path,
      name: root.name,
      path: root.path,
      children: [],
    };

    for (const file of rootFiles) {
      addFileNode(rootNode, file);
    }

    compactFolders(rootNode);
    sortTree(rootNode);
    return rootNode;
  });
}

export type SortMode = 'name' | 'modified';

// Returns a pruned/re-sorted copy; `name` order is already what buildWorkspaceTree produces.
export function filterSortTree(tree: TreeNode[], filter: string, sort: SortMode): TreeNode[] {
  const needle = filter.trim().toLowerCase();
  if (!needle && sort === 'name') {
    return tree;
  }
  const visit = (node: TreeNode): TreeNode | null => {
    if (node.file) {
      const hay = `${node.name} ${node.file.relativePath}`.toLowerCase();
      return !needle || hay.includes(needle) ? node : null;
    }
    const children = node.children.map(visit).filter((child): child is TreeNode => child !== null);
    if (needle && children.length === 0) {
      return null;
    }
    if (sort === 'modified') {
      children.sort((a, b) => {
        if (Boolean(a.file) !== Boolean(b.file)) {
          return a.file ? 1 : -1;
        }
        return (b.file?.modified ?? 0) - (a.file?.modified ?? 0);
      });
    }
    return { ...node, children };
  };
  return tree.map(visit).filter((node): node is TreeNode => node !== null);
}

// Files nest under real folders, one node per directory segment. Folders that
// only contain a single folder are merged afterwards (see compactFolders).
function addFileNode(root: TreeNode, file: MarkdownFile) {
  const parts = file.relativePath.split('/').filter(Boolean);
  const dirs = parts.slice(0, -1);
  let parent = root;

  dirs.forEach((dir, index) => {
    const id = workspaceGroupId(root.id, dirs.slice(0, index + 1));
    let folder = parent.children.find((node) => node.id === id);
    if (!folder) {
      folder = { id, name: dir, children: [] };
      parent.children.push(folder);
    }
    parent = folder;
  });

  parent.children.push({
    id: file.path,
    name: parts[parts.length - 1] ?? file.name,
    path: file.path,
    file,
    children: [],
  });
}

// a > b with nothing else in a becomes "a/b" (id of the deepest folder, so it stays path-derived).
function compactFolders(node: TreeNode) {
  for (const child of node.children) {
    if (child.file) {
      continue;
    }
    while (child.children.length === 1 && !child.children[0].file) {
      const only = child.children[0];
      child.name = `${child.name}/${only.name}`;
      child.id = only.id;
      child.children = only.children;
    }
    compactFolders(child);
  }
}


function sortTree(node: TreeNode) {
  node.children.sort((left, right) => {
    if (left.file && !right.file) {
      return 1;
    }
    if (!left.file && right.file) {
      return -1;
    }
    return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
  });

  for (const child of node.children) {
    sortTree(child);
  }
}


export type ViewMode = 'grouped' | 'flat' | 'flat-parent';

export const VIEW_MODES: ViewMode[] = ['grouped', 'flat', 'flat-parent'];

// Every file node under the roots, in tree order (file roots are leaves themselves).
export function flattenFiles(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => (node.file ? [node] : flattenFiles(node.children)));
}
