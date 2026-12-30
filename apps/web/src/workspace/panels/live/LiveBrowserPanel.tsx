import { isRunTerminal, reportDeviceText } from '@studio/contracts';
import { EyeOff, Globe } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRunSteps, useTestRun } from '../../../api/runQueries';
import { testRunsApi } from '../../../api/testRuns';
import { deriveStatus, isOnline } from '../../../connection/machine';
import { connectionMonitor, useConnection } from '../../../connection/monitor';
import { Badge, Button, StatusIndicator } from '../../../ds';
import { t, type MessageKey } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { formatTime } from '../../../lib/format';
import type { WorkspacePanelProps } from '../../registry';
import { ActiveStep } from '../context/ActiveStep';
import { errorText, PanelLoading, PanelMessage } from '../parts';
import {
  createFrameLoop,
  frameLiveness,
  INITIAL_FRAME_STATE,
  type FrameLoop,
  type FrameLoopState,
  type StaleReason,
} from './frameLoop';

const STALE_TEXT: Record<StaleReason, MessageKey> = {
  ended: 'live.stale.ended',
  disconnected: 'live.stale.disconnected',
  browser_closed: 'live.stale.browser_closed',
  paused: 'live.stale.paused',
  waiting: 'live.stale.waiting',
};

/** The wall clock, once a second while `active`: the frame's age is real time, not an effect. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * `live_browser` panel. Target: `runId`, optionally `stepId` (the UI step the view is about).
 *
 * One view of a UI step (FAZ 5): the step that is running (or the one the panel was pointed
 * at) with its tool and state, the browser's picture and the time that picture was produced.
 * Outside the run screen the run's pause / resume / stop controls sit with the step; they are
 * bound to the run's real state and never wait for a frame (frames are read off the render
 * path by `frameLoop`, at most two a second, and decoded asynchronously).
 *
 * The newest REAL frame of the run's browser (`run.frame` notice → `GET …/frame`), with the
 * time it was produced and the page's address and title. The picture is called live only while
 * the run works and the event channel is open (`frameLiveness`); otherwise it is dimmed and
 * labelled "son kare" with its time. A live picture that has not changed for a while says so
 * (the server sends a frame only when the picture changes). A sensitive frame is not drawn
 * until the user asks. Nothing here is animated or invented.
 */
/** How often a working skill-mode run is asked for its frame (the rate its browser writes one). */
const SKILL_FRAME_POLL_MS = 1000;
/** …and every this many turns while it has no frame yet (each such read answers 404). */
const SKILL_FRAME_EMPTY_EVERY = 3;

export default function LiveBrowserPanel({ panel }: WorkspacePanelProps) {
  const { runId, stepId } = panel.target;
  if (runId === undefined) {
    return <PanelMessage icon={<Globe aria-hidden="true" />} title={t('live.noRun')} />;
  }
  return <LiveBrowser key={runId} runId={runId} stepId={stepId} />;
}

