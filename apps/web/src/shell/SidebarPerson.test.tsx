import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { t } from '../i18n';
import { SidebarPerson } from './SidebarPerson';

afterEach(() => useConnection.setState(initialConnectionState));

describe('K-450: the foot of the sidebar', () => {
  it('names the person, their role and the connection state', () => {
    render(<SidebarPerson user={{ name: 'ayse yilmaz', role: 'tester' }} />);
    expect(screen.getByTestId('sidebar-user').textContent).toContain('ayse yilmaz');
    expect(screen.getByTestId('sidebar-role').textContent).toContain(t('roles.tester'));
    expect(screen.getByTestId('sidebar-role').getAttribute('data-role')).toBe('tester');
    expect(screen.getByTestId('sidebar-person').textContent).toContain('AY');
    expect(screen.getByTestId('sidebar-connection').textContent).toBe(t('connection.connecting'));
  });

  it('without roles only an administrator carries a label', () => {
    const { rerender } = render(<SidebarPerson user={{ name: 'sahip', admin: true }} />);
    expect(screen.getByTestId('sidebar-role').textContent).toContain(t('topbar.admin'));
    rerender(<SidebarPerson user={{ name: 'biri' }} />);
    expect(screen.queryByTestId('sidebar-role')).toBeNull();
    expect(screen.getByTestId('sidebar-user').textContent).toContain('biri');
  });

  it('K-451 collapsed: the initials and the dot; the name, the role and the state are still read out', () => {
    render(<SidebarPerson user={{ name: 'ayse yilmaz', role: 'tester' }} collapsed />);
    const foot = screen.getByTestId('sidebar-person');
    expect(screen.getByTestId('sidebar-person-avatar').textContent).toContain('AY');
    expect(screen.getByTestId('sidebar-user').textContent).toContain('ayse yilmaz');
    expect(screen.getByTestId('sidebar-role').textContent).toContain(t('roles.tester'));
    expect(screen.getByTestId('sidebar-user').closest('.sr-only')).not.toBeNull();
    expect(screen.getByTestId('sidebar-connection').textContent).toBe(t('connection.connecting'));
    expect(foot.querySelector('[data-testid="sidebar-connection"] .sr-only')).not.toBeNull();
  });

  it('without an identity (local) there is no person: only the connection state, nothing invented', () => {
    useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
    render(<SidebarPerson user={null} />);
    expect(screen.queryByTestId('sidebar-user')).toBeNull();
    expect(screen.queryByTestId('sidebar-role')).toBeNull();
    expect(screen.getByTestId('sidebar-person').textContent).toBe(t('connection.connected'));
    expect(screen.getByTestId('sidebar-connection').getAttribute('data-state')).toBe('connected');
  });
});
