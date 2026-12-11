import { type ComponentPropsWithoutRef, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeSlug from 'rehype-slug';
import rehypeKatex from 'rehype-katex';
import { rehypeGithubAlerts } from 'rehype-github-alerts';
import { Check, Copy, Minus, Plus, X } from 'lucide-react';
import 'katex/dist/katex.min.css';
import { readRelativeAsset } from './api';
import {
  extractLanguage,
  isExternalHref,
  isHashHref,
  isLocalFileHref,
  isMarkdownHref,
  isPlainLeftClick,
  parseFrontmatter,
  stripMdxSyntax,
  type TocHeading,
} from './markdown';

interface MarkdownRendererProps {
  content: string;
  fileName: string;
  currentPath: string;
  raw: boolean;
  showFrontmatter: boolean;
  scrollToAnchor?: string | null;
  onAnchorScrolled?: () => void;
  onHeadingsChange: (headings: TocHeading[]) => void;
  onOpenLocalFileLink: (href: string) => Promise<void> | void;
  onOpenMarkdownLink: (href: string) => Promise<void> | void;
}

const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    div: [...(defaultSchema.attributes?.div ?? []), 'align', 'className', 'style'],
    span: [...(defaultSchema.attributes?.span ?? []), 'className', 'style'],
    code: [...(defaultSchema.attributes?.code ?? []), 'className'],
    pre: [...(defaultSchema.attributes?.pre ?? []), 'className'],
  },
};

function rehypeStripClobberPrefix() {
  const footnotePattern = /^user-content-(fn-|fnref-|footnote-label$)/;
  const prefix = 'user-content-';

  function walk(node: { properties?: Record<string, unknown>; children?: unknown[] }) {
    if (node.properties) {
      const id = node.properties.id;
      if (typeof id === 'string' && footnotePattern.test(id)) {
        node.properties.id = id.slice(prefix.length);
      }
    }

    if (node.children) {
      for (const child of node.children) {
        if (isElementNode(child)) {
          walk(child);
        }
      }
    }
  }

  return (tree: unknown) => {
    if (isElementNode(tree)) {
      walk(tree);
    }
  };
}

function isElementNode(node: unknown): node is {
  type?: string;
  properties?: Record<string, unknown>;
  children?: unknown[];
} {
  return typeof node === 'object' && node !== null;
}

let mermaidCounter = 0;
let mermaidQueue: Promise<void> = Promise.resolve();

async function renderMermaid(code: string, width?: number) {
  let resolve: (svg: string) => void;
  let reject: (error: unknown) => void;
  const result = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  mermaidQueue = mermaidQueue.then(async () => {
    const id = `native-mermaid-${++mermaidCounter}`;
    const container = document.createElement('div');
    container.style.position = 'absolute';
    container.style.left = '-9999px';
    container.style.top = '-9999px';
    container.style.width = `${width && width > 0 ? width : 800}px`;
    document.body.appendChild(container);

    try {
      // Lazy: mermaid is a multi-MB chunk only needed when a diagram exists.
      const { default: mermaid } = await import('mermaid');
      mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' });
      const { svg } = await mermaid.render(id, code, container);
      resolve(svg);
    } catch (error) {
      reject(error);
    } finally {
      container.remove();
      document.querySelectorAll("[id^='dmermaid-']").forEach((element) => element.remove());
    }
  });

  return result;
}

