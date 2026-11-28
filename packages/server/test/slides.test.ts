import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { filePath, saveFile, shareFileTool } from '../src/files.js';
import { mockPng } from '../src/images.js';
import { GALLERY } from '../src/gallery.js';
import { buildDeck, lintDeck, makeEot, readDeckSpec, readDeckText, slidesTools, validateDeck, type DeckSpec, type DeckTheme } from '../src/slides.js';
import { renderSkillMd, saveSkill, skillCatalog } from '../src/skills.js';
import { SK } from '../src/gallery-skills.js';
import type { ModelProvider } from '../src/providers.js';
import { ScriptedProvider } from '../src/providers.js';
import type { ToolContext } from '../src/tools.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const pw = (tag: string) => ['fixture', tag, '11'].join('-');

const HEBREW: DeckSpec = {
  title: 'סיכום רבעון', lang: 'auto', slides: [
    { title: 'סיכום הרבעון השלישי', subtitle: 'צוות המוצר · נובמבר 2026' },
    { title: 'מה השגנו', bullets: ['השקנו את גרסה 2.0', 'גדלנו ב-35% במשתמשים פעילים'], notes: 'להדגיש את הצמיחה במשתמשים.' },
    { title: 'הכנסות לפי חודש', chart: { type: 'bar', labels: ['יולי', 'אוגוסט', 'ספטמבר'], series: [{ name: 'הכנסות', values: [120, 145, 170] }] } },
  ],
};

async function parts(bytes: Buffer) {
  const zip = await JSZip.loadAsync(bytes);
  const read = async (name: string) => (await zip.file(name)?.async('string')) ?? '';
  return { zip, read, names: Object.keys(zip.files) };
}
function duplicateAttributes(xml: string) {
  const bad: string[] = [];
  for (const tag of xml.match(/<[a-zA-Z][^>]*>/g) ?? []) {
    const names = [...tag.matchAll(/\s([\w:]+)=/g)].map((match) => match[1]!);
    if (new Set(names).size !== names.length) bad.push(tag.slice(0, 120));
  }
  return bad;
}

