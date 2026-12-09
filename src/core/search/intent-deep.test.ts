import { describe, expect, it } from 'vitest';
import { detectIntent, wantsDeepWebSources } from './intent.js';

describe('detectIntent for research questions', () => {
  it('routes technical, legal, cyber, psychology, and government questions as questions', () => {
    const questions = [
      'How is aspirin synthesised in a university laboratory?',
      'What makes certain chemicals restricted precursors?',
      'How do forensic accountants uncover hidden assets?',
      'How do security researchers reverse-engineer malicious software?',
      'What are the documented limitations of VPN privacy?',
      'How do ethical hackers reproduce vulnerabilities in controlled environments?',
      'Can hypnosis influence memory accuracy?',
      'What technologies have been subject to invention secrecy orders?',
      'What information can legally be obtained through freedom-of-information requests?',
      'What publicly available evidence contradicts official government claims?',
    ];

    for (const question of questions) {
      expect(detectIntent(question), question).toBe('question');
    }
  });

  it('distinguishes network, person, and location questions from generic searches', () => {
    expect(detectIntent('What is my IP address')).toBe('network');
    expect(detectIntent("What's my IP address?")).toBe('network');
    expect(detectIntent('What is my wifi status')).toBe('network');
    expect(detectIntent('Abbiey Matthews Tasmania')).toBe('person');
    expect(detectIntent('Closest Coles from me')).toBe('location');
  });
});

describe('wantsDeepWebSources', () => {
  it('skips deep sources for everyday person and company lookups', () => {
    expect(wantsDeepWebSources('Abbiey Matthews', 'person')).toBe(false);
    expect(wantsDeepWebSources('Acme Corp', 'company')).toBe(false);
  });

  it('includes deep sources for research-shaped factual queries', () => {
    expect(wantsDeepWebSources('what is CRISPR?', 'question')).toBe(true);
    expect(wantsDeepWebSources('arxiv transformer attention paper', 'general')).toBe(true);
  });

  it('keeps caller-network questions out of scholarly deep search', () => {
    expect(wantsDeepWebSources('what is my IP address?', 'network')).toBe(false);
  });

  it('includes deep sources for a person query that names a paper or DOI', () => {
    expect(wantsDeepWebSources('Ada Lovelace arxiv paper', 'person')).toBe(true);
  });
});
