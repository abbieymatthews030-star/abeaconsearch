import { describe, expect, it } from 'vitest';
import {
  detectIntent,
  queryVariants,
  quotedPhrases,
  spellingVariant,
  wantsDeepWebSources,
  wantsLongtailSources,
} from './intent.js';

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

  it('keeps domain ownership questions out of scholarly deep search', () => {
    expect(wantsDeepWebSources('who owns example.com', 'question')).toBe(false);
    expect(wantsDeepWebSources('who owns the arxiv CRISPR paper', 'question')).toBe(true);
  });

  it('separates navigation, research, image, IP, plate, and person intent', () => {
    expect(detectIntent('github login')).toBe('navigation');
    expect(detectIntent('Open the TypeScript documentation homepage')).toBe('navigation');
    expect(detectIntent('graph neural network papers')).toBe('research');
    expect(detectIntent('images of alpine lakes')).toBe('image');
    expect(detectIntent('lookup 8.8.8.8')).toBe('ip');
    expect(detectIntent('plate FR AB-123-CD')).toBe('plate');
    expect(detectIntent('Abbiey Matthews Tasmania')).toBe('person');
    expect(detectIntent('What is CRISPR?')).toBe('question');
  });

  it('only enables the deep scholarly tier for research-shaped intents', () => {
    expect(wantsDeepWebSources('systematic review evidence', 'research')).toBe(true);
    expect(wantsDeepWebSources('images of alpine lakes', 'image')).toBe(false);
    expect(wantsDeepWebSources('github login', 'navigation')).toBe(false);
  });

  it('corrects common misspellings and preserves explicit phrases', () => {
    expect(spellingVariant('seperate goverment seach')).toBe('separate government search');
    expect(quotedPhrases('compare "exact phrase" and “second phrase”')).toEqual([
      'exact phrase',
      'second phrase',
    ]);
    expect(queryVariants('"exact phrase"', 'general')[0]).toBe('"exact phrase"');
  });

  it('rewrites question, navigation, research, and location forms with intent context', () => {
    expect(queryVariants('What is CRISPR?', 'question')).toEqual(
      expect.arrayContaining(['What is CRISPR?', 'CRISPR']),
    );
    expect(queryVariants('GitHub login', 'navigation')).toEqual(
      expect.arrayContaining(['GitHub login official website']),
    );
    expect(queryVariants('graph neural networks', 'research')).toEqual(
      expect.arrayContaining(['graph neural networks research paper evidence']),
    );
    expect(queryVariants('Coles near me', 'location')).toEqual(
      expect.arrayContaining(['Coles near me map directions hours']),
    );
  });

  it('includes deep sources for a person query that names a paper or DOI', () => {
    expect(wantsDeepWebSources('Ada Lovelace arxiv paper', 'person')).toBe(true);
  });
});

describe('automatic retrieval strategy', () => {
  it('treats technical keywords as topics rather than names', () => {
    expect(detectIntent('ai hackbot')).toBe('general');
    expect(queryVariants('ai hackbot', 'general')[0]).toBe('ai hackbot');
    expect(wantsLongtailSources('ai hackbot', 'general')).toBe(true);
  });
  it('keeps ordinary navigation on the fast tier', () => {
    expect(wantsLongtailSources('github login', 'navigation')).toBe(false);
  });
});
