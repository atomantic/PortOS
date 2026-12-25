import { describe, it, expect } from 'vitest';
import { OPTIONAL_NAV_DOMAIN_IDS } from '../../lib/firstRunMissions.js';
import * as widgetRegistry from './widgetRegistry.jsx';

describe('widgetRegistry', () => {
  it('exports WIDGETS and WIDGETS_BY_ID', () => {
    expect(Array.isArray(widgetRegistry.WIDGETS)).toBe(true);
    expect(widgetRegistry.WIDGETS.length).toBeGreaterThan(0);
    expect(widgetRegistry.WIDGETS_BY_ID).toBeDefined();

    for (const widget of widgetRegistry.WIDGETS) {
      expect(widget.id).toBeDefined();
      expect(widget.label).toBeDefined();
      expect(widget.Component).toBeDefined();
      expect(Object.keys(widgetRegistry.WIDTH_TO_COLS)).toContain(widget.width);
      expect(widgetRegistry.WIDGETS_BY_ID[widget.id]).toBe(widget);
    }
  });

  it('exports FALLBACK_LAYOUT with expected shape and registered widgets', () => {
    expect(widgetRegistry.FALLBACK_LAYOUT).toEqual({
      id: '_fallback',
      name: 'Default (offline)',
      builtIn: true,
      widgets: ['apps', 'cos', 'upcoming-tasks', 'system-health'],
    });
    for (const id of widgetRegistry.FALLBACK_LAYOUT.widgets) {
      expect(widgetRegistry.WIDGETS_BY_ID[id]).toBeDefined();
    }
  });

  it('exports grid conversion constants', () => {
    expect(widgetRegistry.WIDTH_TO_COLS).toEqual({
      full: 12,
      half: 6,
      third: 4,
      quarter: 3,
    });
    expect(widgetRegistry.GRID_COLS).toBe(12);
    expect(widgetRegistry.GRID_DEFAULT_H).toBe(4);
  });

  it('marks review-hub as a hidden legacy alias of actions', () => {
    const actions = widgetRegistry.WIDGETS_BY_ID.actions;
    const reviewHub = widgetRegistry.WIDGETS_BY_ID['review-hub'];
    expect(actions).toBeDefined();
    expect(actions.hidden).toBeFalsy();
    expect(reviewHub).toBeDefined();
    expect(reviewHub.hidden).toBe(true);
    expect(reviewHub.Component).toBe(actions.Component);
  });

  it('does not export deprecated WIDTH_CLASS', () => {
    expect(widgetRegistry.WIDTH_CLASS).toBeUndefined();
  });

  it('uses valid optional nav domain ids on domain-gated widgets and leaves core widgets ungated', () => {
    const validDomains = new Set(OPTIONAL_NAV_DOMAIN_IDS);
    for (const widget of widgetRegistry.WIDGETS) {
      if (widget.domain !== undefined) {
        expect(validDomains.has(widget.domain)).toBe(true);
      }
    }

    for (const coreId of ['actions', 'apps', 'system-health', 'network-exposure', 'backup', 'goal-progress', 'quick-stats', 'active-processing']) {
      expect(widgetRegistry.WIDGETS_BY_ID[coreId]?.domain).toBeUndefined();
    }

    expect(widgetRegistry.WIDGETS_BY_ID['creative-in-progress'].domain).toBe('create');
    expect(widgetRegistry.WIDGETS_BY_ID['quick-brain'].domain).toBe('brain');
    expect(widgetRegistry.WIDGETS_BY_ID['open-threads'].domain).toBe('brain');
    expect(widgetRegistry.WIDGETS_BY_ID.cos.domain).toBe('cos');
    expect(widgetRegistry.WIDGETS_BY_ID['upcoming-tasks'].domain).toBe('cos');
    expect(widgetRegistry.WIDGETS_BY_ID['quick-task'].domain).toBe('cos');
    expect(widgetRegistry.WIDGETS_BY_ID['while-away'].domain).toBe('cos');
    expect(widgetRegistry.WIDGETS_BY_ID['decision-log'].domain).toBe('cos');
    expect(widgetRegistry.WIDGETS_BY_ID['today-agenda'].domain).toBe('calendar');
    expect(widgetRegistry.WIDGETS_BY_ID['death-clock'].domain).toBe('health');
    expect(widgetRegistry.WIDGETS_BY_ID['meatspace-streak'].domain).toBe('health');
    expect(widgetRegistry.WIDGETS_BY_ID['daily-post'].domain).toBe('brain-training');
  });
});
