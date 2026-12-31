import { appBuildWarningText, type TestRun } from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { appBuildInfo, runAppBuild } from '../test/appBuilds';
import { testRun } from '../test/runs';
import { RunAppBuilds } from './RunAppBuilds';

const mount = (over: Partial<TestRun> = {}) =>
  render(<RunAppBuilds run={testRun('run-1', over)} />);

describe('"Test edilen uygulama" of a run', () => {
  it('is not there for a run without the field, nor for an empty list', () => {
    expect(testRun().appBuilds).toBeUndefined();
    const { unmount } = mount();
    expect(screen.queryByTestId('run-app-builds')).toBeNull();
    unmount();
    mount({ appBuilds: [] });
    expect(screen.queryByTestId('run-app-builds')).toBeNull();
  });

  it('shows build number, version, branch, commit, package, source, issue and device', () => {
    const warning = { code: 'yorumdakinden_yeni' as const, buildNumbers: [11409] };
    mount({ appBuilds: [runAppBuild({ warnings: [warning] })] });
    const row = screen.getByTestId('run-app-builds');
    for (const text of [
      'Test edilen uygulama',
      'ornek-android #11937',
      '6.1.8 (579)',
      'feature/ORN-42',
      'abcdef012345',
      'com.ornek.test',
      'İşin kendi linki',
      'ORN-42',
      'ornek-emulator',
      appBuildWarningText(warning),
    ])
      expect(row.textContent).toContain(text);
  });

  it('leaves the device out when the record has none', () => {
    mount({ appBuilds: [runAppBuild({ device: null })] });
    expect(screen.getByTestId('run-app-builds').textContent).not.toContain('Cihaz');
  });

  it('shows every build of the run', () => {
    mount({
      appBuilds: [
        runAppBuild(),
        runAppBuild({ appBuildId: 'app-build-2', build: appBuildInfo({ buildNumber: 11940 }) }),
      ],
    });
    const items = within(screen.getByTestId('run-app-builds')).getAllByTestId('run-app-build');
    expect(items.map((item) => /#\d+/.exec(item.textContent ?? '')?.[0])).toEqual([
      '#11937',
      '#11940',
    ]);
  });
});
