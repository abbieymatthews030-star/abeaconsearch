import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config.js';
import { AnthropicSynthesizer } from './llm.js';

describe('answer synthesis guidance', () => {
  it('keeps evidence calibration in the initial answer and refusal-retry prompts', async () => {
    const prompts: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { system: string };
      prompts.push(request.system);
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'An answer.' }] }));
    };
    const synthesizer = new AnthropicSynthesizer(
      loadConfig({ answer: { anthropicApiKey: 'test-key' } }).answer,
      fetchImpl,
    );
    const input = { query: 'Which claims have verifiable evidence?', extracts: [] };

    await synthesizer.weave(input);
    await synthesizer.weaveRetry(input);

    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toMatch(/documented facts from allegations, inference, and speculation/i);
      expect(prompt).toMatch(/what remains unknown/i);
      expect(prompt).toMatch(/authorized lab testing at a high level/i);
      expect(prompt).toMatch(/exploitation of real systems/i);
      expect(prompt).toMatch(/illicit production of controlled or dangerous substances/i);
      expect(prompt).toMatch(/jurisdiction and date when available/i);
      expect(prompt).toMatch(/rather than evasion or concealment guidance/i);
      expect(prompt).toMatch(/not as a playbook for manipulating a person/i);
    }
    expect(prompts[0]).toMatch(/do not treat correlation.*as proof/i);
    expect(prompts[0]).toMatch(/relationships supported by cited evidence/i);
  });
});