function LiveBrowser({ runId, stepId }: { runId: string; stepId?: string }) {
  const [state, setState] = useState<FrameLoopState>(INITIAL_FRAME_STATE);
  const loopRef = useRef<FrameLoop | null>(null);
  const online = useConnection(isOnline);
  const connected = useConnection((connection) => deriveStatus(connection) === 'connected');
  // Guards off = executors work in skill mode (K-330); null while the server has not said.
  const skillMode = useConnection((connection) => connection.serverGuards === 'off');
  const detail = useTestRun(runId);
  const runState = detail.data?.run.state;
  const meta = detail.data?.frame ?? null;

  useEffect(() => {
    const loop = createFrameLoop({
      runId,
      fetchFrame: (id) => testRunsApi.frame(id),
      subscribe: connectionMonitor.onFrame,
      onChange: setState,
    });
    loopRef.current = loop;
    setState(loop.getState());
    return () => {
      loop.dispose();
      loopRef.current = null;
    };
  }, [runId]);

  // The run detail says whether the run has a frame at all (`frame: null`: no browser was
  // opened, e.g. an API-only run). Such a run is not asked for a picture it cannot have: the
  // read would only answer 404. A frame notice still starts a read on its own (`frameLoop`).
  const detailKnown = detail.data !== undefined;
  const detailFailed = detail.isError && !detailKnown;
  const frameExpected = detailFailed || (detailKnown && meta !== null);
  const metaSequence = meta?.sequence ?? null;

  // Before any read: what the detail says about the frame. A frame that may show a secret is
  // then not read at all until the user asks (`frameLoop`).
  useEffect(() => {
    if (meta !== null) loopRef.current?.setMeta(meta);
  }, [runId, meta]);

  // First read, and again whenever notices may have been missed or the last frame is final:
  // the server became reachable, the event channel reopened, the run changed state, the
  // detail names a newer frame.
  useEffect(() => {
    if (online && frameExpected) loopRef.current?.refresh();
  }, [runId, online, connected, runState, frameExpected, metaSequence]);

  // K-355: in skill mode the browser is the agent's own (Playwright MCP) or a device, not the
  // engine's. The run detail then names no frame and no `run.frame` notice is ever sent: the
  // picture exists only behind `GET …/frame` (captured when asked). So the panel asks, about
  // once a second while the run works, and once more for the frame an ended run left behind.
  const skillFrames = skillMode && detailKnown && meta === null;
  const working = runState !== undefined && !isRunTerminal(runState);
  useEffect(() => {
    if (!online || !skillFrames) return undefined;
    loopRef.current?.refresh();
    if (!working) return undefined;
    let tick = 0;
    const timer = setInterval(() => {
      tick += 1;
      // Until the run has a picture (no browser yet, or an API-only run) it is asked less often.
      const empty = loopRef.current?.getState().frame === null;
      if (!empty || tick % SKILL_FRAME_EMPTY_EVERY === 0) loopRef.current?.refresh();
    }, SKILL_FRAME_POLL_MS);
    return () => clearInterval(timer);
  }, [runId, online, skillFrames, working]);

  const { frame } = state;
  const now = useNow(frame !== null);
  // The panel may point at a step that is over (pinned, or a past step chosen): the newest
  // frame is then the browser as it is now, not as it was at that step, and says so.
  const steps = useRunSteps(runId);
  const target = stepId === undefined ? undefined : steps.data?.find((step) => step.id === stepId);
  // The step stays above whatever the picture is (none yet, hidden, failed to load).
  const withStep = (body: ReactNode) => (
    <div className="flex min-h-full flex-col" data-testid="ui-step">
      <div className="px-4 pt-4 empty:hidden">
        <ActiveStep runId={runId} stepId={stepId} />
      </div>
      <div className="min-h-0 flex-1">{body}</div>
    </div>
  );

  if (frame === null) {
    const ended = runState !== undefined && isRunTerminal(runState);
    if (state.error !== null) {
      return withStep(
        <PanelMessage
          icon={<Globe aria-hidden="true" />}
          title={t('live.loadError')}
          body={errorText(state.error)}
          actions={<Button onClick={() => loopRef.current?.refresh()}>{t('common.retry')}</Button>}
        />,
      );
    }
    if (state.phase === 'empty' || (detailKnown && meta === null)) {
      return withStep(
        <div data-testid="live-empty" className="h-full">
          <PanelMessage
            icon={<Globe aria-hidden="true" />}
            title={t(ended ? 'live.noFrameEndedTitle' : 'live.noFrameTitle')}
            body={t(ended ? 'live.noFrameEndedBody' : 'live.noFrameBody')}
          />
        </div>,
      );
    }
    if (!online) {
      return withStep(
        <PanelMessage icon={<Globe aria-hidden="true" />} title={t('live.stale.disconnected')} />,
      );
    }
    return withStep(<PanelLoading />);
  }

  // K-390: the picture names the platform, the run's own record names the device.
  const { platform } = frame;
  const device = detail.data?.run.devices?.find((item) => item.platform === platform);
  const liveness = frameLiveness({
    capturedAt: frame.capturedAt,
    now,
    connected,
    runState,
    browserOpen: state.browserOpen,
  });
  const capturedTime = formatTime(new Date(frame.capturedAt));
  const afterStep =
    target !== undefined &&
    target.status !== 'running' &&
    Date.parse(frame.capturedAt) > Date.parse(target.finishedAt ?? target.startedAt);

  return withStep(
    <section
      aria-label={t('live.title')}
      data-testid="live-browser"
      data-live={liveness.live}
      data-stale-reason={liveness.reason ?? undefined}
      data-quiet={liveness.quiet}
      data-sequence={frame.sequence}
      data-frame-of={afterStep ? 'now' : 'step'}
      className="flex min-h-full flex-col gap-3 p-4"
    >
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <StatusIndicator
            variant="pill"
            tone={liveness.live ? 'running' : 'warning'}
            label={t(liveness.live ? 'live.live' : 'live.notLive')}
            data-testid="live-state"
          />
          <p className="text-xs text-fg-secondary" data-testid="live-frame-time">
            {liveness.live && !liveness.quiet ? (
              <>
                {t('live.age', { seconds: liveness.ageSeconds })}
                <span className="text-fg-muted"> · </span>
              </>
            ) : null}
            <time dateTime={frame.capturedAt}>
              {liveness.live
                ? t('live.capturedAt', { time: capturedTime })
                : t('live.lastFrame', { time: capturedTime })}
            </time>
          </p>
          {frame.sensitive ? <Badge tone="warning">{t('live.sensitive.badge')}</Badge> : null}
        </div>
        {afterStep ? (
          <p
            className="rounded-sm border border-line bg-warning-soft px-3 py-2 text-xs text-fg-body"
            data-testid="live-after-step"
          >
            {t('live.afterStep', { time: capturedTime })}
          </p>
        ) : null}
        <p
          role="status"
          className="text-xs text-fg-secondary empty:hidden"
          data-testid="live-stale"
        >
          {liveness.reason !== null
            ? t(STALE_TEXT[liveness.reason])
            : liveness.quiet
              ? t('live.unchanged', { time: capturedTime })
              : null}
        </p>
        {state.error === null ? null : (
          <p role="alert" className="text-xs text-warning">
            {t('live.loadError')} {errorText(state.error)}
          </p>
        )}
        {/* An agent's own browser tells no address (K-355): an empty box would only say "unknown". */}
        {platform === null && frame.url === null && frame.title === null ? null : (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-sm border border-line bg-panel px-3 py-2 text-xs">
            {platform === null ? (
              <>
                <dt className="text-fg-muted">{t('live.address')}</dt>
                <dd className="font-mono break-all text-fg" data-testid="live-url">
                  {frame.url ?? t('live.unknown')}
                </dd>
                <dt className="text-fg-muted">{t('live.pageTitle')}</dt>
                <dd className="break-words text-fg" data-testid="live-title">
                  {frame.title ?? t('live.unknown')}
                </dd>
              </>
            ) : (
              <>
                <dt className="text-fg-muted">{t('live.device')}</dt>
                <dd className="break-words text-fg" data-testid="live-device">
                  {device === undefined
                    ? t(`live.platform.${platform}`)
                    : reportDeviceText(device, t(`live.platform.${platform}`))}
                </dd>
              </>
            )}
          </dl>
        )}
      </header>

      {frame.src === null ? (
        <div
          data-testid="live-sensitive"
          className="flex flex-col items-start gap-2 rounded-sm border border-line bg-panel p-4"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-fg">
            <EyeOff className="size-4 text-fg-muted" aria-hidden="true" />
            {t('live.sensitive.title')}
          </p>
          <p className="text-sm text-fg-secondary">{t('live.sensitive.body')}</p>
          <Button onClick={() => loopRef.current?.reveal()} data-testid="live-reveal">
            {t('live.sensitive.show')}
          </Button>
        </div>
      ) : (
        <figure className="flex min-w-0 flex-col gap-2">
          <div className="relative overflow-hidden rounded-sm border border-line bg-canvas">
            <img
              src={frame.src}
              alt={
                platform === null
                  ? t('live.frameAlt', { title: frame.title ?? '' })
                  : t('live.deviceAlt', { device: device?.name ?? t(`live.platform.${platform}`) })
              }
              data-testid="live-frame"
              draggable={false}
              decoding="async"
              className={cx(
                'mx-auto block max-w-full',
                // A phone's screen is taller than the panel: all of it is seen without scrolling.
                platform === null ? 'h-auto' : 'max-h-[62dvh] w-auto object-contain',
                !liveness.live && 'opacity-50 grayscale',
              )}
            />
            {liveness.live ? null : (
              <figcaption
                data-testid="live-last-frame"
                className="absolute top-2 left-2 rounded-xs border border-line bg-raised px-2 py-1 font-mono text-xs text-fg"
              >
                {t('live.lastFrame', { time: capturedTime })}
              </figcaption>
            )}
          </div>
          {frame.sensitive ? (
            <div>
              <Button size="sm" onClick={() => loopRef.current?.hide()} data-testid="live-hide">
                {t('live.sensitive.hide')}
              </Button>
            </div>
          ) : null}
        </figure>
      )}
    </section>,
  );
}
