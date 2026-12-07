/** Thin wrapper around the OpenAI client (easy to swap or mock in tests). */
import OpenAI from 'openai';
import { config } from './config.js';

export type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type Tool = OpenAI.Chat.Completions.ChatCompletionTool;
export type AssistantMessage = OpenAI.Chat.Completions.ChatCompletionMessage;

let client: OpenAI | null = null;
function getClient(): OpenAI {
  if (!config.openaiApiKey) throw new Error('OPENAI_API_KEY is not set (see .env.example).');
  return (client ??= new OpenAI({ apiKey: config.openaiApiKey }));
}

export async function chat(messages: ChatMessage[], tools?: Tool[]): Promise<AssistantMessage> {
  const res = await getClient().chat.completions.create({
    model: config.openaiModel,
    messages,
    ...(tools?.length ? { tools, tool_choice: 'auto' as const } : {}),
  });
  return res.choices[0].message;
}

export async function completeJson(system: string, user: string): Promise<Record<string, unknown>> {
  const res = await getClient().chat.completions.create({
    model: config.openaiModel,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_object' },
  });
  try {
    return JSON.parse(res.choices[0].message.content || '{}');
  } catch {
    return {};
  }
}

export async function completeText(system: string, user: string): Promise<string> {
  const res = await getClient().chat.completions.create({
    model: config.openaiModel,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  });
  return res.choices[0].message.content ?? '';
}
