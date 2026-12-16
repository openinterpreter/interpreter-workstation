import { render } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import { SimpleWhatsNew } from './SimpleWhatsNew';

describe('SimpleWhatsNew', () => {
  test('renders nothing and reports false now that WhatsNewModal handles changelogs', () => {
    const visible = vi.fn();
    const { container } = render(<SimpleWhatsNew firstRunSession={false} onVisibilityChange={visible} />);
    expect(container).toBeEmptyDOMElement();
    expect(visible).toHaveBeenCalledWith(false);
  });
});
