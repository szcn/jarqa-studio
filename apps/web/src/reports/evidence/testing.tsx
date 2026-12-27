import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { ReportEvidence, type EvidenceType } from '@studio/contracts';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { TooltipProvider } from '../../ds';
import { EVIDENCE_SHA, runAt } from '../../test/runs';

/** Test helpers only. */

export function reportEvidence(
  id = 'ev-1',
  type: EvidenceType = 'screenshot',
  over: Partial<ReportEvidence> = {},
): ReportEvidence {
  return ReportEvidence.parse({
    id,
    type,
    title: `Örnek kanıt (${id})`,
    mediaType: type === 'screenshot' ? 'image/png' : 'text/plain',
    sizeBytes: 2048,
    sha256: EVIDENCE_SHA,
    caseId: 'case-1',
    stepId: 'step-1',
    missing: false,
    sensitive: false,
    export: type === 'screenshot' ? 'embedded' : 'referenced',
    createdAt: runAt(5),
    ...over,
  });
}

/** Mounts `ui` at `/runs/run-1/report` in a router that also knows the run screen's address. */
export async function mountReport(ui: ReactNode) {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <Outlet />
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/runs/$runId/report',
        component: () => <>{ui}</>,
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/runs/$runId',
        component: () => <p data-testid="run-screen">run</p>,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/runs/run-1/report'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return { router, user: userEvent.setup() };
}
