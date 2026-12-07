import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/llm.js', () => ({ chat: vi.fn(), completeJson: vi.fn(), completeText: vi.fn() }));

const llm = await import('../src/llm.js');
const memory = await import('../src/memory.js');
const gm = await import('../src/gmail.js');
const time = await import('../src/time.js');
const tools = await import('../src/tools.js');
const { isBriefDue } = await import('../src/scheduler.js');

const TZ = 'Asia/Kolkata';
const b64 = (s: string) => Buffer.from(s).toString('base64url');

describe('memory', () => {
  it('supports CRUD and LLM operations', () => {
    const id = memory.addMemory('Priya is CFO at Acme', 'person', 5);
    const stats = memory.applyOperations({
      add: [{ category: 'commitment', content: 'Send Q4 deck to Priya by 2026-12-10', importance: 4 }],
      update: [{ id, content: 'Priya Shah is CFO at Acme (priya@acme.com)' }],
      delete: [9999],
    }, 'test');
    expect(stats).toEqual({ added: 1, updated: 1, deleted: 0 });
    expect(memory.renderForPrompt()).toContain('priya@acme.com');
    expect(memory.searchMemories('deck')).toHaveLength(1);
    expect(memory.deleteMemory(id)).toBe(true);
    expect(memory.listMemories()).toHaveLength(1);
  });

  it('curate applies what the LLM decides', async () => {
    vi.mocked(llm.completeJson).mockResolvedValue({ add: [{ content: 'User prefers mornings', category: 'preference' }] });
    expect((await memory.curate('I like morning meetings', 'chat', 'Mon')).added).toBe(1);
    expect(memory.listMemories()[0].category).toBe('preference');
  });

  it('ignores malformed LLM output', () => {
    expect(memory.applyOperations({ add: 'oops' as never, delete: ['x' as never] }, 't')).toEqual({ added: 0, updated: 0, deleted: 0 });
  });

  it('stores key/value pairs', () => {
    memory.setKv('a', '1'); memory.setKv('a', '2');
    expect(memory.getKv('a')).toBe('2');
  });
});

describe('gmail helpers', () => {
  it('prefers text/plain and falls back to stripped html', () => {
    const multipart = { mimeType: 'multipart/alternative', parts: [
      { mimeType: 'text/html', body: { data: b64('<p>Hi <b>there</b></p>') } },
      { mimeType: 'text/plain', body: { data: b64('Hi there') } }] };
    expect(gm.extractBody(multipart)).toBe('Hi there');
    expect(gm.extractBody({ mimeType: 'text/html', body: { data: b64('<p>Hello&amp;bye</p><script>x</script>') } })).toBe('Hello&bye');
  });

  it('builds a valid multipart UTF-8 message', () => {
    const mime = gm.buildMime({ from: 'me@x.com', to: 'a@b.com', subject: 'Brief — today', body: 'plain ✓', html: '<h1>hi</h1>', inReplyTo: '<m1>' });
    expect(mime).toContain('Subject: =?UTF-8?B?');
    expect(mime).toContain('multipart/alternative');
    expect(mime).toContain('In-Reply-To: <m1>');
    expect(mime).toContain(Buffer.from('plain ✓').toString('base64'));
  });
});

describe('time', () => {
  it('interprets naive times in the user timezone', () => {
    expect(time.timeField('2026-12-08', TZ)).toEqual({ date: '2026-12-08' });
    expect(time.timeField('2026-12-08T15:00:00', TZ)).toEqual({ dateTime: '2026-12-08T15:00:00+05:30', timeZone: TZ });
    expect(time.toRfc3339('2026-12-08T09:30:00Z', TZ)).toBe('2026-12-08T15:00:00+05:30');
  });

  it('handles DST zones', () => {
    expect(time.toRfc3339('2026-07-01T09:00', 'America/New_York')).toBe('2026-07-01T09:00:00-04:00');
    expect(time.toRfc3339('2026-12-01T09:00', 'America/New_York')).toBe('2026-12-01T09:00:00-05:00');
  });

  it('computes today range and next 9 AM', () => {
    const now = new Date('2026-12-07T10:00:00Z'); // 15:30 IST
    expect(time.todayRange(TZ, now)).toEqual(['2026-12-07T00:00:00+05:30', '2026-12-08T00:00:00+05:30']);
    expect(time.formatWithOffset(time.nextOccurrence(9, 0, TZ, now), TZ)).toBe('2026-12-08T09:00:00+05:30');
  });
});

describe('scheduler', () => {
  it('runs the brief once per day, from 9:00 within the grace window', () => {
    const at = (iso: string) => new Date(iso);
    expect(isBriefDue(TZ, at('2026-12-07T03:00:00Z'), null)).toBe(false);          // 08:30 IST
    expect(isBriefDue(TZ, at('2026-12-07T03:31:00Z'), null)).toBe(true);           // 09:01 IST
    expect(isBriefDue(TZ, at('2026-12-07T03:31:00Z'), '2026-12-07')).toBe(false); // already sent
    expect(isBriefDue(TZ, at('2026-12-07T06:00:00Z'), null)).toBe(false);          // 11:30 IST, past grace
  });
});

describe('tools', () => {
  it('every schema has a handler', () => {
    expect(new Set(tools.TOOLS.map((t) => (t as { function: { name: string } }).function.name))).toEqual(new Set(Object.keys(tools.DISPATCH)));
  });

  it('returns errors to the model instead of throwing', async () => {
    const orig = tools.DISPATCH.get_event;
    tools.DISPATCH.get_event = () => { throw Object.assign(new Error('Not Found'), { status: 404 }); };
    expect(await tools.execute('get_event', '{"event_id":"x"}')).toContain('Google API error 404');
    tools.DISPATCH.get_event = orig;
    expect(await tools.execute('nope', '{}')).toContain('unknown tool');
  });
});
