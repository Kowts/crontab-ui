'use strict';

const { CronExpressionParser } = require('cron-parser');

const MAX_OCCURRENCES = 20000;

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function weekStart(value) {
  let date;
  if (value === undefined) {
    date = new Date();
  } else {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const [year, month, day] = value.split('-').map(Number);
    if (year < 1971 || year > 9998) return null;
    date = new Date(year, month - 1, day);
    if (dateKey(date) !== value) return null;
  }
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date;
}

function addDays(date, count) {
  const result = new Date(date);
  result.setDate(result.getDate() + count);
  return result;
}

function calendarWeek(jobs, start, limit = MAX_OCCURRENCES) {
  const days = Array.from({ length: 7 }, (_, index) => ({
    date: addDays(start, index),
    entries: [],
  }));
  const end = addDays(start, 7);
  let total = 0;
  let truncated = false;
  let invalid = 0;
  for (const job of jobs) {
    if (job.stopped || !job.saved || job.needsPublishReview || job.schedule === '@reboot') continue;
    let expression;
    try {
      expression = CronExpressionParser.parse(job.schedule, {
        currentDate: new Date(start.getTime() - 1000),
        endDate: new Date(end.getTime() - 1),
      });
    } catch (error) {
      console.warn(`Calendar: invalid schedule for task ${job._id}: ${error.message}`);
      invalid += 1;
      continue;
    }
    const groups = new Map();
    while (expression.hasNext()) {
      if (total >= limit) {
        truncated = true;
        break;
      }
      const occurrence = expression.next().toDate();
      const key = dateKey(occurrence);
      const group = groups.get(key);
      if (group) {
        group.last = occurrence;
        group.count += 1;
      } else {
        groups.set(key, {
          name: job.name || job._id,
          processCode: job.process_code || null,
          first: occurrence,
          last: occurrence,
          count: 1,
          seconds: job.schedule.trim().split(/\s+/).length === 6,
        });
      }
      total += 1;
    }
    for (const day of days) {
      const group = groups.get(dateKey(day.date));
      if (group) day.entries.push(group);
    }
    if (truncated) break;
  }
  for (const day of days) day.entries.sort((a, b) => a.first - b.first || a.name.localeCompare(b.name));
  return { days, total, truncated, invalid };
}

module.exports = { addDays, calendarWeek, dateKey, weekStart };
