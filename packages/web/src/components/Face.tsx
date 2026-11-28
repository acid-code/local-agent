import { useEffect, useId, useRef } from 'react';
import { onColor } from '@local-agent/shared';
import { registerBotEyeTrack } from '../lib/eye-track';

export interface FaceAgent {
  id?: string;
  name: string;
  avatarKind?: 'initials' | 'builtin' | 'upload';
  avatarRef?: string;
  accent?: string;
  emoji?: string;
}

const HAIR: Record<string, string> = {
  nova: '#f4f0e6',
  oak: '#6b4a2e',
  iris: '#2a2340',
  moss: '#1e3a2f',
  ember: '#3a2418',
  tide: '#16324a',
  flint: '#2c3138',
  luma: '#efe6c9',
};

const PALETTE = ['#e4b56a', '#9dccb4', '#9ec0e0', '#e39486', '#d7b4e8', '#ffb08a', '#7cc59a', '#b89cf0', '#56b4e9', '#f2a65a'];

export function Face({ agent, size = 32 }: { agent: FaceAgent; size?: number }) {
  const accent = agent.accent || PALETTE[hash(agent.id || agent.name) % PALETTE.length]!;
  if (agent.avatarKind === 'upload' && agent.id && agent.avatarRef) {
    return <img className="face" alt="" src={`/api/agents/${agent.id}/avatar`} width={size} height={size} style={{ width: size, height: size }} />;
  }
  if (agent.avatarKind === 'builtin' && agent.avatarRef && HAIR[agent.avatarRef]) {
    return <Builtin id={agent.avatarRef} accent={accent} size={size} />;
  }
  // Default look: a floating Grok-bot companion in the persona's accent colour.
  return <Blob agent={agent} accent={accent} size={size} />;
}

/** Six distinct companion bot silhouettes: rounded hexagon, wide pod, rounded delta, orb, pentagon, squircle. */
const BLOB_PATHS = [
  'M46.7 52.5L41.5 55.5Q32.0 61.0 22.5 55.5L17.3 52.5Q7.8 47.0 7.8 36.0L7.8 30.0Q7.8 19.0 17.3 13.5L22.5 10.5Q32.0 5.0 41.5 10.5L46.7 13.5Q56.2 19.0 56.2 30.0L56.2 36.0Q56.2 47.0 46.7 52.5Z',
  'M5 37C5 23 17 13 33 13s26 8 26 21-11 21-28 21S5 50 5 37z',
  'M36.0 15.6L53.6 39.2Q61.4 49.6 48.5 51.1L19.3 54.6Q6.4 56.2 11.5 44.2L23.1 17.2Q28.2 5.2 36.0 15.6Z',
  'M32 7c14.4 0 25 10.6 25 25S46.4 57 32 57 7 46.4 7 32 17.6 7 32 7z',
  'M40.9 12.5L49.7 18.9Q58.6 25.3 55.2 35.8L51.9 46.2Q48.5 56.7 37.5 56.7L26.5 56.7Q15.5 56.7 12.1 46.2L8.8 35.8Q5.4 25.3 14.3 18.9L23.1 12.5Q32.0 6.0 40.9 12.5Z',
  'M38.8 55.2L21.6 53.9Q7.6 52.7 8.8 38.8L10.1 21.6Q11.3 7.6 25.2 8.8L42.4 10.1Q56.4 11.3 55.2 25.2L53.9 42.4Q52.7 56.4 38.8 55.2Z',
];

type BotAccent = 'antenna' | 'pods' | 'beacon' | 'halo' | 'ears' | 'crest';
/** Visor [cx, cy, width, height, eyeSpread, accentKind] matched to each silhouette. */
const VISORS: [number, number, number, number, number, BotAccent][] = [
  [32, 32, 30, 16, 6.4, 'antenna'],
  [32, 34, 32, 16, 7.0, 'pods'],
  [30, 39, 27, 15, 5.8, 'beacon'],
  [32, 31, 30, 16, 6.4, 'halo'],
  [32, 34, 29, 15.5, 6.2, 'ears'],
  [32, 31, 30, 16, 6.4, 'crest'],
];

