import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { tildePath } from './grouping';
import type { MarkdownFile } from './types';

// Subsequence match; lower score is better. null = no match.
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let pos = 0;
  let score = 0;
  let last = -1;
  for (const ch of q) {
    const found = t.indexOf(ch, pos);
    if (found < 0) {
      return null;
    }
    // Gaps cost more than adjacent hits.
    score += last < 0 ? found : found - last - 1;
    last = found;
    pos = found + 1;
  }
  return score + t.length / 100;
}

const MAX_RESULTS = 50;

export function QuickSwitcher({
  files,
  recent,
  onSelect,
  onClose,
}: {
  files: MarkdownFile[];
  recent: string[];
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const results = useMemo(() => {
    const q = query.trim();
    if (!q) {
      // Empty query: most recently opened first, then the rest by name.
      const rank = new Map(recent.map((path, i) => [path, i]));
      return [...files]
        .sort((a, b) => (rank.get(a.path) ?? 1e9) - (rank.get(b.path) ?? 1e9) || a.name.localeCompare(b.name))
        .slice(0, MAX_RESULTS);
    }
    const scored: Array<{ file: MarkdownFile; score: number }> = [];
    for (const file of files) {
      // Name matches beat full-path matches.
      const byName = fuzzyScore(q, file.name);
      const byPath = fuzzyScore(q, file.relativePath);
      const score = byName !== null ? byName : byPath !== null ? byPath + 20 : null;
      if (score !== null) {
        scored.push({ file, score });
      }
    }
    return scored
      .sort((a, b) => a.score - b.score)
      .slice(0, MAX_RESULTS)
      .map((entry) => entry.file);
  }, [files, query, recent]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  useEffect(() => {
    listRef.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  return (
    <div className="switcher-backdrop" onMouseDown={onClose}>
      <div
        className="switcher"
        role="dialog"
        aria-label="Quick switcher"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <label className="switcher-input">
          <Search size={15} aria-hidden="true" />
          <input
            autoFocus
            value={query}
            placeholder="Open file…"
            aria-label="Search files by name"
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                onClose();
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                setIndex((i) => Math.min(i + 1, results.length - 1));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setIndex((i) => Math.max(i - 1, 0));
              } else if (event.key === 'Enter' && results[index]) {
                event.preventDefault();
                onSelect(results[index].path);
                onClose();
              }
            }}
          />
        </label>
        <ul className="switcher-list" ref={listRef} role="listbox">
          {results.length === 0 ? <li className="switcher-empty">No matching files</li> : null}
          {results.map((file, i) => (
            <li
              key={file.path}
              role="option"
              aria-selected={i === index}
              className={i === index ? 'active' : undefined}
              onMouseEnter={() => setIndex(i)}
              onClick={() => {
                onSelect(file.path);
                onClose();
              }}
            >
              <span className="switcher-name">{file.name}</span>
              <span className="switcher-path">
                <bdi dir="ltr">{tildePath(file.path.slice(0, -file.name.length - 1))}</bdi>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