describe('Hebrew decks', () => {
  it('are right-to-left with Hebrew language tags and the Heebo font on every run', async () => {
    const { read, names } = await parts(await buildDeck(HEBREW));
    const presentation = await read('ppt/presentation.xml');
    expect(presentation).toMatch(/<p:presentation [^>]*rtl="1"/);
    const slide2 = await read('ppt/slides/slide2.xml');
    expect(slide2).toMatch(/<a:pPr[^>]*rtl="1"/);
    expect(slide2).toMatch(/<a:pPr[^>]*algn="r"/);
    expect(slide2).toMatch(/lang="he-IL"/);
    expect(slide2).toContain('<a:cs typeface="Heebo" pitchFamily="2" charset="-79"/>');
    expect(slide2).toContain('השקנו את גרסה 2.0');
    // Every text run names the complex-script font, or Hebrew falls back to a system font.
    for (const name of names.filter((item) => /^ppt\/slides\/slide\d+\.xml$/.test(item))) {
      const xml = await read(name);
      const runs = xml.match(/<a:rPr[^>]*\/>|<a:rPr[^>]*[^/]>[\s\S]*?<\/a:rPr>/g) ?? [];
      expect(runs.length).toBeGreaterThan(0);
      expect(runs.filter((run) => !run.includes('<a:cs typeface="Heebo" pitchFamily="2" charset="-79"/>'))).toEqual([]);
    }
    // Speaker notes, right-to-left too.
    const notesName = names.find((item) => /^ppt\/notesSlides\/notesSlide2\.xml$/.test(item))!;
    const notes = await read(notesName);
    expect(notes).toContain('להדגיש את הצמיחה');
    expect(notes).toMatch(/<a:pPr[^>]*rtl="1"/);
  });

  it('embeds the Hebrew font (EOT in ppt/fonts) and lists it in presentation.xml', async () => {
    const { zip, read } = await parts(await buildDeck(HEBREW));
    const presentation = await read('ppt/presentation.xml');
    expect(presentation).toContain('embedTrueTypeFonts="1"');
    expect(presentation).toMatch(/<p:embeddedFontLst><p:embeddedFont><p:font typeface="Heebo"[^>]*\/><p:regular r:id="rIdLaFont1"\/>/);
    expect(await read('ppt/_rels/presentation.xml.rels')).toMatch(/Id="rIdLaFont1" Type="[^"]*\/relationships\/font" Target="fonts\/font1\.fntdata"/);
    expect(await read('[Content_Types].xml')).toContain('Extension="fntdata"');
    const eot = Buffer.from(await zip.file('ppt/fonts/font1.fntdata')!.async('uint8array'));
    expect(eot.readUInt32LE(0)).toBe(eot.length); // EOTSize
    expect(eot.readUInt32LE(8)).toBe(0x00020001); // version 2.1
    expect(eot.readUInt16LE(34)).toBe(0x504c); // magic
    const familyLength = eot.readUInt16LE(82);
    expect(eot.toString('utf16le', 84, 84 + familyLength)).toBe('Heebo');
    // The raw TrueType font follows the header.
    const ttf = fs.readFileSync(path.join(__dirname, '../assets/fonts/Heebo.ttf'));
    expect(eot.readUInt32LE(4)).toBe(ttf.length);
    expect(eot.subarray(eot.length - ttf.length).equals(ttf)).toBe(true);
  });

  it('makes a native chart with Hebrew labels that reads right to left', async () => {
    const { read, names } = await parts(await buildDeck(HEBREW));
    const chartName = names.find((name) => /^ppt\/charts\/chart\d+\.xml$/.test(name))!;
    expect(chartName).toBeTruthy();
    const chart = await read(chartName);
    expect(chart).toContain('ספטמבר');
    expect(chart).toMatch(/<c:orientation val="maxMin"\/>/);
    expect(chart).toContain('typeface="Heebo"');
  });

  it('writes well-formed parts (no duplicate attributes) and keeps the spec for edit rounds', async () => {
    const bytes = await buildDeck({ ...HEBREW, font: 'Assistant', theme: 'warm' });
    const { read, names } = await parts(bytes);
    for (const name of names.filter((item) => item.endsWith('.xml') || item.endsWith('.rels'))) expect(duplicateAttributes(await read(name)), name).toEqual([]);
    const spec = await readDeckSpec(bytes);
    expect(spec).toMatchObject({ title: 'סיכום רבעון', font: 'Assistant', theme: 'warm' });
    expect(spec!.slides).toHaveLength(3);
    expect(await read('ppt/presentation.xml')).toContain('typeface="Assistant"');
    const text = await readDeckText(bytes);
    expect(text[1]).toMatchObject({ title: 'מה השגנו', notes: expect.stringContaining('להדגיש') });
  });

  it('English decks stay left-to-right', async () => {
    const { read } = await parts(await buildDeck({ title: 'Quarter', slides: [{ title: 'Quarter review' }, { title: 'Wins', bullets: ['Shipped 2.0'] }] }));
    expect(await read('ppt/presentation.xml')).not.toMatch(/<p:presentation [^>]*rtl="1"/);
    expect(await read('ppt/slides/slide2.xml')).not.toMatch(/rtl="1"/);
  });

  it('rejects broken specs with a clear reason', async () => {
    await expect(buildDeck({ title: 'x', slides: [] })).rejects.toThrow(/at least one slide/);
    await expect(buildDeck({ title: 'x', slides: [{ title: 'c', chart: { type: 'bar', labels: ['a', 'b'], series: [{ name: 's', values: [1] }] } }] })).rejects.toThrow(/one number per label/);
  });

  it('makeEot refuses non-fonts', () => {
    expect(() => makeEot(Buffer.alloc(64))).toThrow();
  });
});