const hash = (text: string) => { let h = 0; for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };

function BotHardware({ kind, accent }: { kind: BotAccent; accent: string }) {
  if (kind === 'antenna') {
    return (
      <g className="blob-antenna">
        <line x1="32" y1="9" x2="32" y2="3.5" stroke={accent} strokeWidth="2.4" strokeLinecap="round" />
        <circle cx="32" cy="2.8" r="2.6" fill="#f8fafc" stroke={accent} strokeWidth="1.5" />
      </g>
    );
  }
  if (kind === 'pods') {
    return (
      <g className="blob-antenna">
        <rect x="2.2" y="29" width="4.4" height="11" rx="2.2" fill={accent} stroke="rgba(255,255,255,0.28)" strokeWidth="0.8" />
        <rect x="57.4" y="29" width="4.4" height="11" rx="2.2" fill={accent} stroke="rgba(255,255,255,0.28)" strokeWidth="0.8" />
      </g>
    );
  }
  if (kind === 'beacon') {
    return (
      <g className="blob-antenna">
        <circle cx="28" cy="7.5" r="2.7" fill="#f8fafc" stroke={accent} strokeWidth="1.6" />
      </g>
    );
  }
  if (kind === 'halo') {
    return (
      <g className="blob-antenna">
        <path d="M22 4.8Q32 1.2 42 4.8" fill="none" stroke={accent} strokeWidth="2.4" strokeLinecap="round" opacity="0.85" />
      </g>
    );
  }
  if (kind === 'ears') {
    return (
      <g className="blob-antenna">
        <line x1="19" y1="15" x2="15" y2="8.5" stroke={accent} strokeWidth="2.3" strokeLinecap="round" />
        <circle cx="14.5" cy="8" r="1.8" fill="#f8fafc" />
        <line x1="45" y1="15" x2="49" y2="8.5" stroke={accent} strokeWidth="2.3" strokeLinecap="round" />
        <circle cx="49.5" cy="8" r="1.8" fill="#f8fafc" />
      </g>
    );
  }
  return (
    <g className="blob-antenna">
      <rect x="23" y="5.5" width="18" height="3.6" rx="1.8" fill="rgba(255,255,255,0.55)" />
    </g>
  );
}

