import { expect, test } from 'vitest';
import * as series from './series';
import type { UsageRow } from '../data/cache';
const row = (date: string, seconds: number, bundleId = 'a'): UsageRow => ({
	date,
	seconds,
	bundleId,
	device: 'phone',
	source: 'screentime'
});

test('uses fourteen calendar days of pre-window history and never future readings', () => {
	const rows = series.dateRange('2026-07-01', '2026-07-16').map((d, i) => row(d, (i + 1) * 3600));
	expect(series.rollingUsageAverage(rows, ['2026-07-15'], 'day', '2026-07-15')).toEqual([
		8.5 * 3600
	]);
	expect(series.rollingUsageAverage(rows, ['2026-07-13'], 'week', '2026-07-15')).toEqual([
		8.5 * 3600 * 7
	]);
	expect(series.rollingUsageAverage(rows, ['2026-07'], 'month', '2026-07-15')).toEqual([
		8.5 * 3600 * (365.25 / 12)
	]);
});

test('shortens initial history but leaves an unmeasured calendar-day gap unavailable across DST', () => {
	const rows = [row('2026-03-07', 7200), row('2026-03-08', 14400), row('2026-03-10', 28800)];
	expect(
		series.rollingUsageAverage(
			rows,
			['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10'],
			'day',
			'2026-03-10'
		)
	).toEqual([7200, 10800, null, null]);
	expect(series.rollingUsageAverage([], ['2026-03-10'], 'day', '2026-03-10')).toEqual([null]);
});

test('uses zero selected-app usage on measured days and preserves source/device election', () => {
	const rows = [row('2026-03-07', 7200), row('2026-03-08', 14400), row('2026-03-09', 7200, 'b')];
	expect(
		series.rollingUsageAverage(rows, ['2026-03-09'], 'day', '2026-03-09', (b) => b, ['a'])
	).toEqual([7200]);
	const elected = series.electUsage(
		[
			row('2026-03-07', 7200),
			{ ...row('2026-03-07', 3600), source: 'infocus' },
			{ ...row('2026-03-07', 100000), device: 'mac' }
		],
		(d) => d
	);
	expect(
		series.rollingUsageAverage(
			series.filterRows(elected.apps, { devices: ['phone'] }),
			['2026-03-07'],
			'day',
			'2026-03-07'
		)
	).toEqual([7200]);
});
