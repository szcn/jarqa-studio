/*
 * FAZ 7.1 reviewer B (UX) fixes on the server side.
 *  - B71-02: `GET/DELETE /api/workspace-layouts` — what "reset the layout" in Settings resets,
 *    and the reset itself (the user-wide layout and every conversation's layout record).
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSPACE_LAYOUT,
  PreferencesResponse,
  WorkspaceLayoutsReset,
  WorkspaceLayoutsSummary,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { chat, createDone } from './chat-helpers.ts';

const put = (app: FastifyInstance, url: string, value: unknown) =>
  app.inject({ method: 'PUT', url, payload: { value } });
const summary = async (app: FastifyInstance) => {
  const res = await app.inject({ method: 'GET', url: '/api/workspace-layouts' });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  return WorkspaceLayoutsSummary.parse(res.json());
};
const record = (layout: unknown) => ({
  v: 1,
  layout,
  mode: 'auto',
  timeline: { open: false, size: 192 },
  unknownPanels: [],
});

describe('B71-02: stored workspace layouts', () => {
  it('counts only layouts that differ from the default', async () => {
    const { app } = await chat();
    expect(await summary(app)).toEqual({
      globalCustomised: false,
      conversationsCustomised: 0,
      conversationsStored: 0,
    });

    const one = (await createDone(app, 'bir')).conversation.id;
    const two = (await createDone(app, 'iki')).conversation.id;
    // A conversation opened once stores the default; that is nothing to reset.
    expect(
      (await put(app, `/api/preferences/workspace:${one}/layout`, record(DEFAULT_WORKSPACE_LAYOUT)))
        .statusCode,
    ).toBe(200);
    expect(await summary(app)).toMatchObject({
      conversationsCustomised: 0,
      conversationsStored: 1,
    });
    // The default written by the user-wide preference is not customised either.
    await put(app, '/api/preferences/workspace/layout', DEFAULT_WORKSPACE_LAYOUT);
    expect((await summary(app)).globalCustomised).toBe(false);

    await put(
      app,
      `/api/preferences/workspace:${two}/layout`,
      record({ ...DEFAULT_WORKSPACE_LAYOUT, mode: 'split', chatSize: 29.63 }),
    );
    await put(app, '/api/preferences/workspace/layout', {
      ...DEFAULT_WORKSPACE_LAYOUT,
      chatSize: 60,
    });
    expect(await summary(app)).toEqual({
      globalCustomised: true,
      conversationsCustomised: 1,
      conversationsStored: 2,
    });
  });

  it('deletes every layout record, announces each, and keeps what is not layout', async () => {
    const { app, events } = await chat();
    const one = (await createDone(app, 'bir')).conversation.id;
    const two = (await createDone(app, 'iki')).conversation.id;
    const split = { ...DEFAULT_WORKSPACE_LAYOUT, mode: 'split', chatSize: 29.63 };
    await put(app, `/api/preferences/workspace:${one}/layout`, record(split));
    await put(app, `/api/preferences/workspace:${one}/followMode`, 'manual');
    await put(app, `/api/preferences/workspace:${one}/watchedAgentRunId`, null);
    await put(app, `/api/preferences/workspace:${two}/pinnedPanel`, 'p1');
    await put(app, '/api/preferences/workspace/layout', split);
    await put(app, '/api/preferences/app/sidebar.collapsed', true);
    const before = events.length;

    const res = await app.inject({ method: 'DELETE', url: '/api/workspace-layouts' });
    expect(res.statusCode, res.body).toBe(200);
    expect(WorkspaceLayoutsReset.parse(res.json())).toEqual({ global: true, conversations: 1 });

    const announced = events
      .slice(before)
      .filter((event) => event.type === 'preferences.updated')
      .map((event) => event.payload as { scope: string; key: string });
    expect(announced).toEqual(
      expect.arrayContaining([
        { scope: 'workspace', key: 'layout' },
        { scope: `workspace:${one}`, key: 'layout' },
        { scope: `workspace:${one}`, key: 'followMode' },
        { scope: `workspace:${two}`, key: 'pinnedPanel' },
      ]),
    );
    expect(announced).toHaveLength(4);

    const valuesOf = async (scope: string) =>
      PreferencesResponse.parse(
        (await app.inject({ method: 'GET', url: `/api/preferences/${scope}` })).json(),
      ).values;
    // Not a layout: the watched agent run and the sidebar stay.
    expect(await valuesOf(`workspace:${one}`)).toEqual({ watchedAgentRunId: null });
    expect(await valuesOf(`workspace:${two}`)).toEqual({});
    expect(await valuesOf('workspace')).toEqual({});
    expect(await valuesOf('app')).toEqual({ 'sidebar.collapsed': true });
    expect(await summary(app)).toEqual({
      globalCustomised: false,
      conversationsCustomised: 0,
      conversationsStored: 0,
    });

    // Nothing left: still an answer, with nothing reset.
    const again = await app.inject({ method: 'DELETE', url: '/api/workspace-layouts' });
    expect(WorkspaceLayoutsReset.parse(again.json())).toEqual({ global: false, conversations: 0 });
  });
});