export function MarkdownRenderer({
  content,
  fileName,
  currentPath,
  raw,
  showFrontmatter,
  scrollToAnchor,
  onAnchorScrolled,
  onHeadingsChange,
  onOpenLocalFileLink,
  onOpenMarkdownLink,
}: MarkdownRendererProps) {
  const articleRef = useRef<HTMLElement>(null);
  const parsed = useMemo(() => parseFrontmatter(content), [content]);
  const markdownContent = useMemo(() => {
    if (raw) {
      return content;
    }
    const base = parsed ? parsed.content : content;
    return fileName.toLowerCase().endsWith('.mdx') ? stripMdxSyntax(base) : base;
  }, [content, fileName, parsed, raw]);

  // Read through a ref so a new callback identity (App rebuilds them on every snapshot) does not
  // change `components`, which would remount every code block, diagram and image mid-read.
  const handlers = useRef({ onOpenLocalFileLink, onOpenMarkdownLink });
  useEffect(() => {
    handlers.current = { onOpenLocalFileLink, onOpenMarkdownLink };
  });

  const components = useMemo<Components>(
    () => ({
      pre: ({ children }) => <>{children}</>,
      code: ({ className, children, ...props }) => {
        const code = String(children).replace(/\n$/, '');
        const language = extractLanguage(className);
        const isBlock = String(children).endsWith('\n');

        if (language === 'mermaid') {
          return <MermaidBlock code={code} />;
        }

        if (language || isBlock) {
          return <CodeBlock code={code} language={language ?? 'text'} />;
        }

        return (
          <code className={className} {...props}>
            {children}
          </code>
        );
      },
      a: ({ href, children, ...props }) => {
        if (isHashHref(href)) {
          return (
            <a
              href={href}
              onClick={(event) => {
                const target = document.getElementById(href?.slice(1) ?? '');
                if (!target) {
                  return;
                }
                event.preventDefault();
                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
              {...props}
            >
              {children}
            </a>
          );
        }

        return (
          <a
            href={href}
            target={isExternalHref(href) ? '_blank' : undefined}
            onClick={(event) => {
              if (!href || !isPlainLeftClick(event)) {
                return;
              }

              if (isMarkdownHref(href)) {
                event.preventDefault();
                void handlers.current.onOpenMarkdownLink(href);
                return;
              }

              if (isLocalFileHref(href)) {
                event.preventDefault();
                void handlers.current.onOpenLocalFileLink(href);
              }
            }}
            {...props}
          >
            {children}
          </a>
        );
      },
      img: ({ src, alt, ...props }) => (
        <ResolvedImage currentPath={currentPath} src={src} alt={alt ?? ''} {...props} />
      ),
    }),
    [currentPath],
  );

  useEffect(() => {
    const article = articleRef.current;
    if (!article || raw) {
      onHeadingsChange([]);
      return;
    }

    const headings = Array.from(article.querySelectorAll('h1, h2, h3, h4, h5, h6'))
      .filter((heading) => heading.id)
      .map((heading) => ({
        id: heading.id,
        text: heading.textContent ?? '',
        level: Number(heading.tagName.slice(1)),
      }));

    onHeadingsChange(headings);
  }, [markdownContent, onHeadingsChange, raw]);

  useEffect(() => {
    if (!scrollToAnchor) {
      return;
    }

    if (raw) {
      onAnchorScrolled?.();
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(scrollToAnchor);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      onAnchorScrolled?.();
    });

    return () => window.cancelAnimationFrame(frame);
  }, [markdownContent, onAnchorScrolled, raw, scrollToAnchor]);

  if (raw) {
    return (
      <article ref={articleRef} className="markdown-body markdown-body-raw">
        <CodeBlock code={content} language="markdown" />
      </article>
    );
  }

  return (
    <article ref={articleRef} className="markdown-body">
      {showFrontmatter && parsed ? <FrontmatterBlock yaml={parsed.yaml} /> : null}
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[
          rehypeRaw,
          rehypeStripClobberPrefix,
          [rehypeSanitize, sanitizeSchema],
          rehypeGithubAlerts,
          rehypeSlug,
          rehypeKatex,
        ]}
        components={components}
      >
        {markdownContent}
      </ReactMarkdown>
    </article>
  );
}

