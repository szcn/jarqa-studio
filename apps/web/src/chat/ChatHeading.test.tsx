import { ConversationJiraContext } from '@studio/contracts';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { jiraKeys } from '../api/jiraQueries';
import { queryClient } from '../api/queries';
import { runKeys } from '../api/runQueries';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { testRun } from '../test/runs';
import { ChatHeading, chatKicker } from './ChatHeading';

/*
 * K-451: the line above a conversation's title says only what the page already knows. The
 * connection is not up here, so nothing is fetched: each test puts into the cache what the
 * server would have answered.
 */
const T0 = '2026-12-30T09:00:00.000Z';
const seedFocus = (issueKey: string | null) =>
  queryClient.setQueryData(
    jiraKeys.conversation('c1'),
    ConversationJiraContext.parse({
      conversationId: 'c1',
      focus:
        issueKey === null ? null : { connectionId: 'jc-1', issueKey, readId: 'jr-1', setAt: T0 },
      read: null,
      proposals: [],
      questions: [],
      runs: [],
    }),
  );
const seedRuns = (...items: ReturnType<typeof testRun>[]) =>
  queryClient.setQueryData(runKeys.list('c1', 1), { items });

const mount = () =>
  render(
    <TooltipProvider>
      <ChatHeading conversationId="c1" title="Fiyat alanı" />
    </TooltipProvider>,
  );
const parts = () => [...screen.getByTestId('chat-kicker').children].map((part) => part.textContent);

afterEach(() => queryClient.clear());

describe('chat heading (K-451)', () => {
  it('the title is the one heading; with nothing known the line says only "Skill Mode"', () => {
    mount();
    const headings = screen.getAllByRole('heading');
    expect(headings).toHaveLength(1);
    expect(headings[0]!.tagName).toBe('H1');
    expect(headings[0]!.textContent).toBe('Fiyat alanı');
    expect(parts()).toEqual([t('skillMode.kicker')]);
    // No workspace here (no shell around it): no button is drawn.
    expect(screen.queryByTestId('workspace-toggle')).toBeNull();
  });

  it('writes the Jira key, the environment and the device of the last run, in that order', () => {
    seedFocus('DEMO-1');
    seedRuns(
      testRun('run-1', {
        devices: [{ platform: 'ios', name: 'iPhone 16', osVersion: '18.2', kind: 'simulator' }],
      }),
    );
    mount();
    expect(parts()).toEqual([
      t('skillMode.kicker'),
      '· DEMO-1',
      '· Pazar (yerel)',
      '· iPhone 16 (iOS)',
    ]);
    // Product names and keys are upper-cased as English on a Turkish page (no "SKİLL", "JİRA").
    const line = screen.getByTestId('chat-kicker');
    expect(line.firstElementChild!.getAttribute('lang')).toBe('en');
    expect(screen.getByTestId('chat-kicker-jira').getAttribute('lang')).toBe('en');
    // What a person named keeps its own casing.
    expect(screen.getByTestId('chat-kicker-environment').className).toContain('normal-case');
  });

  it('leaves out what is not known: a Jira focus without a run, a run without a device', () => {
    seedFocus('KLM-7222');
    mount();
    expect(parts()).toEqual([t('skillMode.kicker'), '· KLM-7222']);
    expect(screen.queryByTestId('chat-kicker-environment')).toBeNull();
    expect(screen.queryByTestId('chat-kicker-device')).toBeNull();
  });

  it('a web run has an environment and no device; no focus means no key', () => {
    seedFocus(null);
    seedRuns(testRun('run-1'));
    mount();
    expect(parts()).toEqual([t('skillMode.kicker'), '· Pazar (yerel)']);
  });

  it('the focus wins over the key the last run carries; without a focus the run’s key is used', () => {
    const run = { jiraKey: 'DEMO-2', environment: { name: ' ' } };
    expect(chatKicker('DEMO-1', run)).toEqual({
      jiraKey: 'DEMO-1',
      environment: null,
      devices: [],
    });
    expect(chatKicker(undefined, run).jiraKey).toBe('DEMO-2');
    expect(chatKicker(undefined, undefined)).toEqual({
      jiraKey: null,
      environment: null,
      devices: [],
    });
    expect(
      chatKicker(null, {
        environment: { name: 'Test' },
        devices: [
          { platform: 'android', name: 'Pixel 8', osVersion: null, kind: 'emulator' },
          { platform: 'ios', name: 'iPhone 16', osVersion: null, kind: 'simulator' },
        ],
      }).devices,
    ).toEqual(['Pixel 8 (Android)', 'iPhone 16 (iOS)']);
  });
});