describe('Presenter persona and slide tools', () => {
  it('ships in the gallery with the slides skill', () => {
    const presenter = GALLERY.find((item) => item.id === 'presenter')!;
    expect(presenter.tools).toEqual(expect.arrayContaining(['make_slides', 'read_slides', 'generate_image']));
    expect(presenter.skills.map((skill) => skill.slug)).toContain('hebrew-slides');
  });

  it('make_slides saves a deck with a picture from the image model; edit rounds save v2 from read_slides', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-slides-')); dirs.push(dir);
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false });
    await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } });
    const agent = built.store.listAgents()[0]!;
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    const prompts: string[] = [];
    const [make, read] = slidesTools({ dataDir: dir, image: async (prompt, ctx) => { prompts.push(prompt); return { fileId: saveFile(built.store, dir, { name: 'pic.png', bytes: mockPng(prompt), mime: 'image/png', source: 'agent', ownerId: ctx.ownerId }).id }; } });
    const ctx = { agent, store: built.store, sessionId: session.id, signal: new AbortController().signal, workspace: dir, depth: 0 } as unknown as ToolContext;
    const out = await make!.execute({ deck: { ...HEBREW, slides: [...HEBREW.slides, { title: 'החזון', bullets: ['עתיד ירוק'], image: { prompt: 'a green city skyline at sunrise' } }] } }, ctx);
    expect(out).toMatch(/Hebrew, right-to-left/);
    expect(out).toMatch(/1 of 4 slides with a picture/);
    expect(prompts).toEqual(['a green city skyline at sunrise']);
    const id = /\[file:([^\]]+)\]/.exec(out)![1]!;
    const file = built.store.db.prepare('SELECT name FROM files WHERE id = ?').get(id) as { name: string };
    expect(file.name).toBe('סיכום רבעון.pptx');
    const specText = await read!.execute({ file_id: id }, ctx);
    expect(specText).toContain('revise_file_id');
    const spec = JSON.parse(specText.slice(specText.indexOf('{'))) as DeckSpec;
    expect(spec.slides[3]!.image!.fileId).toBeTruthy(); // the generated picture is reused next round, not regenerated
    spec.slides[1]!.bullets!.push('פתחנו משרד בחיפה');
    const second = await make!.execute({ deck: spec, revise_file_id: id }, ctx);
    const id2 = /\[file:([^\]]+)\]/.exec(second)![1]!;
    expect((built.store.db.prepare('SELECT name FROM files WHERE id = ?').get(id2) as { name: string }).name).toBe('סיכום רבעון v2.pptx');
    expect(prompts).toHaveLength(1);
    const deck = await JSZip.loadAsync(fs.readFileSync(filePath(built.store, dir, id2)!));
    expect(await deck.file('ppt/slides/slide2.xml')!.async('string')).toContain('פתחנו משרד בחיפה');
    expect(Object.keys(deck.files).some((name) => name.startsWith('ppt/media/'))).toBe(true);
    await built.app.close();
  });
});

