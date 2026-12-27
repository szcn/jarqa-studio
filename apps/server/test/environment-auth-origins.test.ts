/**
 * K-321 (FAZ 8 S11): an environment's identity-provider origins. A read-only environment can
 * still log in (SSO form POST, token request), while every other write stays blocked. Synthetic
 * addresses only.
 */
import { describe, expect, it } from 'vitest';
import type { Environment } from '@studio/contracts';
import { classifyRequest } from '../src/execution/browser/policy.ts';
import { policyViolation } from '../src/execution/http/transport.ts';
import { createOriginPolicy, narrowablePolicy, StudioOrigins } from '../src/execution/policy.ts';
import { CASE, rig } from './execution-fakes.ts';

const APP = 'https://app.example.test';
const SSO = 'https://sso.example.test';
const API = 'https://api.example.test';
const studio = new StudioOrigins({ ports: [8901], origins: [] });

const env = (over: Partial<Environment> = {}): Environment => ({
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Uygulama',
  baseUrl: APP,
  extraOrigins: [SSO, API],
  kind: 'test',
  allowWrites: false,
  proxy: null,
  authOrigins: [SSO],
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
  ...over,
});

const post = (url: string) => ({ url, method: 'POST', resourceType: 'document' });

describe('K-321: identity-provider origins', () => {
  it('lets a login through on a read-only environment and blocks every other write', () => {
    const policy = createOriginPolicy(env(), studio);
    expect(classifyRequest(policy, post(`${SSO}/realms/x/login-actions/authenticate`))).toBeNull();
    expect(classifyRequest(policy, post(`${API}/api/v1/members`))).toBe('write');
    expect(classifyRequest(policy, post(`${APP}/form`))).toBe('write');
    expect(policyViolation(policy, 'POST', new URL(`${SSO}/realms/x/token`))).toBeNull();
    expect(policyViolation(policy, 'DELETE', new URL(`${API}/api/v1/x`))).toMatch(/kapalı/);
  });

  it('a reading narrowing keeps the login; a changed environment without it drops it', () => {
    const narrowed = narrowablePolicy(createOriginPolicy(env(), studio));
    narrowed.narrow({
      baseUrl: APP,
      allowWrites: false,
      allows: () => true,
      allowsStatic: () => true,
    });
    expect(classifyRequest(narrowed, post(`${SSO}/login`))).toBeNull();
    narrowed.narrow(createOriginPolicy(env({ authOrigins: [] }), studio));
    expect(classifyRequest(narrowed, post(`${SSO}/login`))).toBe('write');
  });

  it('production never gets the exception', () => {
    const policy = createOriginPolicy(env({ kind: 'production' }), studio);
    expect(classifyRequest(policy, post(`${SSO}/login`))).toBe('write');
  });

  it('K-323: a sign-in request does not make the case side-effecting; a data write does', async () => {
    const r = await rig({ environment: false });
    await r.execution.environments.create({
      name: 'Uygulama',
      baseUrl: APP,
      extraOrigins: [SSO, API],
      kind: 'test',
      allowWrites: true,
      authOrigins: [SSO],
    });
    const caller = r.caller();
    const runId = await r.startRun(caller, APP);
    const post = (url: string) =>
      r.tools.request(
        runId,
        { description: 'istek', spec: { method: 'POST', url }, assertions: [] },
        caller,
      );
    await r.tools.beginCase(runId, { ...CASE, title: 'Giriş' }, caller);
    await post(`${SSO}/realms/x/protocol/openid-connect/token`);
    const signIn = await r.tools.endCase(runId, {}, caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Kayıt' }, caller);
    await post(`${API}/api/v1/members`);
    const write = await r.tools.endCase(runId, {}, caller);
    expect(signIn.testCase.hasSideEffects).toBe(false);
    expect(write.testCase.hasSideEffects).toBe(true);
  });

  it('is saved and read back; an origin outside the environment is refused', async () => {
    const r = await rig({ environment: false });
    const body = {
      name: 'Uygulama',
      baseUrl: APP,
      extraOrigins: [SSO, API],
      kind: 'test',
      allowWrites: false,
      authOrigins: [`${SSO}/`],
    };
    const created = await r.app.inject({ method: 'POST', url: '/api/environments', payload: body });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json<Environment>().authOrigins).toEqual([SSO]);
    const listed = await r.app.inject({ method: 'GET', url: '/api/environments' });
    expect(listed.json<{ items: Environment[] }>().items[0]?.authOrigins).toEqual([SSO]);
    const refused = await r.app.inject({
      method: 'POST',
      url: '/api/environments',
      payload: {
        ...body,
        baseUrl: 'https://other.example.test',
        authOrigins: ['https://idp.test'],
      },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({
      error: { details: [{ path: 'body.authOrigins.0' }] },
    });
  });
});
