import { Copy, Ellipsis, Inbox, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Badge,
  Button,
  Chip,
  ChipGroup,
  CodeBlock,
  Dialog,
  Drawer,
  EmptyState,
  ErrorState,
  IconButton,
  Input,
  Kbd,
  listCard,
  listHead,
  listMono,
  listRow,
  listText,
  listTitle,
  Menu,
  Panel,
  SearchField,
  Segmented,
  Select,
  Skeleton,
  SplitGroup,
  SplitHandle,
  SplitPane,
  StatusIndicator,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Textarea,
  toast,
  Tooltip,
  type Tone,
} from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { d, type DevMessageKey } from './messages';
import { contrastRatio, parseCssColor } from '../lib/contrast';
import { PageCount, PageFrame, PageToolbar } from '../pages/PageFrame';

function Section({ title, children, lang }: { title: string; children: ReactNode; lang?: string }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="kicker border-b border-line-subtle pb-2" lang={lang}>
        {title}
      </h2>
      {children}
    </section>
  );
}

function Row({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {label ? <span className="w-24 shrink-0 text-xs text-fg-muted">{label}</span> : null}
      {children}
    </div>
  );
}

/** Reads the live token value and, for foreground tokens, its measured contrast on a surface. */
function Swatch({ token, on }: { token: string; on?: string }) {
  const chip = useRef<HTMLSpanElement>(null);
  const [info, setInfo] = useState<{ value: string; ratio: number | null }>({
    value: '',
    ratio: null,
  });

  useEffect(() => {
    const styles = getComputedStyle(document.documentElement);
    const value = styles.getPropertyValue(token).trim();
    const fg = parseCssColor(value);
    const bg = on ? parseCssColor(styles.getPropertyValue(on).trim()) : null;
    setInfo({ value, ratio: fg && bg ? contrastRatio(fg, bg) : null });
  }, [token, on]);

  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span
        ref={chip}
        className="size-8 shrink-0 rounded-sm border border-line"
        style={{ background: `var(${token})` }}
      />
      <div className="min-w-0">
        <div className="truncate font-mono text-xs text-fg">{token}</div>
        <div className="truncate font-mono text-2xs text-fg-muted">
          {info.value}
          {info.ratio !== null && on
            ? ` · ${d('contrastOn', { ratio: info.ratio.toFixed(2), surface: on.replace('--surface-', '') })}`
            : ''}
        </div>
      </div>
    </div>
  );
}

const surfaces = [
  '--surface-sunken',
  '--surface-canvas',
  '--surface-panel',
  '--surface-hover',
  '--surface-raised',
];
const borders = ['--border-subtle', '--border-default', '--border-strong'];
const texts = ['--text-primary', '--text-body', '--text-secondary', '--text-muted'];
const accents = [
  '--brand',
  '--brand-text',
  '--focus-ring',
  '--ai',
  '--status-running',
  '--status-success',
  '--status-warning',
  '--status-failure',
];

const typeScale: [string, string][] = [
  ['text-2xs', '11 / 16'],
  ['text-xs', '12 / 16'],
  ['text-sm', '13 / 20'],
  ['text-base', '14 / 22'],
  ['text-md', '15 / 24'],
  ['text-lg', '18 / 24'],
  ['text-xl', '28 / 34'],
];

const tones: [Tone, DevMessageKey][] = [
  ['neutral', 'toneNeutral'],
  ['running', 'toneRunning'],
  ['success', 'toneSuccess'],
  ['warning', 'toneWarning'],
  ['failure', 'toneFailure'],
  ['ai', 'toneAi'],
  ['brand', 'toneBrand'],
];

/** The columns of the sample list: head and rows share them. */
const LIST_COLUMNS = '@3xl:grid-cols-[minmax(0,1fr)_10rem_8rem]';
const sampleRows: [DevMessageKey, string, Tone][] = [
  ['tabOne', 'ornek-bir', 'success'],
  ['tabTwo', 'ornek-iki', 'warning'],
  ['stateDefault', 'ornek-uc', 'neutral'],
];