function ResolvedImage({
  currentPath,
  src,
  alt,
  ...props
}: ComponentPropsWithoutRef<'img'> & { currentPath: string }) {
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(null);
  const [resolvedPath, setResolvedPath] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    if (!src || isHashHref(src) || isExternalHref(src)) {
      setResolvedSrc(null);
      setResolvedPath(null);
      return () => {
        cancelled = true;
      };
    }

    readRelativeAsset(currentPath, src)
      .then((asset) => {
        if (!cancelled && asset) {
          setResolvedSrc(asset.dataUrl);
          setResolvedPath(asset.path);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedSrc(null);
          setResolvedPath(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentPath, src]);

  return (
    <img
      {...props}
      src={resolvedSrc ?? src}
      alt={alt}
      data-native-path={resolvedPath ?? undefined}
    />
  );
}

function FrontmatterBlock({ yaml }: { yaml: string }) {
  return (
    <details className="frontmatter-block" open>
      <summary>Metadata</summary>
      <CodeBlock code={yaml || ' '} language="yaml" />
    </details>
  );
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [html, setHtml] = useState('');

  useEffect(() => {
    let cancelled = false;

    // Lazy: shiki is only loaded once a code block renders.
    const codeToHtml = (c: string, o: { lang: string; theme: string }) =>
      import('shiki').then((m) => m.codeToHtml(c, o));
    codeToHtml(code, { lang: language, theme: 'github-dark' })
      .then((result) => {
        if (!cancelled) {
          setHtml(result);
        }
      })
      .catch(() => {
        codeToHtml(code, { lang: 'text', theme: 'github-dark' })
          .then((result) => {
            if (!cancelled) {
              setHtml(result);
            }
          })
          .catch(() => {
            if (!cancelled) {
              setHtml('');
            }
          });
      });

    return () => {
      cancelled = true;
    };
  }, [code, language]);

  return (
    <div className="code-block">
      {html ? (
        <div dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre>
          <code>{code}</code>
        </pre>
      )}
      {language && language !== 'text' ? <span className="code-lang">{language}</span> : null}
      <CopyCodeButton code={code} />
    </div>
  );
}

function MermaidBlock({ code }: { code: string }) {
  const [svg, setSvg] = useState('');
  const [error, setError] = useState(false);
  const [enlarged, setEnlarged] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    setError(false);

    renderMermaid(code, containerRef.current?.offsetWidth)
      .then((renderedSvg) => {
        if (!cancelled) {
          setSvg(renderedSvg);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code]);

  if (svg) {
    return (
      <div className="mermaid-block code-block" ref={containerRef}>
        <div
          className="mermaid-svg zoomable"
          role="button"
          tabIndex={0}
          title="Click to enlarge"
          onClick={() => setEnlarged(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setEnlarged(true);
            }
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        <CopyCodeButton code={code} />
        {enlarged ? <ChartLightbox svg={svg} onClose={() => setEnlarged(false)} /> : null}
      </div>
    );
  }

  return (
    <div className="mermaid-block code-block" ref={containerRef}>
      {error ? <div className="mermaid-error">Mermaid render failed</div> : null}
      <pre>
        <code>{code}</code>
      </pre>
      <CopyCodeButton code={code} />
    </div>
  );
}

function ChartLightbox({ svg, onClose }: { svg: string; onClose: () => void }) {
  const [zoom, setZoom] = useState(100);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="lightbox-backdrop" onClick={onClose}>
      <div className="lightbox-toolbar" onClick={(event) => event.stopPropagation()}>
        <button type="button" aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(50, z - 25))}>
          <Minus size={15} aria-hidden="true" />
        </button>
        <span>{zoom}%</span>
        <button type="button" aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(400, z + 25))}>
          <Plus size={15} aria-hidden="true" />
        </button>
        <button type="button" aria-label="Close" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div
        className="lightbox-body"
        role="dialog"
        aria-label="Enlarged chart"
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className="lightbox-svg"
          style={{ width: `${zoom}%` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>
  );
}

function CopyCodeButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <button
      className="code-copy-button"
      type="button"
      title="Copy code"
      aria-label="Copy code"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(code);
          setCopied(true);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </button>
  );
}

export type { TocHeading };
