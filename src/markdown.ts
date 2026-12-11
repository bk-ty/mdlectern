export interface ParsedFrontmatter {
  yaml: string;
  content: string;
}

export interface TocHeading {
  id: string;
  text: string;
  level: number;
}

export function parseFrontmatter(raw: string): ParsedFrontmatter | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return null;
  }
  return { yaml: match[1], content: match[2] };
}

export function stripMdxSyntax(content: string) {
  if (!/^(import|export)[\s{*]/m.test(content) && !/<[A-Z]/.test(content)) {
    return content;
  }

  const lines = content.split('\n');
  const result: string[] = [];
  let fenceChar = '';
  let fenceLength = 0;
  let strippingDepth = 0;

  for (const line of lines) {
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const char = fenceMatch[1][0];
      const length = fenceMatch[1].length;
      if (fenceChar) {
        if (char === fenceChar && length >= fenceLength) {
          fenceChar = '';
          fenceLength = 0;
        }
      } else {
        fenceChar = char;
        fenceLength = length;
      }
      result.push(line);
      continue;
    }

    if (fenceChar) {
      result.push(line);
      continue;
    }

    if (strippingDepth > 0) {
      strippingDepth += countUnclosed(line);
      continue;
    }

    if (/^import[\s{*]/.test(line) || /^export[\s{*]/.test(line)) {
      strippingDepth = countUnclosed(line);
      continue;
    }

    result.push(line.replace(/<(\/?)([A-Z][A-Za-z0-9.]*)/g, '&lt;$1$2'));
  }

  return result.join('\n');
}

export function extractLanguage(className?: string) {
  if (!className) {
    return null;
  }
  const match = /language-([^\s]+)/.exec(className);
  return match?.[1] ?? null;
}

export function isPlainLeftClick(event: {
  button: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}) {
  return (
    event.button === 0 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

export function isHashHref(href?: string | null) {
  return Boolean(href?.trim().startsWith('#'));
}

export function isExternalHref(href?: string | null) {
  const trimmed = href?.trim();
  if (!trimmed) {
    return false;
  }
  return trimmed.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

export function isMarkdownHref(href?: string | null) {
  const trimmed = href?.trim();
  if (!trimmed || isHashHref(trimmed) || isExternalHref(trimmed)) {
    return false;
  }

  const [withoutFragment] = trimmed.split('#', 1);
  const [path] = withoutFragment.split('?', 1);
  return /\.(md|mdx|markdown|mdown|mkd|mkdn)$/i.test(path);
}

export function isLocalFileHref(href?: string | null) {
  const trimmed = href?.trim();
  if (!trimmed || isHashHref(trimmed) || isExternalHref(trimmed)) {
    return false;
  }

  const [withoutFragment] = trimmed.split('#', 1);
  const [path] = withoutFragment.split('?', 1);
  return path.trim().length > 0;
}

function countUnclosed(line: string) {
  let depth = 0;
  for (const char of line) {
    if (char === '{' || char === '(' || char === '[') {
      depth += 1;
    } else if (char === '}' || char === ')' || char === ']') {
      depth -= 1;
    }
  }
  return depth;
}
