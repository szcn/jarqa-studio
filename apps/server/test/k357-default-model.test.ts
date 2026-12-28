import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { resolveDefaultModel } from '../src/providers/claude-code.ts';

const MODELS = [
  { id: 'default', displayName: 'Default', resolvedModel: 'claude-opus-5-6' },
  { id: 'opus', displayName: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' },
  { id: 'sonnet', displayName: 'Sonnet 5.6', resolvedModel: 'claude-sonnet-5-6' },
  { id: 'claude-fable-5-2', displayName: 'Fable 5.2' },
];

describe('K-357: the default model of a turn that names none', () => {
  it('`STUDIO_DEFAULT_MODEL`: default Opus 5.6, `none` = Claude Code decides, odd text refused', () => {
    expect(loadConfig({}).defaultModel).toBe('claude-opus-5-6');
    expect(loadConfig({ STUDIO_DEFAULT_MODEL: 'none' }).defaultModel).toBeUndefined();
    expect(loadConfig({ STUDIO_DEFAULT_MODEL: ' sonnet ' }).defaultModel).toBe('sonnet');
    expect(() => loadConfig({ STUDIO_DEFAULT_MODEL: 'opus; rm -rf' })).toThrow();
  });

  it('is used only when Claude Code lists it, by id or by what an id resolves to', () => {
    expect(resolveDefaultModel('claude-opus-5-6', MODELS)).toBe('claude-opus-5-6');
    expect(resolveDefaultModel('opus', MODELS)).toBe('opus');
    expect(resolveDefaultModel('claude-fable-5-2', MODELS)).toBe('claude-fable-5-2');
    // Unknown to this Claude Code: never sent; its own default decides.
    expect(resolveDefaultModel('claude-opus-9-9', MODELS)).toBeNull();
    expect(resolveDefaultModel(undefined, MODELS)).toBeNull();
    expect(resolveDefaultModel('', MODELS)).toBeNull();
    // Before the first discovery the configured id is trusted.
    expect(resolveDefaultModel('claude-opus-5-6', null)).toBe('claude-opus-5-6');
  });
});
