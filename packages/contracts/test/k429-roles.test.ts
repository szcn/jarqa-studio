import { describe, expect, it } from 'vitest';
import {
  DeploymentFacts,
  ErrorCode,
  ROLE_FORBIDDEN_MESSAGE,
  StudioRole,
  StudioUser,
  TestApp,
} from '../src/index.ts';

const facts = (user: unknown, capabilities: Record<string, unknown> = {}): unknown => ({
  mode: 'pod',
  identity: { required: true, present: true, user },
  provider: { tokenRequired: true, tokenPresent: false, account: null },
  capabilities: { visibleBrowser: false, localMobile: false, localPaths: false, ...capabilities },
});

describe('K-429: roles in the contract', () => {
  it('a user carries a role only when the installation has roles', () => {
    expect(StudioUser.parse({ id: 'u1', name: 'A' }).role).toBeUndefined();
    expect(StudioUser.parse({ id: 'u1', name: 'A', role: 'tester' }).role).toBe('tester');
    expect(StudioUser.parse({ id: 'u1', name: 'A', admin: true, role: 'admin' })).toEqual({
      id: 'u1',
      name: 'A',
      admin: true,
      role: 'admin',
    });
    expect(StudioUser.safeParse({ id: 'u1', name: 'A', role: 'viewer' }).success).toBe(false);
    expect(StudioRole.options).toEqual(['admin', 'tester']);
  });

  it('sharedWrite is additive: absent means the person may change shared settings', () => {
    const before = DeploymentFacts.parse(facts({ id: 'u1', name: 'A' }));
    expect(before.capabilities.sharedWrite).toBeUndefined();
    const tester = DeploymentFacts.parse(
      facts({ id: 'u1', name: 'A', role: 'tester' }, { sharedWrite: false, vaultWrite: false }),
    );
    expect(tester.capabilities.sharedWrite).toBe(false);
    expect(tester.identity.user?.role).toBe('tester');
  });

  it('a test app says who may delete it only to a Test mühendisi (additive)', () => {
    const app = {
      id: '11111111-1111-4111-8111-111111111111',
      platform: 'android',
      fileName: 'ornek.apk',
      name: 'Ornek',
      package: 'com.example.ornek',
      version: '1.0.0',
      build: '42',
      sizeBytes: 600,
      sha256: 'a'.repeat(64),
      uploadedBy: 'ayse',
      uploadedAt: '2026-12-31T10:00:00.000Z',
    };
    expect('canDelete' in TestApp.parse(app)).toBe(false);
    expect(TestApp.parse({ ...app, canDelete: false }).canDelete).toBe(false);
    expect(TestApp.parse({ ...app, canDelete: true }).canDelete).toBe(true);
  });

  it('the refusal of a role has its own code and one sentence', () => {
    expect(ErrorCode.options).toContain('role_forbidden');
    expect(ROLE_FORBIDDEN_MESSAGE).toBe('Bu işlem yalnız yöneticiye açık.');
  });
});
