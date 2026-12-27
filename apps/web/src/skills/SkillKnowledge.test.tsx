import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { apiError, json } from '../test/fetch';
import { gatewayStatus } from '../test/knowledgeGateway';
import { installFakeServer } from '../workspace/panels/evidence/testing';
import { SkillKnowledge } from './SkillKnowledge';

const server = installFakeServer();
const AT = '2026-12-20T08:00:00.000Z';

describe('skill knowledge mode', () => {
  it('is not drawn with the module off, and asks nothing but the status', async () => {
    server.serve({
      '/api/knowledge/gateway/status': () => json(gatewayStatus({ enabled: false })),
      '/api/knowledge/skills': () => apiError(409, 'knowledge_disabled'),
    });
    render(<SkillKnowledge skill="ornek-skill" />);
    await waitFor(() => expect(server.requested('/api/knowledge/gateway/status')).toHaveLength(1));
    expect(screen.queryByTestId('skill-knowledge')).toBeNull();
    // Never a 409 `knowledge_disabled` in a normal flow: the skills are not asked for.
    expect(server.requested('/api/knowledge/skills')).toEqual([]);
  });

  it('shows the skill’s mode, sets another and shows a refusal', async () => {
    server.serve({
      '/api/knowledge/gateway/status': () => json(gatewayStatus({ enabled: true })),
      '/api/knowledge/skills': () =>
        json({ items: [{ skill: 'ornek-skill', privacyMode: 'full_local', updatedAt: AT }] }),
    });
    const bodies: unknown[] = [];
    let refuse = false;
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'PUT') return original(input, init);
      bodies.push({ url: String(input), body: JSON.parse(String(init.body)) as unknown });
      if (refuse) return apiError(409, 'knowledge_refused');
      return json({ skill: 'ornek-skill', privacyMode: null, updatedAt: AT });
    });
    const user = userEvent.setup();
    render(<SkillKnowledge skill="ornek-skill" />);
    const full = (await screen.findByTestId('skill-knowledge-full_local')) as HTMLInputElement;
    expect(full.checked).toBe(true);

    await user.click(screen.getByTestId('skill-knowledge-none'));
    await waitFor(() =>
      expect((screen.getByTestId('skill-knowledge-none') as HTMLInputElement).checked).toBe(true),
    );
    expect(bodies).toEqual([
      { url: '/api/knowledge/skills/ornek-skill', body: { privacyMode: null } },
    ]);

    refuse = true;
    await user.click(screen.getByTestId('skill-knowledge-company_allowed'));
    const error = await screen.findByTestId('skill-knowledge-error');
    expect(error.textContent).toContain(t('knowledgeContext.control.saveFailed'));
    expect(error.textContent).toContain('knowledge_refused');
    expect((screen.getByTestId('skill-knowledge-none') as HTMLInputElement).checked).toBe(true);
  });
});
