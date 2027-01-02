import { describe, expect, it } from 'vitest';
import { roleFacts } from '../test/roles';
import { listItem, result } from '../test/chats';
import {
  chatsListParams,
  countOfAll,
  DEFAULT_CHATS_FILTER,
  isLiveRow,
  isNarrowed,
  parseChatsSearch,
  seesOthersConversations,
  toChatsSearch,
} from './model';

describe('K-450: the /chats filter and the address', () => {
  it('no parameter is the default: my conversations, every status, not the archive', () => {
    expect(parseChatsSearch({})).toEqual({ q: '', scope: 'mine', view: 'all' });
    expect(parseChatsSearch({})).toEqual(DEFAULT_CHATS_FILTER);
    expect(toChatsSearch(DEFAULT_CHATS_FILTER)).toEqual({});
  });

  it('reads q, scope, status and the archive; both ways give the same filter', () => {
    const filter = { q: 'KLM-7222', scope: 'all', view: 'failed' } as const;
    expect(toChatsSearch(filter)).toEqual({ q: 'KLM-7222', scope: 'all', status: 'failed' });
    expect(parseChatsSearch(toChatsSearch(filter))).toEqual(filter);
    const archive = { q: '', scope: 'mine', view: 'archived' } as const;
    expect(toChatsSearch(archive)).toEqual({ archived: 1 });
    expect(parseChatsSearch(toChatsSearch(archive))).toEqual(archive);
    for (const view of ['waiting', 'running', 'failed', 'passed', 'blocked'] as const)
      expect(parseChatsSearch({ status: view }).view).toBe(view);
  });

  it('takes what the router parsed (a number, a boolean) and drops what it does not know', () => {
    expect(parseChatsSearch({ q: 123 }).q).toBe('123');
    expect(parseChatsSearch({ archived: true }).view).toBe('archived');
    expect(parseChatsSearch({ archived: 1 }).view).toBe('archived');
    expect(parseChatsSearch({ status: 'no_run' }).view).toBe('all');
    expect(parseChatsSearch({ status: 'nope', scope: 'everyone' })).toEqual(DEFAULT_CHATS_FILTER);
    expect(parseChatsSearch({ q: '  giriş  ' }).q).toBe('giriş');
    expect(parseChatsSearch({ q: 'x'.repeat(500) }).q).toHaveLength(200);
    // The archive wins over a status: one chip is on at a time.
    expect(parseChatsSearch({ archived: '1', status: 'failed' }).view).toBe('archived');
  });

  it('the request: scope only for who sees others; a status only for a status chip', () => {
    expect(chatsListParams(DEFAULT_CHATS_FILTER, false)).toEqual({ archived: false });
    expect(chatsListParams(DEFAULT_CHATS_FILTER, true)).toEqual({ archived: false, scope: 'mine' });
    expect(chatsListParams({ q: ' İlan ', scope: 'all', view: 'waiting' }, true)).toEqual({
      archived: false,
      q: 'İlan',
      scope: 'all',
      status: 'waiting',
    });
    // A tester's address may say scope=all; it is not sent.
    expect(chatsListParams({ q: '', scope: 'all', view: 'archived' }, false)).toEqual({
      archived: true,
    });
  });

  it('who has the owner column and the switch: only an administrator', () => {
    expect(seesOthersConversations(roleFacts('admin'))).toBe(true);
    expect(seesOthersConversations(roleFacts('tester'))).toBe(false);
    // Signed in, no roles, not an administrator.
    expect(seesOthersConversations(roleFacts('none'))).toBe(false);
    // No roles, an administrator by the K-373 identity.
    expect(
      seesOthersConversations(
        roleFacts('none', {
          identity: {
            required: true,
            present: true,
            user: { id: 'u', name: 'sahip', admin: true },
          },
        }),
      ),
    ).toBe(true);
    // A local installation: nobody is signed in.
    expect(
      seesOthersConversations(
        roleFacts('none', {
          mode: 'local',
          identity: { required: false, present: false, user: null },
        }),
      ),
    ).toBe(false);
    expect(seesOthersConversations(undefined)).toBe(false);
  });

  it('"Tümü" is the nine run statuses; waiting overlaps them and is not added', () => {
    expect(
      countOfAll({ waiting: 2, running: 1, passed: 3, failed: 1, blocked: 0, no_run: 4 }),
    ).toBe(9);
    expect(countOfAll({})).toBe(0);
  });

  it('a search or a chip narrows; the scope alone does not', () => {
    expect(isNarrowed(DEFAULT_CHATS_FILTER)).toBe(false);
    expect(isNarrowed({ ...DEFAULT_CHATS_FILTER, scope: 'all' })).toBe(false);
    expect(isNarrowed({ ...DEFAULT_CHATS_FILTER, q: 'a' })).toBe(true);
    expect(isNarrowed({ ...DEFAULT_CHATS_FILTER, view: 'archived' })).toBe(true);
  });

  it('a row is watched while it streams, runs or waits', () => {
    expect(isLiveRow(listItem('c1'))).toBe(false);
    expect(isLiveRow(listItem('c1', { activeMessageId: 'm1' }))).toBe(true);
    expect(isLiveRow(listItem('c1', {}, { openQuestion: true }))).toBe(true);
    expect(isLiveRow(listItem('c1', {}, { result: result('in_progress', 'Sürüyor') }))).toBe(true);
    expect(isLiveRow(listItem('c1', {}, { result: result('passed', 'Geçti') }))).toBe(false);
  });
});
