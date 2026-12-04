import { describe, expect, it } from 'vitest';
import { shownAlert, tabFor } from './alerts-selection';

const a = (id: string) => ({ id });

describe('tabFor', () => {
  it('finds the list an alert is in, once both are loaded', () => {
    expect(tabFor('x', [a('x')], [])).toBe('open');
    expect(tabFor('y', [a('x')], [a('y')])).toBe('resolved');
    expect(tabFor('z', [a('x')], [a('y')])).toBeUndefined();
    expect(tabFor('y', undefined, [a('y')])).toBeUndefined();
    expect(tabFor(undefined, [], [])).toBeUndefined();
  });
});

describe('shownAlert', () => {
  it('keeps an explicit older link instead of substituting an unrelated alert, and advances when moved to the other tab', () => {
    expect(shownAlert('b', [a('a'), a('b')], [])).toBe('b');
    expect(shownAlert('moved', [a('a'), a('b')], [a('moved')])).toBe('a');
    expect(shownAlert('older-beyond-200', [a('a'), a('b')], [])).toBe('older-beyond-200');
    expect(shownAlert(undefined, [a('a')], [])).toBe('a');
    expect(shownAlert(undefined, [], [])).toBeUndefined();
  });
});