export function DesignSystemPage() {
  const [search, setSearch] = useState('');
  const [segment, setSegment] = useState<'one' | 'two'>('one');
  const [chip, setChip] = useState<'one' | 'two' | 'three'>('one');
  const [text, setText] = useState('');
  const [area, setArea] = useState('');
  const [choice, setChoice] = useState<'one' | 'two' | 'three'>('one');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [tab, setTab] = useState<string | null>('one');

  const options = [
    { value: 'one', label: d('tabOne') },
    { value: 'two', label: d('tabTwo') },
    { value: 'three', label: d('stateDefault') },
  ] as const;

  return (
    <PageFrame
      title={d('designSystemTitle')}
      description={d('designSystemBody')}
      meta={<Badge tone="warning">{d('badge')}</Badge>}
    >
      <Section title={d('sectionColors')}>
        <div className="grid grid-cols-1 gap-x-6 gap-y-3 @2xl:grid-cols-2 @5xl:grid-cols-3">
          {surfaces.map((token) => (
            <Swatch key={token} token={token} />
          ))}
          {borders.map((token) => (
            <Swatch key={token} token={token} />
          ))}
          {texts.map((token) => (
            <Swatch key={token} token={token} on="--surface-raised" />
          ))}
          {accents.map((token) => (
            <Swatch key={token} token={token} on="--surface-raised" />
          ))}
          <Swatch token="--brand-on-fill" on="--brand-fill" />
          <Swatch token="--brand-on-fill" on="--brand-fill-hover" />
          <Swatch token="--brand-on-fill" on="--brand-fill-active" />
        </div>
      </Section>

      <Section title={d('sectionType')}>
        <div className="flex flex-col gap-2">
          {typeScale.map(([name, metrics]) => (
            <div key={name} className="flex items-baseline gap-4">
              <span className="w-32 shrink-0 font-mono text-2xs text-fg-muted">
                {name} · {metrics}
              </span>
              <span className={`${name} min-w-0 truncate text-fg`}>{d('sampleText')}</span>
            </div>
          ))}
          <div className="flex items-baseline gap-4">
            <span className="w-32 shrink-0 font-mono text-2xs text-fg-muted">font-mono</span>
            <span className="min-w-0 truncate font-mono text-sm text-fg">
              GET /api/health 200 · MOB-1245 · 0O1lI
            </span>
          </div>
        </div>
      </Section>

      <Section title={d('sectionShape')}>
        <Row label="radius">
          {['rounded-xs', 'rounded-sm', 'rounded-md', 'rounded-lg', 'rounded-full'].map(
            (radius) => (
              <span key={radius} className="flex flex-col items-center gap-1.5">
                <span className={`size-10 border border-line-strong bg-panel ${radius}`} />
                <span className="font-mono text-2xs text-fg-muted">
                  {radius.replace('rounded-', '')}
                </span>
              </span>
            ),
          )}
        </Row>
        <Row label="spacing">
          {[1, 2, 3, 4, 6, 8, 12, 16].map((step) => (
            <span key={step} className="flex flex-col items-center gap-1.5">
              <span
                className="h-3 bg-line-strong"
                style={{ width: `calc(var(--spacing) * ${step})` }}
              />
              <span className="font-mono text-2xs text-fg-muted">{step}</span>
            </span>
          ))}
        </Row>
        <Row label="motion">
          {['motion-fast', 'motion-base', 'motion-slow'].map((motion) => (
            <span
              key={motion}
              tabIndex={0}
              className={`rounded-sm border border-line bg-panel px-2.5 py-1 font-mono text-2xs text-fg-secondary transition-colors hover:bg-raised hover:text-fg ${motion}`}
            >
              {motion}
            </span>
          ))}
        </Row>
      </Section>

      <Section title={d('sectionButtons')} lang="en">
        <Row label={d('stateDefault')}>
          <Button variant="primary">{d('statePrimary')}</Button>
          <Button>{d('stateSecondary')}</Button>
          <Button variant="ghost">{d('stateGhost')}</Button>
          <Button variant="danger">{d('stateDanger')}</Button>
          <Button icon={<Plus className="size-3.5" aria-hidden="true" />}>{d('addPanel')}</Button>
          <Button size="sm">{d('stateSmall')}</Button>
        </Row>
        <Row label={d('stateDisabled')}>
          <Button variant="primary" disabled>
            {d('statePrimary')}
          </Button>
          <Button disabled>{d('stateSecondary')}</Button>
          <Button variant="ghost" disabled>
            {d('stateGhost')}
          </Button>
          <Button variant="danger" disabled>
            {d('stateDanger')}
          </Button>
        </Row>
        <Row label={d('stateLoading')}>
          <Button variant="primary" loading>
            {d('statePrimary')}
          </Button>
          <Button loading>{d('stateSecondary')}</Button>
        </Row>
        <Row label="IconButton">
          <IconButton label={d('menuRename')}>
            <Pencil aria-hidden="true" />
          </IconButton>
          <IconButton label={d('menuDuplicate')} variant="outline">
            <Copy aria-hidden="true" />
          </IconButton>
          <IconButton label={d('menuRename')} pressed>
            <Pencil aria-hidden="true" />
          </IconButton>
          <IconButton label={d('menuDelete')} size="sm">
            <Trash2 aria-hidden="true" />
          </IconButton>
          <IconButton label={d('menuDelete')} disabled>
            <Trash2 aria-hidden="true" />
          </IconButton>
          <IconButton label={d('stateLoading')} loading>
            <Trash2 aria-hidden="true" />
          </IconButton>
        </Row>
      </Section>

      <Section title={d('sectionFields')} lang="en">
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          <Input
            label={d('sampleLabel')}
            hint={d('sampleHint')}
            placeholder={d('samplePlaceholder')}
            value={text}
            onChange={(event) => setText(event.target.value)}
            leading={<Search aria-hidden="true" />}
          />
          <Input
            label={d('sampleLabel')}
            error={d('sampleError')}
            value=""
            onChange={() => {}}
            placeholder={d('samplePlaceholder')}
          />
          <Input
            label={d('stateDisabled')}
            disabled
            value={d('stateDisabled')}
            onChange={() => {}}
          />
          <div className="flex flex-col gap-1.5">
            <span id="ds-select-label" className="text-xs font-medium text-fg-secondary">
              Select
            </span>
            <div className="flex flex-wrap gap-2">
              <Select
                aria-labelledby="ds-select-label"
                value={choice}
                onValueChange={(next) => setChoice(next)}
                options={options}
              />
              <Select
                aria-labelledby="ds-select-label"
                value={choice}
                onValueChange={(next) => setChoice(next)}
                options={options}
                disabled
              />
            </div>
          </div>
          <Textarea
            label="Textarea"
            hint={d('sampleHint')}
            placeholder={d('samplePlaceholder')}
            value={area}
            onChange={(event) => setArea(event.target.value)}
            rows={2}
          />
          <Textarea
            label={d('stateDisabled')}
            disabled
            value={d('stateDisabled')}
            onChange={() => {}}
            rows={2}
          />
        </div>
      </Section>

      {/* K-467: what every list page is made of. */}
      <Section title={d('sectionLists')} lang="en">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-lg font-semibold tracking-tight text-fg">{d('listTitle')}</span>
            <PageCount>{d('listCount')}</PageCount>
          </div>
          <PageToolbar>
            <div className="w-full @2xl:w-72">
              <SearchField
                aria-label={d('sampleLabel')}
                placeholder={d('samplePlaceholder')}
                value={search}
                onValueChange={setSearch}
                clearLabel={d('clearSearch')}
              />
            </div>
            <Select
              aria-label={d('sampleLabel')}
              prefix={d('sampleLabel')}
              className="h-9 pointer-coarse:h-10"
              value={choice}
              onValueChange={(next) => setChoice(next)}
              options={options}
            />
            <Segmented
              label={d('sampleLabel')}
              value={segment}
              onValueChange={setSegment}
              options={[
                { value: 'one', label: d('tabOne') },
                { value: 'two', label: d('tabTwo') },
              ]}
            />
            <ChipGroup label={d('sampleLabel')}>
              {options.map((option, at) => (
                <Chip
                  key={option.value}
                  pressed={chip === option.value}
                  onClick={() => setChip(option.value)}
                  count={String((at + 1) * 4)}
                >
                  {option.label}
                </Chip>
              ))}
            </ChipGroup>
          </PageToolbar>
          <div className={listCard}>
            <div aria-hidden="true" className={cx(listHead, LIST_COLUMNS)}>
              <span>{d('listColumnName')}</span>
              <span>{d('listColumnKey')}</span>
              <span>{d('listColumnState')}</span>
            </div>
            <ul aria-label={d('listTitle')}>
              {sampleRows.map(([name, key, tone]) => (
                <li key={key} className={cx(listRow, LIST_COLUMNS)}>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <a
                      href="#ds-list"
                      id={key === 'ornek-bir' ? 'ds-list' : undefined}
                      className={listTitle}
                    >
                      {d(name)}
                    </a>
                    <span className={listText}>{d('sampleHint')}</span>
                  </div>
                  <span className={listMono}>{key}</span>
                  <span className="min-w-0">
                    <StatusIndicator tone={tone} label={d('stateDefault')} />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </Section>

      <Section title={d('sectionOverlays')} lang="en">
        <Row>
          <Menu
            align="start"
            trigger={
              <Button icon={<Ellipsis className="size-3.5" aria-hidden="true" />}>
                {d('openMenu')}
              </Button>
            }
            items={[
              {
                id: 'rename',
                label: d('menuRename'),
                icon: <Pencil aria-hidden="true" />,
                shortcut: 'F2',
                onSelect: () => toast({ title: d('menuRename') }),
              },
              {
                id: 'duplicate',
                label: d('menuDuplicate'),
                icon: <Copy aria-hidden="true" />,
                onSelect: () => toast({ title: d('menuDuplicate') }),
              },
              { id: 'disabled', label: d('stateDisabled'), disabled: true, onSelect: () => {} },
              { separator: true, id: 'separator' },
              {
                id: 'delete',
                label: d('menuDelete'),
                icon: <Trash2 aria-hidden="true" />,
                danger: true,
                onSelect: () => toast({ tone: 'failure', title: d('menuDelete') }),
              },
            ]}
          />
          <Tooltip content={d('tooltipSample')} shortcut="⌘K" side="top">
            <Button>Tooltip</Button>
          </Tooltip>
          <Button onClick={() => setDialogOpen(true)}>{d('openDialog')}</Button>
          <Button onClick={() => setDrawerOpen(true)}>{d('openDrawer')}</Button>
          <Button
            onClick={() =>
              toast({ tone: 'success', title: d('toastTitle'), description: d('toastBody') })
            }
          >
            {d('showToast')}
          </Button>
          <Button
            onClick={() =>
              toast({ tone: 'failure', title: d('errorTitle'), description: d('errorBody') })
            }
          >
            {d('showErrorToast')}
          </Button>
        </Row>
        <Dialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          title={d('dialogTitle')}
          description={d('dialogBody')}
          closeLabel={t('common.close')}
          footer={
            <>
              <Button onClick={() => setDialogOpen(false)}>{t('common.cancel')}</Button>
              <Button variant="primary" onClick={() => setDialogOpen(false)}>
                {d('confirm')}
              </Button>
            </>
          }
        />
        <Drawer
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          title={d('drawerTitle')}
          side="right"
          closeLabel={t('common.close')}
        >
          <p className="p-4 text-sm text-fg-secondary">{d('drawerBody')}</p>
        </Drawer>
      </Section>

      <Section title={d('sectionStatus')} lang="en">
        <Row label="Badge">
          {tones.map(([tone, key]) => (
            <Badge key={tone} tone={tone}>
              {d(key)}
            </Badge>
          ))}
        </Row>
        <Row label="Badge · no dot">
          {tones.slice(0, 3).map(([tone, key]) => (
            <Badge key={tone} tone={tone} dot={false}>
              {d(key)}
            </Badge>
          ))}
          <Badge>{t('common.phase', { n: 3 })}</Badge>
        </Row>
        <Row label="Status">
          {tones.slice(0, 5).map(([tone, key]) => (
            <StatusIndicator key={tone} tone={tone} label={d(key)} pulse={tone === 'running'} />
          ))}
        </Row>
        <Row label="Status · pill">
          {tones.slice(0, 5).map(([tone, key]) => (
            <StatusIndicator
              key={tone}
              variant="pill"
              tone={tone}
              label={d(key)}
              pulse={tone === 'running'}
            />
          ))}
        </Row>
        <Row label="Kbd">
          <Kbd>⌘B</Kbd>
          <Kbd>Enter</Kbd>
          <Kbd>Shift+Enter</Kbd>
          <Kbd>Esc</Kbd>
        </Row>
      </Section>

      <Section title={d('sectionContainers')} lang="en">
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          <Panel
            title={d('panelTitle')}
            kicker={<span lang="en">kicker</span>}
            actions={
              <IconButton size="sm" label={d('menuRename')}>
                <Pencil aria-hidden="true" />
              </IconButton>
            }
          >
            <p className="text-sm text-fg-secondary">{d('panelBody')}</p>
          </Panel>
          <Panel flush>
            <Tabs value={tab} onValueChange={(value) => setTab(String(value))}>
              <TabList className="h-10 border-b border-line-subtle px-1.5">
                <Tab value="one">{d('tabOne')}</Tab>
                <Tab value="two">{d('tabTwo')}</Tab>
                <Tab value="three" disabled>
                  {d('tabThree')}
                </Tab>
              </TabList>
              <TabPanel value="one" className="p-4 text-sm text-fg-secondary">
                {d('tabOneBody')}
              </TabPanel>
              <TabPanel value="two" className="p-4 text-sm text-fg-secondary">
                {d('tabTwoBody')}
              </TabPanel>
            </Tabs>
          </Panel>
        </div>
        <div className="h-28 overflow-hidden rounded-md border border-line">
          <SplitGroup orientation="horizontal">
            <SplitPane minSize="20%" defaultSize="40%">
              <div className="flex h-full items-center justify-center bg-panel text-sm text-fg-secondary">
                {d('paneLeft')}
              </div>
            </SplitPane>
            <SplitHandle />
            <SplitPane minSize="20%">
              <div className="flex h-full items-center justify-center text-sm text-fg-secondary">
                {d('paneRight')}
              </div>
            </SplitPane>
          </SplitGroup>
        </div>
      </Section>

      <Section title={d('sectionStates')} lang="en">
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
          <div className="flex items-center justify-center rounded-md border border-line p-6">
            <EmptyState
              headingLevel={3}
              icon={<Inbox aria-hidden="true" />}
              kicker={<Badge>{t('common.phase', { n: 3 })}</Badge>}
              title={d('emptyTitle')}
              description={d('emptyBody')}
              actions={<Button>{d('confirm')}</Button>}
            />
          </div>
          <div className="flex items-center justify-center rounded-md border border-line p-6">
            <ErrorState
              title={d('errorTitle')}
              description={d('errorBody')}
              detail="internal_error · requestId: 0193-example"
              actions={<Button>{t('common.retry')}</Button>}
            />
          </div>
          <div
            className="flex flex-col gap-2.5 rounded-md border border-line p-4"
            role="status"
            aria-label={t('common.loading')}
          >
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-4/5" />
            <Skeleton className="h-3 w-2/3" />
          </div>
          <CodeBlock
            label="json"
            code={JSON.stringify({ status: 'ok', name: 'jarqa-studio' }, null, 2)}
            copyLabel={t('common.copy')}
            copiedLabel={t('common.copied')}
          />
        </div>
      </Section>
    </PageFrame>
  );
}
