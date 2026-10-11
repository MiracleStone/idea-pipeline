import fs from 'node:fs';
import path from 'node:path';

import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';

import {
  loadUserPreferences,
  saveUserPreferences,
  USER_PREFS_FILE,
} from '../src/userPrefs';
import { IDEAS_ROOT } from '../src/fs/paths';

describe('userPrefs', () => {
  beforeEach(() => {
    // Best-effort cleanup so tests don't leak state to each other.
    try {
      fs.unlinkSync(USER_PREFS_FILE);
    } catch {
      // ENOENT is fine.
    }
  });

  it('returns an empty record when the file is missing', () => {
    assert.deepEqual(loadUserPreferences(), {});
  });

  it('round-trips defaultAgent and defaultModel', () => {
    saveUserPreferences({ defaultAgent: 'codex', defaultModel: 'gpt-5.4' });
    const got = loadUserPreferences();
    assert.equal(got.defaultAgent, 'codex');
    assert.equal(got.defaultModel, 'gpt-5.4');
    assert.equal(typeof got.updatedAt, 'string');
  });

  it('round-trips defaultLanguage alongside other fields', () => {
    saveUserPreferences({
      defaultAgent: 'opencode',
      defaultModel: 'minimax-cn/MiniMax-M2.7',
      defaultLanguage: 'zh-CN',
    });
    const got = loadUserPreferences();
    assert.equal(got.defaultLanguage, 'zh-CN');
    assert.equal(got.defaultAgent, 'opencode');
    assert.equal(got.defaultModel, 'minimax-cn/MiniMax-M2.7');
    assert.equal(typeof got.updatedAt, 'string');
  });

  it('accepts every documented BCP 47 tag', () => {
    for (const tag of ['zh-CN', 'zh-TW', 'en', 'en-US', 'en-GB'] as const) {
      saveUserPreferences({ defaultLanguage: tag });
      assert.equal(loadUserPreferences().defaultLanguage, tag);
    }
  });

  it('rejects legacy short codes (no auto-mapping)', () => {
    fs.mkdirSync(path.dirname(USER_PREFS_FILE), { recursive: true });
    fs.writeFileSync(
      USER_PREFS_FILE,
      JSON.stringify({ defaultLanguage: 'zh' }),
      'utf8',
    );
    assert.throws(() => loadUserPreferences(), /defaultLanguage/);
  });

  it('rejects unknown defaultLanguage values', () => {
    fs.mkdirSync(path.dirname(USER_PREFS_FILE), { recursive: true });
    fs.writeFileSync(USER_PREFS_FILE, JSON.stringify({ defaultLanguage: 'ja' }), 'utf8');
    assert.throws(() => loadUserPreferences(), /defaultLanguage/);
  });

  it('round-trips logical ids without requiring the CLI on the preferences machine', () => {
    for (const agent of ['claude-code', 'pi', 'team-cli']) {
      saveUserPreferences({ defaultAgent: agent });
      assert.equal(loadUserPreferences().defaultAgent, agent);
    }
  });

  it('rejects command or executable paths as defaultAgent values', () => {
    fs.mkdirSync(path.dirname(USER_PREFS_FILE), { recursive: true });
    fs.writeFileSync(USER_PREFS_FILE, JSON.stringify({ defaultAgent: '../codex' }), 'utf8');
    assert.throws(() => loadUserPreferences(), /defaultAgent/);
  });

  it('rejects malformed JSON', () => {
    fs.mkdirSync(path.dirname(USER_PREFS_FILE), { recursive: true });
    fs.writeFileSync(USER_PREFS_FILE, '{not json', 'utf8');
    assert.throws(() => loadUserPreferences(), /not valid JSON/);
  });

  it('keeps the file inside the ideas directory', () => {
    assert.equal(USER_PREFS_FILE.startsWith(IDEAS_ROOT + path.sep), true);
  });
});
