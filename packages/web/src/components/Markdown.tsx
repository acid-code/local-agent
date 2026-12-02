import { createContext, isValidElement, memo, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { AtSign, Check, ChevronDown, ChevronRight, Code2, Copy, CornerUpLeft, FileText, Quote } from 'lucide-react';
import { fileMeta, linkCitations, parseCiteHref, type Cite } from '../lib/files';
import { copyText } from '../lib/files';
import { t } from '../i18n';

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex, rehypeHighlight];
const REHYPE_PLUGINS_STREAMING = [rehypeKatex];
const markdownUrlTransform = (url: string) => (url.startsWith('#cite:') ? url : defaultUrlTransform(url));

/** How citation chips and code-block quotes reach the chat. */
export interface CiteHandlers { open: (cite: Cite) => void; quoteCode?: (code: string, sourceId: string) => void; compactCode?: boolean }
export const CiteContext = createContext<CiteHandlers | null>(null);

function FileName({ id, fallback }: { id: string; fallback: string }) {
  const [name, setName] = useState(fallback);
  useEffect(() => { void fileMeta(id).then((meta) => { if (meta) setName(meta.name); }); }, [id]);
  return <>{name}</>;
}

export function CiteChip({ cite, children }: { cite: Cite; children?: ReactNode }) {
  const handlers = useContext(CiteContext);
  const icon = cite.kind === 'msg' ? <CornerUpLeft size={12} /> : cite.kind === 'file' ? <FileText size={12} /> : <AtSign size={12} />;
  const label = cite.kind === 'file'
    ? <><FileName id={cite.id} fallback="file" />{cite.anchor ? ` · ${cite.anchor.replace('=', ' ')}` : ''}</>
    : children;
  return (
    <button type="button" className={`cite-chip ${cite.kind}`} onClick={(event) => { event.preventDefault(); handlers?.open(cite); }} title={cite.kind === 'msg' ? t('Jump to the quoted message') : cite.kind === 'file' ? t('Open the file preview') : t('Open in the preview')}>
      {icon}<span className="ellipsis">{label}</span>
    </button>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return '';
}

export const Markdown = memo(function Markdown({ text, streaming = false, sourceId }: { text: string; streaming?: boolean; sourceId?: string }) {
  const handlers = useContext(CiteContext);
  const think = text.match(/^<think>([\s\S]*?)(<\/think>)?/);
  const body = think ? text.slice(think[0].length) : text;
  const linked = useMemo(() => linkCitations(body), [body]);
  const quoteCode = handlers?.quoteCode;
  const components = useMemo<Components>(() => ({
    a: ({ href, children }) => {
      const cite = href ? parseCiteHref(href) : null;
      if (cite) return <CiteChip cite={cite}>{children}</CiteChip>;
      return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
    },
    pre: ({ children }) => <CodeBlock sourceId={streaming ? undefined : sourceId} onQuote={quoteCode}>{children}</CodeBlock>,
  }), [streaming, sourceId, quoteCode]);
  return (
    <div className={streaming ? 'caret' : undefined}>
      {think && <div className="think">{think[1]}</div>}
      <div className="prose">
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={streaming ? REHYPE_PLUGINS_STREAMING : REHYPE_PLUGINS}
          urlTransform={markdownUrlTransform}
          components={components}
        >
          {linked || (streaming ? '' : '…')}
        </ReactMarkdown>
      </div>
    </div>
  );
});

function CodeBlock({ children, sourceId, onQuote }: { children: ReactNode; sourceId?: string; onQuote?: (code: string, sourceId: string) => void }) {
  const handlers = useContext(CiteContext);
  const compact = Boolean(handlers?.compactCode);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(!compact);
  useEffect(() => { setExpanded(!compact); }, [compact]);
  const child = (Array.isArray(children) ? children[0] : children) as { props?: { className?: string } } | undefined;
  const lang = /language-([\w+#-]+)/.exec(child?.props?.className || '')?.[1] || 'text';
  const raw = textOf(children);
  const lines = raw.trimEnd() ? raw.trimEnd().split('\n').length : 0;
  return (
    <div className={`code-block${compact && !expanded ? ' collapsed' : ''}`}>
      <div className="code-head">
        {compact ? (
          <button type="button" className="code-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <Code2 size={13} aria-hidden />
            <span className="code-lang">{lang}</span>
            <span className="faint mono">· {lines} {lines === 1 ? t('line') : t('lines')}</span>
          </button>
        ) : (
          <span className="code-lang">{lang}</span>
        )}
        <span className="spacer" />
        {onQuote && sourceId && <button type="button" className="code-btn" title={t('Quote this code in your reply')} onClick={() => onQuote(raw, sourceId)}><Quote size={13} aria-hidden />{' '}{t('Quote')}</button>}
        <button type="button" className="code-btn" title={t('Copy code')} onClick={() => { void copyText(raw).then((ok) => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }); }}>{copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />} {copied ? t('Copied') : t('Copy')}</button>
      </div>
      {(!compact || expanded) && <pre>{children}</pre>}
    </div>
  );
}