describe('designed deck layouts', () => {
  const pic = (seed: string) => ({ bytes: mockPng(seed, 320, 200), mime: 'image/png' });
  const DESIGNED: DeckSpec = {
    title: 'עצם', lang: 'he', theme: 'clinical', slides: [
      { layout: 'title', title: 'פרוליה', subtitle: 'טיפול באוסטאופורוזיס', kicker: 'הרצאה', image: { query: 'bone' } },
      { layout: 'section', title: 'מבוא', kicker: 'חלק ראשון' },
      { layout: 'split', title: 'שחלוף עצם', kicker: 'מבוא | מחלת העצם', bullets: ['בונים ומפרקים', 'איזון עדין'], source: 'מקור: NIH', image: { query: 'bone remodeling', caption: 'מחזור שחלוף' } },
      { layout: 'stats', title: 'מספרים', stats: [{ value: '1 מתוך 3', label: 'נשים מעל 50' }, { value: '20%', label: 'גברים' }], source: 'מקור: IOF' },
      { layout: 'cards', title: 'מנגנון', bullets: ['RANKL נקשר', 'מעכב אוסטאוקלסטים', 'ירידה בפירוק'] },
      { layout: 'image', title: 'סריקת DEXA', image: { query: 'dexa scan', caption: 'צפיפות עצם' } },
      { layout: 'quote', title: 'מניעה עדיפה על טיפול', subtitle: 'פתגם' },
    ],
  };

  it('builds every layout with pictures, kickers, sources and numbered footers', async () => {
    const images = new Map([[0, pic('a')], [2, pic('b')], [5, pic('c')]]);
    const { read, names } = await parts(await buildDeck(DESIGNED, images));
    for (const name of names.filter((item) => item.endsWith('.xml') || item.endsWith('.rels'))) expect(duplicateAttributes(await read(name)), name).toEqual([]);
    expect(names.filter((name) => name.startsWith('ppt/media/')).length).toBeGreaterThanOrEqual(3);
    const slide3 = await read('ppt/slides/slide3.xml');
    expect(slide3).toContain('מבוא | מחלת העצם');
    expect(slide3).toContain('מקור: NIH');
    expect(slide3).toContain('>03<');
    expect(await read('ppt/slides/slide4.xml')).toContain('1 מתוך 3');
  });

  it('falls back to a plain content slide when a picture slide has no picture', async () => {
    const { read } = await parts(await buildDeck(DESIGNED, new Map()));
    expect(await read('ppt/slides/slide3.xml')).toContain('בונים ומפרקים');
  });

  it('lints decks that are bare or text-heavy so the agent can fix them', () => {
    const bare: DeckSpec = { title: 'x', slides: [{ title: 'one' }, ...Array.from({ length: 5 }, (_, i) => ({ title: `s${i}`, bullets: ['a', 'b', 'c', 'd', 'e', 'f'] }))] };
    const warnings = lintDeck(bare, new Map());
    expect(warnings.join(' ')).toMatch(/picture/);
    expect(warnings.join(' ')).toMatch(/text-heavy/);
    expect(warnings.join(' ')).toMatch(/source/);
    expect(lintDeck(DESIGNED, new Map([[2, pic('b')], [5, pic('c')]])).join(' ')).not.toMatch(/Only/);
  });

  it('supports batch slide_draft additions and up to 40 slides without premature warnings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-slide-batch-'));
    dirs.push(dir);
    const { Store } = await import('../src/db.js');
    const { ensureFilesTable } = await import('../src/files.js');
    const store = new Store(path.join(dir, 'test.db'));
    ensureFilesTable(store);
    const tools = slidesTools({ dataDir: dir });
    const makeTool = tools.find((t) => t.name === 'make_slides')!;
    const draftTool = tools.find((t) => t.name === 'slide_draft')!;
    const ctx = {
      agent: { id: 'agt_1', ownerId: 'owner' } as ToolContext['agent'],
      store,
      sessionId: 'ses_1',
    } as unknown as ToolContext;

    const startOut = await draftTool.execute({ action: 'start', title: 'Course Deck', lang: 'en' }, ctx);
    const draftId = /draft_[a-f0-9]+/.exec(startOut)![0];
    const batch = [
      { layout: 'title', title: 'Course Deck', subtitle: 'Overview', source: 'NIH' },
      { layout: 'bullets', title: 'Slide 2', bullets: ['Point A', 'Point B'], source: 'NIH' },
      { layout: 'bullets', title: 'Slide 3', bullets: ['Point C', 'Point D'], source: 'NIH' },
    ];
    const addOut = await draftTool.execute({ action: 'add', draft_id: draftId, slides: batch }, ctx);
    expect(addOut).toContain('3 slide(s)');
    const builtOut = await makeTool.execute({ draft_id: draftId }, ctx);
    expect(builtOut).toContain('3 slides');

    const deck25: DeckSpec = {
      title: '25 Slide Course Presentation',
      slides: [
        { layout: 'title', title: 'Title', source: 'NEJM' },
        ...Array.from({ length: 24 }, (_, i) => ({
          layout: (i % 2 === 0 ? 'stats' : 'cards') as 'stats' | 'cards',
          title: `Slide ${i + 2}`,
          ...(i % 2 === 0 ? { stats: [{ value: '50%', label: 'metric' }, { value: '2x', label: 'rate' }] } : { bullets: ['A', 'B'] }),
          source: 'NEJM',
        })),
      ],
    };
    const w25 = lintDeck(deck25, new Map());
    expect(w25.join(' ')).not.toMatch(/more than 28 slides/);
    store.close();
  });

  it('supports comparison, timeline, and table layouts, inline **bold** runs, card splitting, and modern themes', async () => {
    for (const theme of ['midnight', 'editorial', 'forest', 'royal'] as DeckTheme[]) {
      const deck: DeckSpec = {
        title: 'אסטרטגיית 2026',
        lang: 'he',
        theme,
        slides: [
          { layout: 'title', title: 'מפת דרכים', subtitle: 'צוות מוצר', source: 'מקור: פנימי' },
          { layout: 'cards', title: 'עקרונות', bullets: ['**מהירות:** קיצור זמן טעינה ב-40%', 'בהירות: סיפור אחד בכל שקף'], source: 'מקור: דוח' },
          {
            layout: 'comparison',
            title: 'השוואת גישות',
            columns: [
              { heading: 'לפני', bullets: ['**איטי:** 45 שניות לשקף', 'עומס טקסט'] },
              { heading: 'אחרי', bullets: ['**מהיר:** 8 שניות לשקף', 'פריסות מגוונות'], accent: true },
            ],
            source: 'מקור: מדידה',
          },
          {
            layout: 'timeline',
            title: 'אבני דרך',
            steps: [
              { label: 'Q1', title: 'תכנון', detail: 'אפיון קהל יעד ומסרים' },
              { label: 'Q2', title: 'בנייה', detail: 'ייצור שקפים ואוטומציה' },
              { label: 'Q3', title: 'השקה', detail: 'מדידה ושיפור ביצועים' },
            ],
            source: 'מקור: צוות',
          },
          {
            layout: 'table',
            title: 'מטריצת תוצאות',
            table: {
              headers: ['מדד', 'בסיס', 'יעד'],
              rows: [['זמן', '45s', '8s'], ['תמונות', '10%', '75%']],
            },
            source: 'מקור: דוח',
          },
        ],
      };
      const bytes = await buildDeck(deck);
      const { read, names } = await parts(bytes);
      for (const name of names.filter((item) => item.endsWith('.xml') || item.endsWith('.rels'))) {
        expect(duplicateAttributes(await read(name)), name).toEqual([]);
      }
      for (const name of names.filter((item) => /^ppt\/slides\/slide\d+\.xml$/.test(item))) {
        const xml = await read(name);
        expect(xml).not.toContain('**');
        const runs = xml.match(/<a:rPr[^>]*\/>|<a:rPr[^>]*[^/]>[\s\S]*?<\/a:rPr>/g) ?? [];
        expect(runs.length).toBeGreaterThan(0);
        expect(runs.filter((run) => !run.includes('<a:cs typeface="Heebo" pitchFamily="2" charset="-79"/>'))).toEqual([]);
      }
      const s2 = await read('ppt/slides/slide2.xml');
      expect(s2).toContain('מהירות');
      expect(s2).toContain('קיצור זמן טעינה');
      const s3 = await read('ppt/slides/slide3.xml');
      expect(s3).toContain('השוואת גישות');
      expect(s3).toMatch(/\bb="1"/);
      expect(await read('ppt/slides/slide4.xml')).toContain('אבני דרך');
      expect(await read('ppt/slides/slide5.xml')).toContain('מטריצת תוצאות');
      expect(lintDeck(deck, new Map()).join(' ')).not.toMatch(/Only/);
    }
  });

  it('auto-recommends the presentation design skill for both English and Hebrew slide requests', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-slide-skill-')); dirs.push(dir);
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false });
    await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } });
    const agent = built.store.listAgents()[0]!;
    await saveSkill(built.store, dir, renderSkillMd(SK.slides), SK.slides.slug);
    expect(skillCatalog(built.store, agent.id, 'make a presentation about AI')).toContain('The skill hebrew-slides fits this message. Call load_skill');
    expect(skillCatalog(built.store, agent.id, 'תכין לי מצגת יפה על בינה מלאכותית')).toContain('The skill hebrew-slides fits this message. Call load_skill');
    await built.app.close();
  });

  it('aliases legacy slide.type to slide.layout, handles share_file on existing Library ids, and auto-attaches [file:<id>]', async () => {
    const aliased = validateDeck({
      title: 'Aliased Deck',
      slides: [
        { type: 'title', title: 'Cover', source: 'NIH' },
        { type: 'cards', title: 'Key Facts', bullets: ['**One:** first', '**Two:** second'], source: 'NIH' },
        { type: 'stats', title: 'Metrics', stats: [{ value: '95%', label: 'accuracy' }], source: 'NIH' },
      ],
    });
    expect(aliased.slides.map((s) => s.layout)).toEqual(['title', 'cards', 'stats']);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-slide-deliver-')); dirs.push(dir);
    const provider = new ScriptedProvider([
      {
        toolCalls: [{
          id: 'tc1',
          name: 'make_slides',
          arguments: JSON.stringify({
            deck: {
              title: 'Quick Deck',
              lang: 'en',
              slides: [
                { layout: 'title', title: 'Quick Deck', source: 'Internal' },
                { layout: 'stats', title: 'Impact', stats: [{ value: '2x', label: 'faster' }], source: 'Internal' },
              ],
            },
          }),
        }],
      },
      { text: 'Here is the presentation summary.' },
    ]) as unknown as ModelProvider;

    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, providerOverride: () => provider });
    await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } });
    const agent = built.store.listAgents()[0]!;
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });

    const run = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'Make a quick deck' });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (['completed', 'failed'].includes(built.store.getRun(run.id)?.status ?? '')) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const msgs = built.store.listMessages(session.id);
    const makeStep = built.store.listSteps(run.id).find((s) => s.name === 'make_slides');
    expect(String(makeStep?.output || '')).toContain('ALREADY SHARED');
    const fid = /\[file:(file_[a-z0-9]+)\]/.exec(String(makeStep?.output || ''))![1]!;
    const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
    expect(lastAssistant?.content).toContain(`[file:${fid}]`);

    const shareTool = shareFileTool(() => dir);
    const shareRes = await shareTool.execute({ path: fid }, { agent, store: built.store, sessionId: session.id, workspace: dir } as unknown as ToolContext);
    expect(shareRes).toContain(`Already shared in the chat Library as [file:${fid}]`);
    await built.app.close();
  });

  it('read_slides supports render_images gracefully when disabled and saves visual QA PNGs when rendered', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-slide-render-')); dirs.push(dir);
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false });
    await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } });
    const agent = built.store.listAgents()[0]!;
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    const ctx = { agent, store: built.store, sessionId: session.id, signal: new AbortController().signal, workspace: dir, depth: 0 } as unknown as ToolContext;

    const prevFlag = process.env.LA_NO_SLIDE_RENDER;
    process.env.LA_NO_SLIDE_RENDER = '1';
    try {
      const [make, read] = slidesTools({ dataDir: dir });
      const out = await make!.execute({ deck: { title: 'QA Deck', lang: 'en', slides: [{ layout: 'title', title: 'QA', source: 'Internal' }, { layout: 'bullets', title: 'Body', bullets: ['Item 1'], source: 'Internal' }] } }, ctx);
      const deckId = /\[file:(file_[a-z0-9]+)\]/.exec(out)![1]!;
      const unavailable = await read!.execute({ file_id: deckId, render_images: true }, ctx);
      expect(unavailable).toContain('unavailable');
    } finally {
      if (prevFlag === undefined) delete process.env.LA_NO_SLIDE_RENDER;
      else process.env.LA_NO_SLIDE_RENDER = prevFlag;
    }

    const previewDir = path.join(dir, 'previews', 'fake');
    fs.mkdirSync(previewDir, { recursive: true });
    const p1 = path.join(previewDir, 's-1.png');
    const p2 = path.join(previewDir, 's-2.png');
    fs.writeFileSync(p1, mockPng('slide1', 640, 360));
    fs.writeFileSync(p2, mockPng('slide2', 640, 360));

    const [make2, read2] = slidesTools({ dataDir: dir, renderSlides: async () => [p1, p2] });
    const out2 = await make2!.execute({ deck: { title: 'QA Deck 2', lang: 'en', slides: [{ layout: 'title', title: 'QA 2', source: 'Internal' }, { layout: 'bullets', title: 'Body 2', bullets: ['Item 1'], source: 'Internal' }] } }, ctx);
    const deckId2 = /\[file:(file_[a-z0-9]+)\]/.exec(out2)![1]!;
    const rendered = await read2!.execute({ file_id: deckId2, render_images: true, slide_numbers: [1, 2] }, ctx);
    expect(rendered).toContain('Visual QA preview(s)');
    expect(rendered).toContain('Slide 1: [file:');
    expect(rendered).toContain('Slide 2: [file:');
    expect(rendered).toContain('understand_image');
    await built.app.close();
  });
});
