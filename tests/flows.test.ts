import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/llm.js', () => ({ chat: vi.fn(), completeJson: vi.fn(), completeText: vi.fn() }));
vi.mock('../src/googleAuth.js', () => ({ isAuthorized: vi.fn(async () => false), gmailApi: vi.fn(), calendarApi: vi.fn() }));
vi.mock('../src/gmail.js', async (orig) => ({
  ...(await orig<typeof import('../src/gmail.js')>()),
  getMyEmail: vi.fn(async () => 'me@example.com'),
  searchEmails: vi.fn(),
  sendEmail: vi.fn(),
}));
vi.mock('../src/calendar.js', async (orig) => ({
  ...(await orig<typeof import('../src/calendar.js')>()),
  listEvents: vi.fn(),
}));

const llm = await import('../src/llm.js');
const gm = await import('../src/gmail.js');
const cal = await import('../src/calendar.js');
const memory = await import('../src/memory.js');
const agent = await import('../src/agent.js');
const briefing = await import('../src/briefing.js');
const { createApp } = await import('../src/app.js');

const toolCall = (id: string, name: string, args: object) =>
  ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });

describe('agent loop', () => {
  it('calls tools, feeds results back, then answers', async () => {
    vi.mocked(cal.listEvents).mockResolvedValue([{ id: 'e1', summary: 'Board review', start: '2026-12-07T10:00:00+05:30' }] as never);
    const seen: unknown[][] = [];
    vi.mocked(llm.chat)
      .mockImplementationOnce(async (m) => { seen.push(structuredClone(m)); return { role: 'assistant', content: null, refusal: null, tool_calls: [toolCall('c1', 'list_events', { time_min: '2026-12-07' })] }; })
      .mockImplementationOnce(async (m) => { seen.push(structuredClone(m)); return { role: 'assistant', content: 'You have **Board review** at 10:00.', refusal: null }; });

    const out = await agent.runTurn('s1', "What's on today?");
    expect(out.reply).toMatch(/^You have/);
    expect(out.toolCalls[0].tool).toBe('list_events');
    const second = seen[1] as { role: string; content: string }[];
    expect(second.at(-1)).toMatchObject({ role: 'tool' });
    expect(second.at(-1)!.content).toContain('Board review');
    expect((seen[0] as { content: string }[])[0].content).toContain('me@example.com');
    expect(memory.getHistory('s1').map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('injects memories into the system prompt', async () => {
    memory.addMemory("User's manager is Dana (dana@x.com)", 'person', 5);
    expect(await agent.buildSystemPrompt()).toContain('Dana');
  });
});

describe('daily brief', () => {
  it('builds, emails, posts to chat and updates memory', async () => {
    vi.mocked(cal.listEvents).mockResolvedValue([{ id: 'e1', summary: 'Investor call' }] as never);
    vi.mocked(gm.searchEmails).mockResolvedValue([{ id: 'm1', from: 'a@b.com', subject: 'Contract', date: '', snippet: 'please sign', unread: true, important: true }] as never);
    vi.mocked(gm.sendEmail).mockResolvedValue({ status: 'sent', id: 'x', thread_id: 'y' });
    vi.mocked(llm.completeText).mockResolvedValue("## 📅 Today's key meetings\n- Investor call");
    vi.mocked(llm.completeJson).mockResolvedValue({ add: [{ content: 'Contract from a@b.com awaits signature' }] });

    const brief = await briefing.runDailyBrief();
    expect(brief).toContain('Investor call');
    const sent = vi.mocked(gm.sendEmail).mock.calls[0][0];
    expect(sent.to).toBe('me@example.com');
    expect(sent.subject.startsWith(briefing.BRIEF_SUBJECT_PREFIX)).toBe(true);
    expect(sent.html_body).toContain('<h2>');
    expect(memory.getHistory('default').at(-1)!.kind).toBe('brief');
    expect(memory.listMemories()[0].source).toBe('daily_brief');
  });
});

describe('API', () => {
  it('chat, status, memories, and UI', async () => {
    vi.mocked(llm.chat).mockResolvedValue({ role: 'assistant', content: 'hi', refusal: null });
    vi.mocked(llm.completeJson).mockResolvedValue({});
    const app = createApp();
    expect((await request(app).post('/api/chat').send({ message: 'hello' })).body).toEqual({ reply: 'hi', tools_used: [] });
    expect((await request(app).post('/api/chat').send({ message: ' ' })).status).toBe(400);
    const s = (await request(app).get('/api/status')).body;
    expect(s.timezone).toBe('Asia/Kolkata');
    expect(s.next_brief).toMatch(/T09:00:00\+05:30$/);
    expect((await request(app).get('/api/history')).body).toHaveLength(2);
    expect((await request(app).delete('/api/memories/12345')).status).toBe(404);
    expect((await request(app).get('/')).text).toContain('Atlas');
  });
});
