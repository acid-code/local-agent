import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, post } from '../lib/api';
import { EmptyState, PageHeader } from '../components/ui';
import { Download, Globe, PackageCheck, Plus, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-react';
import { t } from '../i18n';
import { errorText, toast } from '../lib/toast';

interface Skill { slug: string; name: string; description: string; version: number; enabled?: boolean }
interface Agent { id: string; name: string }
interface Fit { slug: string; name: string; score: number; enabled: boolean }
interface SkillPack {
  id: string;
  name: string;
  description: string;
  skills: { slug: string; name: string; description: string; installed: boolean }[];
}
interface VettingFinding { severity: 'info' | 'low' | 'medium' | 'high' | 'critical'; code: string; file: string; message: string; excerpt?: string }
interface VettingReport { safe: boolean; riskLevel: 'low' | 'medium' | 'high' | 'critical'; score: number; findings: VettingFinding[]; hasScripts: boolean; scriptFiles: string[]; fileCount: number; totalBytes: number }
interface ImportPreview { preview: true; slug: string; name: string; description: string; sourceUrl: string; files: string[]; vetting: VettingReport }

const STARTER = `---
name: Summarize a paper
description: Use when the user asks for a summary of a paper, PDF, or article.
---

Read the source with kb_search first. Then write a short summary with the claim, the method, and the limit. Cite the passage numbers.
`;

export function Skills() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [packs, setPacks] = useState<SkillPack[]>([]);
  const [markdown, setMarkdown] = useState(STARTER);
  const [slug, setSlug] = useState('');
  const [versions, setVersions] = useState<{ version: number; createdAt: string }[]>([]);
  const [params, setParams] = useSearchParams();
  const [sample, setSample] = useState('Summarize this paper for me.');
  const [fits, setFits] = useState<Fit[]>([]);
  const [bundle, setBundle] = useState('');
  const [adding, setAdding] = useState(false);
  const [importUrl, setImportUrl] = useState('');
  const [importing, setImporting] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [allowScripts, setAllowScripts] = useState(false);
  const [ackRisk, setAckRisk] = useState(false);
  const [installingPack, setInstallingPack] = useState<string | null>(null);

  async function load() {
    const [sk, ag, pk] = await Promise.all([
      api<{ skills: Skill[] }>('/api/skills'),
      api<{ agents: Agent[] }>('/api/agents'),
      api<{ packs: SkillPack[] }>('/api/skills/packs').catch(() => ({ packs: [] as SkillPack[] })),
    ]);
    setSkills(sk.skills);
    setAgents(ag.agents);
    setPacks(pk.packs);
  }
  useEffect(() => { void load(); }, []);
  // Links from the chat ("Saved skill X · Edit") open the editor on that skill.
  useEffect(() => {
    const target = params.get('open');
    if (!target) return;
    setAdding(true);
    void open(target).catch(() => toast(t('That skill no longer exists.'), 'error'));
  }, [params]);

  async function remove(skill: Skill) {
    if (!window.confirm(t('Delete the skill “{0}” and its history? Personas stop loading it.', [skill.name]))) return;
    await api(`/api/skills/${skill.slug}`, { method: 'DELETE' });
    if (slug === skill.slug) { setAdding(false); setSlug(''); setVersions([]); }
    toast(t('Skill deleted.'), 'ok');
    await load();
  }

  async function restore(version: number) {
    const saved = await post<{ skill: Skill }>(`/api/skills/${slug}/restore`, { version });
    toast(t('Restored v{0} as v{1}.', [version, saved.skill.version]), 'ok');
    await load();
    await open(slug);
  }

  return (
    <div className="page">
      <PageHeader title={t('Skills')} description={t('A skill is a SKILL.md with a when-to-use description, plus optional scripts. Personas load one when it fits, unless you turn it off for them.')} actions={<button className="btn primary" aria-expanded={adding} onClick={() => setAdding((v) => !v)}><Plus size={16} aria-hidden />{' '}{t('New skill')}</button>} />
      {adding && (
      <form className="card section" onSubmit={async (event) => { event.preventDefault(); const saved = await post<{ skill: Skill }>('/api/skills', { skillMd: markdown, slug: slug || undefined }); setSlug(saved.skill.slug); await load(); setAdding(false); await open(saved.skill.slug); }}>
        <label className="field"><span>{t('Slug, optional')}</span><input value={slug} onChange={(event) => setSlug(event.target.value)} placeholder="summarize-a-paper" /></label>
        <label className="field"><span>{t('SKILL.md')}</span><textarea value={markdown} rows={14} onChange={(event) => setMarkdown(event.target.value)} /></label>
        <button className="btn primary">{t('Save version')}</button>
        {versions.length > 1 && (
          <div className="section">
            <p className="muted">{t('Earlier versions (the last 3 are kept):')}</p>
            {versions.slice(1).map((version) => (
              <div key={version.version} className="row">
                <span className="mono">v{version.version}{' · '}{new Date(version.createdAt).toLocaleString()}</span>
                <button className="btn" type="button" onClick={() => void restore(version.version)}>{t('Restore')}</button>
              </div>
            ))}
          </div>
        )}
      </form>
      )}
      <section className="card section">
        <div className="card-head">
          <div>
            <h3><Globe size={16} aria-hidden />{' '}{t('Import from GitHub / URL (Vetted)')}</h3>
            <p className="faint">{t('Paste a public GitHub skill folder (agentskills.io / anthropics/skills) or raw SKILL.md URL. Scanned for prompt injection and unsafe scripts before install.')}</p>
          </div>
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <input
            className="mono grow"
            type="url"
            value={importUrl}
            onChange={(e) => { setImportUrl(e.target.value); setPreview(null); setAckRisk(false); }}
            placeholder="https://github.com/anthropics/skills/tree/main/skills/frontend-design"
            aria-label={t('GitHub or SKILL.md URL')}
          />
          <button
            type="button"
            className="btn primary"
            disabled={importing || !importUrl.trim()}
            onClick={async () => {
              setImporting(true);
              setAckRisk(false);
              setAllowScripts(false);
              try {
                const res = await post<ImportPreview>('/api/skills/import-url', { url: importUrl.trim(), previewOnly: true });
                setPreview(res);
              } catch (err) { toast(errorText(err), 'error'); } finally { setImporting(false); }
            }}
          >
            {importing ? t('Scanning…') : t('Preview & Vet')}
          </button>
        </div>
        {preview && (
          <div className="section" style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
            <div className="row wrap" style={{ alignItems: 'center', gap: 8 }}>
              <strong>{preview.name}</strong>
              <span className="faint mono">{preview.slug}</span>
              <span className={`badge ${preview.vetting.riskLevel === 'low' ? 'ok' : preview.vetting.riskLevel === 'medium' ? 'warn' : 'bad'}`}>
                {preview.vetting.riskLevel === 'low' || preview.vetting.riskLevel === 'medium'
                  ? <><ShieldCheck size={13} aria-hidden />{' '}{t('Risk')}: {preview.vetting.riskLevel} ({preview.vetting.score}/100)</>
                  : <><ShieldAlert size={13} aria-hidden />{' '}{t('Risk')}: {preview.vetting.riskLevel} ({preview.vetting.score}/100)</>}
              </span>
            </div>
            <p className="muted" style={{ marginTop: 6 }}>{preview.description}</p>
            {preview.files.length > 0 && (
              <p className="faint mono" style={{ marginTop: 4 }}>{t('Bundled files')}: {preview.files.join(', ')}</p>
            )}
            {preview.vetting.findings.length > 0 && (
              <ul className="section" style={{ marginTop: 8 }}>
                {preview.vetting.findings.map((f, i) => (
                  <li key={`${f.code}-${i}`} className="mono" style={{ fontSize: '0.88em' }}>
                    <strong>[{f.severity}]</strong> {f.file}: {f.message}{f.excerpt ? ` (${f.excerpt})` : ''}
                  </li>
                ))}
              </ul>
            )}
            {preview.vetting.hasScripts && (
              <label className="row" style={{ gap: 8, marginTop: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={allowScripts} onChange={(e) => setAllowScripts(e.target.checked)} />
                <span>{t('Keep bundled scripts (unchecked strips scripts/ for safety)')}</span>
              </label>
            )}
            {(preview.vetting.riskLevel === 'high' || preview.vetting.riskLevel === 'critical') && (
              <label className="row" style={{ gap: 8, marginTop: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={ackRisk} onChange={(e) => setAckRisk(e.target.checked)} />
                <span>{t('I reviewed the risk findings and want to install anyway')}</span>
              </label>
            )}
            <div className="row" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn primary"
                disabled={importing || ((preview.vetting.riskLevel === 'high' || preview.vetting.riskLevel === 'critical') && !ackRisk)}
                onClick={async () => {
                  setImporting(true);
                  try {
                    const saved = await post<{ skill: Skill }>('/api/skills/import-url', {
                      url: importUrl.trim(),
                      acknowledgeRisk: ackRisk,
                      allowScripts,
                    });
                    toast(t('Installed skill {0}.', [saved.skill.slug]), 'ok');
                    setPreview(null);
                    setImportUrl('');
                    await load();
                  } catch (err) { toast(errorText(err), 'error'); } finally { setImporting(false); }
                }}
              >
                <Download size={14} aria-hidden />{' '}{t('Install vetted skill')}
              </button>
            </div>
          </div>
        )}
      </section>
      {packs.length > 0 && (
        <section className="card section">
          <div className="card-head">
            <div>
              <h3><PackageCheck size={16} aria-hidden />{' '}{t('Curated Claude Skill Packs')}</h3>
              <p className="faint">{t('Pre-vetted workflows for coding, UI design, research, Linux/Docker ops, and bilingual writing.')}</p>
            </div>
            <button
              type="button"
              className="btn primary small"
              disabled={installingPack !== null}
              onClick={async () => {
                setInstallingPack('all');
                try {
                  const res = await post<{ installed: Skill[] }>('/api/skills/packs/install', { installAll: true });
                  toast(t('Installed {0} curated skill(s).', [res.installed.length]), 'ok');
                  await load();
                } catch (err) { toast(errorText(err), 'error'); } finally { setInstallingPack(null); }
              }}
            >
              {installingPack === 'all' ? t('Installing…') : t('Install all packs')}
            </button>
          </div>
          <div className="item-list" style={{ marginTop: 10 }}>
            {packs.map((pack) => {
              const done = pack.skills.filter((s) => s.installed).length;
              return (
                <div key={pack.id} className="item-row" style={{ alignItems: 'flex-start' }}>
                  <div className="grow">
                    <strong>{pack.name}</strong>{' '}
                    <span className="faint mono">({done}/{pack.skills.length})</span>
                    <p className="muted" style={{ margin: '4px 0' }}>{pack.description}</p>
                    <p className="faint mono">{pack.skills.map((s) => `${s.slug}${s.installed ? ' ✓' : ''}`).join(' · ')}</p>
                  </div>
                  <button
                    type="button"
                    className="btn small"
                    disabled={installingPack !== null}
                    onClick={async () => {
                      setInstallingPack(pack.id);
                      try {
                        const res = await post<{ installed: Skill[] }>('/api/skills/packs/install', { packId: pack.id });
                        toast(t('Installed {0} skill(s) from {1}.', [res.installed.length, pack.name]), 'ok');
                        await load();
                      } catch (err) { toast(errorText(err), 'error'); } finally { setInstallingPack(null); }
                    }}
                  >
                    {installingPack === pack.id ? t('Installing…') : done === pack.skills.length ? t('Refresh pack') : t('Install pack')}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {!adding && skills.length === 0 && <EmptyState icon={Sparkles} title={t('No skills yet')} action={<button className="btn primary" onClick={() => setAdding(true)}>{t('New skill')}</button>}>{t('Write a SKILL.md: a name, when to use it, and the steps. Every persona sees the catalog.')}</EmptyState>}
      {skills.map((skill) => (
        <article key={skill.slug} className="card">
          <h3>{skill.name}</h3>
          <p className="muted">{skill.description}</p>
          <p className="faint mono">{skill.slug}{' '}{t('· v')}{skill.version}</p>
          <div className="row">
            <button className="btn" onClick={() => { setAdding(true); void open(skill.slug); }}>{t('Edit')}</button>
            <button className="btn" onClick={async () => {
              const data = await api<{ skillMd: string; files: { path: string; content: string }[] }>(`/api/skills/${skill.slug}/export`);
              setBundle(JSON.stringify(data, null, 2));
            }}>{t('Export')}</button>
            <button className="btn danger" onClick={() => void remove(skill)}>{t('Delete')}</button>
          </div>
          {agents.map((agent) => (
            <label key={agent.id} className="field">
              <span>{agent.name}</span>
              <input type="checkbox" defaultChecked onChange={async (event) => { await post(`/api/skills/${skill.slug}/enable`, { agentId: agent.id, enabled: event.target.checked }); }} />
            </label>
          ))}
        </article>
      ))}
      <form className="card" onSubmit={async (event) => { event.preventDefault(); setFits((await post<{ fits: Fit[] }>('/api/skills/test', { text: sample })).fits); }}>
        <label className="field"><span>{t('Test a message')}</span><textarea value={sample} onChange={(event) => setSample(event.target.value)} /></label>
        <button className="btn">{t('See which skill fits')}</button>
        {fits.map((fit) => <p key={fit.slug} className="mono">{fit.slug} · {(fit.score * 100).toFixed(0)}%{fit.enabled ? '' : t(' · off')}</p>)}
      </form>
      <form className="card" onSubmit={async (event) => { event.preventDefault(); await post('/api/skills/import', JSON.parse(bundle)); await load(); }}>
        <label className="field"><span>{t('Import JSON')}</span><textarea value={bundle} rows={6} onChange={(event) => setBundle(event.target.value)} /></label>
        <button className="btn">{t('Import')}</button>
      </form>
    </div>
  );

  async function open(next: string) {
    const data = await api<{ markdown: string; versions: { version: number; createdAt: string }[] }>(`/api/skills/${next}`);
    setSlug(next);
    setMarkdown(data.markdown);
    setVersions(data.versions);
    if (params.get('open')) setParams({}, { replace: true });
  }
}
