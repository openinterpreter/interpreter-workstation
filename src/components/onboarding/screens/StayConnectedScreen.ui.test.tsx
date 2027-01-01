import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { distributionProductConfig as product } from '../../../../shared/productConfig';
import official from '../../../../distribution/product.official.json';
import { getNewsletter } from '../../../ipc';
import { StayConnectedScreen } from './StayConnectedScreen';

const setFooterConfig = vi.hoisted(() => vi.fn());
vi.mock('../OnboardingContext', () => ({
  useOnboarding: () => ({ currentStep: 9, setFooterConfig }),
}));

const config = { id: product.id, newsletterUrl: product.newsletterUrl };
const email = 'fixture@example.invalid';
const footer = () => setFooterConfig.mock.lastCall?.[0];
const button = () => screen.getByRole('button', { name: 'Subscribe' });
const consent = () => screen.getByRole('checkbox');
beforeEach(() => {
  Object.assign(product, { id: official.distribution.id, newsletterUrl: official.distribution.newsletterUrl });
});
afterEach(() => { Object.assign(product, config); });

test('no browser fallback or collection without a native subscription bridge', () => {
  expect(getNewsletter()).toBeUndefined();
  const next = vi.fn();
  render(<StayConnectedScreen onNext={next} />);
  expect(screen.getByText('Follow us on X')).toBeVisible();
  expect(screen.getByText('Subscribe on YouTube')).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(footer()).toMatchObject({ continueLabel: 'Continue', continueHotkeyEnabled: true });
  footer().continueAction();
  expect(next).toHaveBeenCalledOnce();
});

test('typing, blur, ordinary Enter, edits, and Skip never opt in or retain an address', async () => {
  const user = userEvent.setup();
  const subscribe = vi.fn();
  const next = vi.fn();
  const view = <StayConnectedScreen onNewsletterSubscribe={subscribe} onNext={next} />;
  const { unmount } = render(view);
  expect(screen.getByText(/updates are optional/)).toBeVisible();
  expect(screen.getByText(/privately with Google.*help@openinterpreter.com/)).toBeVisible();
  const input = screen.getByRole('textbox');
  await waitFor(() => expect(input).toHaveFocus());
  expect(consent()).not.toBeChecked();
  await user.type(input, email);
  expect(button()).toBeDisabled();
  await user.tab();
  await user.keyboard(' ');
  expect(consent()).toBeChecked();
  await user.click(input);
  await user.keyboard('{Enter}');
  fireEvent.keyDown(window, { key: 'Enter' });
  await user.type(input, 'x');
  expect(consent()).not.toBeChecked();
  await user.click(consent());
  expect(footer().continueLabel).toBe('Skip');
  footer().continueAction();
  expect(next).toHaveBeenCalledOnce();
  unmount();
  render(view);
  expect(screen.getByRole('textbox')).toHaveValue('');
  expect(consent()).not.toBeChecked();
  expect(subscribe).not.toHaveBeenCalled();
});

test('only deliberate keyboard activation submits, locks the pending address and allows advancing', async () => {
  const user = userEvent.setup();
  let finish!: (status: 'accepted') => void;
  const subscribe = vi.fn(() => new Promise<'accepted'>(resolve => { finish = resolve; }));
  const next = vi.fn();
  render(<StayConnectedScreen onNewsletterSubscribe={subscribe} onNext={next} />);
  const input = screen.getByRole('textbox');
  await user.type(input, email);
  await user.click(consent());
  await user.tab();
  expect(button()).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(input).toBeDisabled();
  expect(consent()).toBeDisabled();
  await user.type(input, 'edit');
  expect(input).toHaveValue(email);
  await user.click(screen.getByText('Subscribing...'));
  expect(subscribe).toHaveBeenCalledExactlyOnceWith({ email, consent: true, locale: 'en' });
  expect(screen.queryByText(/was accepted/)).toBeNull();
  footer().continueAction();
  expect(next).toHaveBeenCalledOnce();
  await act(async () => finish('accepted'));
  expect(screen.getByRole('status')).toHaveTextContent('Your signup request was accepted.');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(next).toHaveBeenCalledOnce();
});

test.each([
  ['failed', /couldn’t confirm/], ['limited', /Too many/], ['unavailable', /unavailable/],
  ['rejected', /couldn’t confirm/],
] as const)('handles %s without retrying or blocking progress', async (status, message) => {
  const user = userEvent.setup();
  const subscribe = vi.fn().mockResolvedValue(status);
  if (status === 'rejected') subscribe.mockRejectedValueOnce(new Error('synthetic detail'));
  const next = vi.fn();
  render(<StayConnectedScreen onNewsletterSubscribe={subscribe} onNext={next} />);
  const input = screen.getByRole('textbox');
  await user.type(input, 'bad..alias@example.invalid');
  await user.click(consent());
  expect(button()).toBeDisabled();
  await user.clear(input);
  await user.type(input, email);
  await user.click(consent());
  await user.dblClick(button());
  expect(screen.getByRole('status')).toHaveTextContent(message);
  expect(screen.queryByText(/synthetic detail|was accepted/)).toBeNull();
  if (status === 'unavailable') expect(screen.queryByRole('textbox')).toBeNull();
  else expect(consent()).not.toBeChecked();
  footer().continueAction();
  expect(next).toHaveBeenCalledOnce();
  expect(subscribe).toHaveBeenCalledOnce();
});
