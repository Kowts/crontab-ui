'use strict';

/* global describe, it, expect */
const { spawnSync } = require('child_process');
const { addDays, calendarWeek, dateKey, weekStart } = require('../lib/calendar');

describe('Weekly calendar', () => {
  it('uses a Monday start and rejects invalid dates', () => {
    expect(dateKey(weekStart('2026-12-20'))).toBe('2026-12-14');
    expect(dateKey(addDays(weekStart('2026-12-14'), 7))).toBe('2026-12-21');
    expect(weekStart('2026-02-30')).toBeNull();
    expect(weekStart(['2026-12-14'])).toBeNull();
  });

  it('groups occurrences by task and day, excluding unpublished, paused and startup tasks', () => {
    const active = { _id: 'a', name: 'Active', schedule: '0 10,11 * * *', saved: true };
    const result = calendarWeek([
      active,
      { ...active, _id: 'paused', stopped: true },
      { ...active, _id: 'local', saved: false },
      { ...active, _id: 'review', needsPublishReview: true },
      { ...active, _id: 'startup', schedule: '@reboot' },
      { ...active, _id: 'once', name: 'Midnight', schedule: '0 0 * * 1' },
    ], weekStart('2026-12-14'));
    expect(result.total).toBe(15);
    expect(result.days[0].entries.map((entry) => [entry.name, entry.count, entry.first.getHours(), entry.last.getHours()]))
      .toEqual([['Midnight', 1, 0, 0], ['Active', 2, 10, 11]]);
    expect(result.days[6].entries[0].count).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it('reports an incomplete calculation instead of pretending the limit is a full count', () => {
    const result = calendarWeek([{ _id: 'frequent', schedule: '* * * * * *', saved: true }],
      weekStart('2026-12-14'), 3);
    expect(result.total).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.days[0].entries[0]).toMatchObject({ count: 3, seconds: true });
  });

  it('does not report truncation when the count exactly reaches the limit', () => {
    const result = calendarWeek([{ _id: 'once', schedule: '0 9 * * 1', saved: true }],
      weekStart('2026-12-14'), 1);
    expect(result.total).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it('keeps local day boundaries across daylight saving time', () => {
    const script = `
      const {calendarWeek, weekStart} = require('./lib/calendar');
      const result = calendarWeek([{_id:'a', schedule:'0 0 * * *', saved:true}], weekStart('2026-03-23'));
      console.log(JSON.stringify(result.days.map(day => day.entries.length)));
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: process.cwd(), env: { ...process.env, TZ: 'Europe/Lisbon' }, encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });
});
