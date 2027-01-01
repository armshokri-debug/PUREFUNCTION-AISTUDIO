import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DayCoachName } from '../../components/WorkoutCoachAttribution';

const text = (labels?: Parameters<typeof DayCoachName>[0]['labels']) =>
  renderToStaticMarkup(createElement(DayCoachName, { labels })).replace(/<[^>]+>/g, '');
const row = { id: 'w', createdBy: 'Daniel', updatedBy: 'Daniel', completedBy: null };

describe('coach name on each calendar day', () => {
  it('shows who created the day, and a different last editor', () => {
    expect(text(row)).toBe('Created by Daniel');
    expect(text({ ...row, updatedBy: 'Hamoon' })).toBe('Created by Daniel · Edited by Hamoon');
  });
  it('never invents a name', () => {
    expect(text()).toBe('');
    expect(text({ ...row, createdBy: null, updatedBy: 'Hamoon' })).toBe('Coach name not set');
  });
});