function Blob({ agent, accent, size }: { agent: FaceAgent; accent: string; size: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const el = svgRef.current;
    if (!el || size < 22) return;
    return registerBotEyeTrack(el);
  }, [size]);

  const seed = hash(agent.id || agent.name);
  const ref = /^blob-(\d)$/.exec(agent.avatarRef || '');
  const shape = ref ? Number(ref[1]) % BLOB_PATHS.length : seed % BLOB_PATHS.length;
  const [vcx, vcy, vw, vh, spread, accentKind] = VISORS[shape]!;
  const bodyPath = BLOB_PATHS[shape]!;
  const blinkDelay = `${((seed % 37) / 10).toFixed(1)}s`;
  const floatDelay = `${((seed % 29) / 10).toFixed(1)}s`;
  const sheenId = `bot-sheen-${uid}`;
  const shadeId = `bot-shade-${uid}`;
  const eyeW = 4.6;
  const eyeH = 8.4;

  return (
    <svg
      ref={svgRef}
      className="face blob"
      width={size}
      height={size}
      viewBox="0 0 64 68"
      style={{
        ['--blink-delay' as string]: blinkDelay,
        ['--float-delay' as string]: floatDelay,
        ['--bot-accent' as string]: accent,
      }}
      aria-hidden
    >
      <defs>
        <linearGradient id={sheenId} x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.42" />
          <stop offset="48%" stopColor="#ffffff" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.18" />
        </linearGradient>
        <linearGradient id={shadeId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1b202b" />
          <stop offset="100%" stopColor="#0c0f15" />
        </linearGradient>
      </defs>
      <ellipse className="blob-shadow" cx="32" cy="63.5" rx="14.5" ry="2.6" />
      <g className="blob-inner">
        <BotHardware kind={accentKind} accent={accent} />
        <path className="blob-body" d={bodyPath} fill={accent} />
        <path d={bodyPath} fill={`url(#${sheenId})`} pointerEvents="none" />
        <g className="blob-visor-track">
          <rect
            className="blob-visor"
            x={vcx - vw / 2}
            y={vcy - vh / 2}
            width={vw}
            height={vh}
            rx={vh / 2}
            fill={`url(#${shadeId})`}
            stroke="rgba(255,255,255,0.22)"
            strokeWidth="1.1"
          />
          <path
            d={`M${vcx - vw / 2 + 4.5} ${vcy - vh / 2 + 2.4}Q${vcx} ${vcy - vh / 2 + 1.2} ${vcx + vw / 2 - 4.5} ${vcy - vh / 2 + 2.4}`}
            fill="none"
            stroke="rgba(255,255,255,0.26)"
            strokeWidth="1.1"
            strokeLinecap="round"
          />
          <g className="blob-eyes-track">
            <g className="blob-eyes">
              <rect
                x={vcx - spread - eyeW / 2 - 0.9}
                y={vcy - eyeH / 2 - 0.9}
                width={eyeW + 1.8}
                height={eyeH + 1.8}
                rx={(eyeW + 1.8) / 2}
                fill={accent}
                opacity="0.34"
              />
              <rect
                x={vcx + spread - eyeW / 2 - 0.9}
                y={vcy - eyeH / 2 - 0.9}
                width={eyeW + 1.8}
                height={eyeH + 1.8}
                rx={(eyeW + 1.8) / 2}
                fill={accent}
                opacity="0.34"
              />
              <rect
                className="blob-eye"
                x={vcx - spread - eyeW / 2}
                y={vcy - eyeH / 2}
                width={eyeW}
                height={eyeH}
                rx={eyeW / 2}
                fill="#f8fafc"
              />
              <rect
                className="blob-eye"
                x={vcx + spread - eyeW / 2}
                y={vcy - eyeH / 2}
                width={eyeW}
                height={eyeH}
                rx={eyeW / 2}
                fill="#f8fafc"
              />
              <circle cx={vcx - spread - 0.7} cy={vcy - 1.9} r="0.95" fill="#ffffff" />
              <circle cx={vcx + spread - 0.7} cy={vcy - 1.9} r="0.95" fill="#ffffff" />
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
}

/** Two-letter fallback (kept for places that want text, e.g. tiny chips). */
export function Initials({ agent, size = 24 }: { agent: FaceAgent; size?: number }) {
  const accent = agent.accent || '#e4b56a';
  const initials = agent.name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('') || 'A';
  return <span className="face initials" style={{ background: accent, color: /^#[0-9a-f]{6}$/i.test(accent) ? onColor(accent) : undefined, width: size, height: size, fontSize: size * 0.38 }}>{initials}</span>;
}

function Builtin({ id, accent, size }: { id: string; accent: string; size: number }) {
  const hair = HAIR[id] || '#222';
  return (
    <svg className="face" width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <circle cx="32" cy="32" r="30" fill={accent} />
      <path d="M14 30c2-14 10-20 18-20s16 6 18 20v6H14z" fill={hair} />
      <circle cx="24" cy="34" r="2.2" fill="#1a140c" />
      <circle cx="40" cy="34" r="2.2" fill="#1a140c" />
      <path d="M26 44c2.4 3 9.6 3 12 0" fill="none" stroke="#1a140c" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export const FACE_IDS = Object.keys(HAIR);
