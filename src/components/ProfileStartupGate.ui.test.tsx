import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { createDefaultOnboardingState } from '../../shared/types/onboardingState';
import { ProfileStartupGate } from './ProfileStartupGate';

const pending = createDefaultOnboardingState();
const complete = { ...pending, completed: true };

function renderGate(load: () => Promise<{ state: typeof pending }>, skip = false) {
  const content = vi.fn((setup: boolean) => <div>{setup ? 'New setup' : 'Workspace'}</div>);
  render(<ProfileStartupGate load={load} skip={skip}>{content}</ProfileStartupGate>);
  return content;
}

test('a failed read keeps providers and setup unmounted until retry succeeds', async () => {
  let resolveRead!: (result: { state: typeof pending }) => void;
  const retry = new Promise<{ state: typeof pending }>(resolve => { resolveRead = resolve; });
  const load = vi.fn().mockRejectedValueOnce(new Error('synthetic private input')).mockReturnValueOnce(retry);
  const content = renderGate(load);
  expect(await screen.findByRole('alert')).not.toHaveTextContent('synthetic private input');
  expect(content).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(screen.getByRole('status')).toBeVisible();
  expect(content).not.toHaveBeenCalled();
  resolveRead({ state: complete });
  expect(await screen.findByText('Workspace')).toBeVisible();
  expect(screen.queryByText('New setup')).toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
});

test('invalid and newer responses keep recovery available until valid incomplete progress arrives', async () => {
  const load = vi.fn()
    .mockResolvedValueOnce({ state: { ...pending, completed: 'false' } })
    .mockResolvedValueOnce({ state: { ...complete, version: 99 } })
    .mockResolvedValueOnce({ state: pending });
  const content = renderGate(load);
  for (let i = 0; i < 2; i++) {
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(content).not.toHaveBeenCalled();
    fireEvent.click(retry);
  }
  expect(await screen.findByText('New setup')).toBeVisible();
});

test('a new profile opens setup', async () => {
  renderGate(async () => ({ state: pending }));
  expect(await screen.findByText('New setup')).toBeVisible();
});

test('marketing demos still bypass the profile read', () => {
  const load = vi.fn();
  renderGate(load, true);
  expect(screen.getByText('Workspace')).toBeVisible();
  expect(load).not.toHaveBeenCalled();
});
