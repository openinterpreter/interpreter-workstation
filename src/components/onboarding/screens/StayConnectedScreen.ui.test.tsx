import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';

const setFooterConfig = vi.hoisted(() => vi.fn());
vi.mock('../OnboardingContext', () => ({
  useOnboarding: () => ({ currentStep: 9, setFooterConfig }),
}));

import { StayConnectedScreen } from './StayConnectedScreen';

test('disabled newsletter keeps social links and Continue without storing a prefilled email', () => {
  const save = vi.fn();
  const next = vi.fn();
  render(<StayConnectedScreen authenticatedEmail="fixture@example.invalid" onEmailSubmit={save} onNext={next} />);

  expect(screen.getByText('Follow us on X')).toBeVisible();
  expect(screen.getByText('Subscribe on YouTube')).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Subscribe' })).toBeNull();
  expect(screen.queryByText(/let you know|subscribed for updates/i)).toBeNull();
  const footer = setFooterConfig.mock.lastCall?.[0];
  expect(footer).toMatchObject({ continueLabel: 'Continue', continueHotkeyEnabled: true });
  footer.continueAction();
  expect(next).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});

test('a configured community newsletter can still subscribe explicitly with Enter', async () => {
  const user = userEvent.setup();
  const subscribe = vi.fn(async () => {});
  const save = vi.fn();
  const next = vi.fn();
  render(<StayConnectedScreen onNewsletterSubscribe={subscribe} onEmailSubmit={save} onNext={next} />);

  await user.type(screen.getByRole('textbox'), 'fixture@example.invalid');
  expect(subscribe).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  expect(await screen.findByText('Subscribed')).toBeVisible();
  expect(subscribe).toHaveBeenCalledExactlyOnceWith('fixture@example.invalid');
  expect(save).toHaveBeenCalledExactlyOnceWith('fixture@example.invalid');
  expect(next).not.toHaveBeenCalled();
});
