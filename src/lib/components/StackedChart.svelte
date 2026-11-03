<script lang="ts">
	import { onMount } from 'svelte';
	import {
		Chart,
		BarController,
		BarElement,
		LineController,
		LineElement,
		PointElement,
		CategoryScale,
		LinearScale,
		TimeScale,
		Tooltip,
		Legend,
		Filler,
		type Plugin,
		type ChartDataset
	} from 'chart.js';
	import 'chartjs-adapter-dayjs-4';
	import dayjs from 'dayjs';
	import * as MarkerTooltip from '$lib/components/ui/tooltip';
	import { markerBucketIndex, markerLabelBounds, assignLane, type Marker } from '$lib/viz/markers';
	import type { StackedSeries, Bucket } from '$lib/viz/series';
	import { readChartTheme, type ChartTheme } from '$lib/viz/theme';
	import { appColor, paletteIndex, formatDuration } from '$lib/viz/format';
	import { iconUrl } from '$lib/viz/icons.svelte';
	import { clockHour, sessionTime, type Timeline } from '$lib/viz/rhythm';

	Chart.register(
		BarController,
		BarElement,
		LineController,
		LineElement,
		PointElement,
		CategoryScale,
		LinearScale,
		TimeScale,
		Tooltip,
		Legend,
		Filler
	);

	interface Props {
		data: StackedSeries;
		/** Per-bucket equivalent of the filtered trailing daily mean, in seconds. */
		average?: (number | null)[];
		kind: 'stacked-bar' | 'line';
		/** Time bucket the data arrived in - drives the x axis and tooltip titles. */
		bucket?: Bucket;
		/** Series label prettifier (bundle id -> app name). */
		labelFor?: (key: string) => string;
		/** Display key -> raw bundle id, for App Store icon lookup. */
		rawFor?: Record<string, string>;
		/** Pass markers filtered to the selected date window (before bucketing). */
		markers?: Marker[];
		hourly?: boolean;
		timeline?: Timeline;
		deviceLabel?: (id: string) => string;
		onToggle?: (key: string) => void;
		timeZone?: string;
	}
	const {
		data,
		average = [],
		kind,
		bucket = 'day',
		labelFor = (k) => k,
		rawFor = {},
		markers = [],
		hourly = false,
		timeline,
		deviceLabel = (id) => id,
		onToggle,
		timeZone = 'UTC'
	}: Props = $props();

	const showAverage = $derived(
		!hourly && !timeline && average.length === data.dates.length && average.some((v) => v !== null)
	);
	const averageLabel = $derived(
		bucket === 'day'
			? '14-day average'
			: `14-day average (${bucket === 'week' ? 'weekly' : 'monthly'} equivalent)`
	);
	let canvas: HTMLCanvasElement;
	let chart: Chart | null = null;
	let markerLabels = $state<
		{ key: number; x: number; top: number; left: number; width: number; events: Marker[] }[]
	>([]);
	const visibleMarkers = $derived(
		hourly ? [] : markers.filter((m) => markerBucketIndex(m.date, data.dates, bucket) >= 0)
	);
	const markerTooltip = (items: { dataIndex: number }[]) =>
		visibleMarkers
			.filter((m) => markerBucketIndex(m.date, data.dates, bucket) === items[0]?.dataIndex)
			.map((m) => `${m.date}: ${m.title}`);

	function markerPlugin(theme: ChartTheme): Plugin {
		let positions: typeof markerLabels = [];
		return {
			id: 'eventMarkers',
			afterLayout(c) {
				const grouped = new Map<number, Marker[]>();
				for (const marker of visibleMarkers) {
					const day = timeline?.days.find((d) => d.date === marker.date);
					const i = day
						? day.x + day.width / 2
						: markerBucketIndex(marker.date, data.dates, bucket);
					grouped.set(i, [...(grouped.get(i) ?? []), marker]);
				}
				const placed: { lane: number; left: number; right: number }[] = [];
				positions = [];
				for (const [i, events] of [...grouped].sort((a, b) => a[0] - b[0])) {
					const x = c.scales.x.getPixelForValue(
						timeline ? i : bucket === 'month' ? i : dayjs(data.dates[i]).valueOf()
					);
					if (x < c.chartArea.left || x > c.chartArea.right) continue;
					const label = events[0].title + (events.length > 1 ? ` (+${events.length - 1})` : '');
					c.ctx.save();
					c.ctx.font = `12px ${getComputedStyle(c.canvas).fontFamily}`;
					const { left, width } = markerLabelBounds(
						x,
						c.ctx.measureText(label).width,
						c.chartArea.left,
						c.chartArea.right
					);
					c.ctx.restore();
					const lane = assignLane(placed, left - 4, left + width + 4);
					placed.push({ lane, left: left - 4, right: left + width + 4 });
					positions.push({ key: i, x, top: lane * 26 + 2, left, width, events });
				}
				// Bound chart headroom; the expandable list retains every dense marker.
				markerLabels = positions.filter((p) => p.top < 78);
			},
			afterDatasetsDraw(c) {
				c.ctx.save();
				c.ctx.strokeStyle = theme.mutedInk;
				c.ctx.lineWidth = 1;
				c.ctx.setLineDash([4, 4]);
				for (const p of positions) {
					c.ctx.beginPath();
					c.ctx.moveTo(p.x, p.top < 78 ? p.top + 24 : c.chartArea.top);
					c.ctx.lineTo(p.x, c.chartArea.bottom);
					c.ctx.stroke();
				}
				c.ctx.restore();
			}
		};
	}

	// Chart.js cost scales with DATASET count, not data volume: past this many
	// series, per-app datasets get quadratically slow (451 series took ~5s a
	// render). Above it we switch to rank-level floating bars - every app still
	// gets its own true segment, but datasets = max apps per day (~50).
	const MANY_SERIES = 30;

	// App icons as tiny canvases: Chart.js draws image point styles at their
	// natural size, so pre-render at legend size; repaint when the image lands.
	// Repaints coalesce into one rAF - hundreds of icons landing must not each
	// trigger a full chart update.
	const iconCanvases = new Map<string, HTMLCanvasElement>();
	let repaintQueued = false;
	function scheduleRepaint(): void {
		if (repaintQueued) return;
		repaintQueued = true;
		requestAnimationFrame(() => {
			repaintQueued = false;
			chart?.update('none');
		});
	}
	function iconCanvas(url: string): HTMLCanvasElement {
		let c = iconCanvases.get(url);
		if (c) return c;
		c = document.createElement('canvas');
		c.width = 14;
		c.height = 14;
		iconCanvases.set(url, c);
		const img = new Image();
		img.onload = () => {
			c!.getContext('2d')?.drawImage(img, 0, 0, 14, 14);
			scheduleRepaint();
		};
		img.src = url;
		return c;
	}
	const pointStyle = (key: string): HTMLCanvasElement | 'rectRounded' => {
		const url = iconUrl(key, rawFor[key] ?? key);
		return url ? iconCanvas(url) : 'rectRounded';
	};

	// Day/week keep a continuous time axis with week-anchored 'MMM D' ticks;
	// month labels each bar 'MMM YYYY' - same scheme as the burndown chart, so
	// the axis reads nicely for any range/bucket combination.
	function xScale(theme: ChartTheme, stacked: boolean) {
		const common = {
			stacked,
			grid: { display: false },
			border: { color: theme.gridline },
			ticks: {
				color: theme.mutedInk,
				maxRotation: 0,
				autoSkip: true,
				maxTicksLimit: 10,
				font: { size: 11 }
			}
		};
		if (hourly)
			return {
				...common,
				type: 'category' as const,
				title: { display: true, text: 'Hour of day', color: theme.mutedInk }
			};
		if (bucket === 'month') {
			return {
				...common,
				type: 'category' as const,
				ticks: {
					...common.ticks,
					callback(this: { getLabelForValue(v: number): string }, value: number) {
						return dayjs(this.getLabelForValue(value)).format('MMM YYYY');
					}
				}
			};
		}
		return {
			...common,
			type: 'time' as const,
			offset: true,
			time: {
				unit: 'week' as const,
				displayFormats: { day: 'MMM D', week: 'MMM D', month: 'MMM YYYY' }
			}
		};
	}

	function scaleOptions(theme: ChartTheme, stacked: boolean) {
		return {
			x: xScale(theme, stacked),
			y: {
				stacked,
				beginAtZero: true,
				grid: { color: theme.gridline, lineWidth: 1 },
				border: { display: false },
				ticks: {
					color: theme.mutedInk,
					font: { size: 11 },
					callback: (value: string | number) => `${value}h`
				}
			}
		};
	}

	// Bucket-appropriate tooltip title from the ORIGINAL label (the time axis
	// would otherwise render a verbose datetime).
	const tooltipTitle = (items: { dataIndex: number }[]): string => {
		const raw = data.dates[items[0]?.dataIndex ?? -1];
		if (!raw) return '';
		if (hourly) return `${raw} - ${clockHour((items[0]?.dataIndex ?? 0) + 1)}`;
		if (bucket === 'month') return dayjs(raw).format('MMMM YYYY');
		if (bucket === 'week') return `Week of ${dayjs(raw).format('MMM D, YYYY')}`;
		return dayjs(raw).format('ddd, MMM D, YYYY');
	};

	function tooltipBase(theme: ChartTheme) {
		return {
			usePointStyle: true, // app icons beside tooltip rows
			backgroundColor: theme.surface,
			titleColor: theme.ink,
			bodyColor: theme.ink,
			footerColor: theme.mutedInk,
			footerFont: { weight: 'normal' as const },
			borderColor: theme.gridline,
			borderWidth: 1,
			padding: 10
		};
	}

	const barStyle = (theme: ChartTheme) => ({
		// the dataviz surface gap: neighbors separated by surface, not strokes
		borderColor: theme.surface,
		borderWidth: { top: 2, right: 0, bottom: 0, left: 0 },
		borderRadius: 3,
		borderSkipped: false as const,
		maxBarThickness: 24
	});

	/** One dataset per app - legend with icons, entity-stable colors. */
	function perAppConfig(theme: ChartTheme, color: (key: string) => string) {
		return {
			type: (kind === 'stacked-bar' ? 'bar' : 'line') as 'bar',
			data: {
				labels: data.dates,
				datasets: data.series.map((s) => ({
					label: labelFor(s.key),
					// Zero days become null so unused apps draw nothing that day.
					// (Never skipNull: it turns stacking quadratic in dataset count.)
					data: s.data.map((v) => (v > 0 ? v / 3600 : null)),
					pointStyle: pointStyle(s.key),
					...(kind === 'stacked-bar'
						? { backgroundColor: color(s.key), ...barStyle(theme) }
						: {
								borderColor: color(s.key),
								backgroundColor: color(s.key),
								borderWidth: 2,
								pointRadius: 0,
								pointHoverRadius: 5,
								pointBorderColor: theme.surface,
								pointBorderWidth: 2,
								tension: 0.25
							})
				})) as ChartDataset<'bar'>[]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				animation: false as const,
				interaction: { mode: 'index' as const, intersect: false },
				scales: scaleOptions(theme, kind === 'stacked-bar'),
				plugins: {
					legend: {
						onClick: (_event: unknown, item: { text: string }) => onToggle?.(item.text),
						display: data.series.length > 1,
						position: 'bottom' as const,
						labels: {
							color: theme.ink,
							usePointStyle: true, // app icons as legend markers
							pointStyleWidth: 16,
							boxHeight: 14,
							font: { size: 12 }
						}
					},
					tooltip: {
						...tooltipBase(theme),
						// Only the apps actually used that day, biggest first.
						filter: (item: { parsed: { y: number | null } }) => (item.parsed.y ?? 0) > 0,
						itemSort: (a: { parsed: { y: number | null } }, b: { parsed: { y: number | null } }) =>
							(b.parsed.y ?? 0) - (a.parsed.y ?? 0),
						callbacks: {
							title: tooltipTitle,
							beforeBody: markerTooltip,
							label: (item: { dataset: { label?: string }; parsed: { y: number | null } }) =>
								`${item.dataset.label}: ${formatDuration((item.parsed.y ?? 0) * 3600)}`,
							footer: (items: { dataset: { stack?: string }; parsed: { y: number | null } }[]) =>
								`Total: ${formatDuration(items.filter((item) => item.dataset.stack !== 'average').reduce((sum, item) => sum + (item.parsed.y ?? 0), 0) * 3600)}`
						}
					}
				}
			}
		};
	}

	/** Rank-level floating bars: dataset k holds each day's k-th biggest app as
	 * an absolute [base, top] span with per-element color/label/icon. Every app
	 * keeps its own segment, but dataset count = deepest day, not app count. */
	function rankedConfig(theme: ChartTheme, color: (key: string) => string) {
		const tooltipLimit = () => (canvas.clientHeight < 400 ? 10 : 15);
		const n = data.dates.length;
		const perDay: { key: string; v: number }[][] = Array.from({ length: n }, () => []);
		for (const s of data.series) {
			s.data.forEach((v, i) => {
				if (v > 0) perDay[i].push({ key: s.key, v: v / 3600 });
			});
		}
		for (const day of perDay) day.sort((a, b) => b.v - a.v);
		const depth = perDay.reduce((m, day) => Math.max(m, day.length), 0);
		const keys: (string | null)[][] = Array.from({ length: depth }, () => Array(n).fill(null));
		const spans: ([number, number] | null)[][] = Array.from({ length: depth }, () =>
			Array(n).fill(null)
		);
		for (let i = 0; i < n; i++) {
			let base = 0;
			perDay[i].forEach((seg, k) => {
				keys[k][i] = seg.key;
				spans[k][i] = [base, base + seg.v];
				base += seg.v;
			});
		}
		const keyAt = (item: { datasetIndex: number; dataIndex: number }): string | null =>
			keys[item.datasetIndex]?.[item.dataIndex] ?? null;
		const spanOf = (item: { datasetIndex: number; dataIndex: number }): number => {
			const span = spans[item.datasetIndex]?.[item.dataIndex];
			return span ? span[1] - span[0] : 0;
		};

		return {
			type: 'bar' as const,
			data: {
				labels: data.dates,
				datasets: spans.map((span, k) => ({
					label: `#${k + 1}`,
					data: span as unknown as number[],
					grouped: false,
					backgroundColor: (ctx: { dataIndex: number }) => {
						const key = keys[k][ctx.dataIndex];
						return key ? color(key) : 'transparent';
					},
					...barStyle(theme),
					// Dozens of tiny segments per day: rounding every one reads as
					// confetti - only the day's outermost segment gets the radius.
					borderRadius: (ctx: { dataIndex: number }) => (keys[k + 1]?.[ctx.dataIndex] ? 0 : 3)
				})) as ChartDataset<'bar'>[]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				animation: false as const,
				interaction: { mode: 'index' as const, intersect: false },
				// Floating bars carry absolute positions; no stacking pass needed.
				scales: scaleOptions(theme, false),
				plugins: {
					// No legend at this cardinality - hover carries identity.
					legend: { display: false },
					tooltip: {
						...tooltipBase(theme),
						// Keep short-chart tooltips within the canvas, including the average
						// and footer. Ranks are sorted; the remainder stays in the total.
						filter: (item: { datasetIndex: number; dataIndex: number }) =>
							item.datasetIndex < tooltipLimit() && keyAt(item) !== null,
						callbacks: {
							title: tooltipTitle,
							beforeBody: markerTooltip,
							label: (item: { datasetIndex: number; dataIndex: number }) => {
								const key = keyAt(item);
								return key ? `${labelFor(key)}: ${formatDuration(spanOf(item) * 3600)}` : '';
							},
							footer: (items: { dataIndex: number }[]) => {
								const i = items[0]?.dataIndex;
								if (i === undefined) return '';
								const day = perDay[i];
								const total = day.reduce((a, s) => a + s.v, 0);
								const rest = day.length - tooltipLimit();
								const totalLine = `Total: ${formatDuration(total * 3600)}`;
								return rest > 0 ? `+ ${rest} more\n${totalLine}` : totalLine;
							},
							labelColor: (item: { datasetIndex: number; dataIndex: number }) => {
								const key = keyAt(item);
								return {
									backgroundColor: key ? color(key) : 'transparent',
									borderColor: theme.surface
								};
							},
							labelPointStyle: (item: { datasetIndex: number; dataIndex: number }) => {
								const key = keyAt(item);
								return {
									pointStyle: key ? pointStyle(key) : ('rectRounded' as const),
									rotation: 0
								};
							}
						}
					}
				}
			}
		};
	}

	const hourPatterns = new Map<string, CanvasPattern>();
	function hourPattern(color: string): CanvasPattern | string {
		const existing = hourPatterns.get(color);
		if (existing) return existing;
		const tile = document.createElement('canvas');
		tile.width = tile.height = 8;
		const ctx = tile.getContext('2d')!;
		ctx.fillStyle = color;
		ctx.globalAlpha = 0.2;
		ctx.fillRect(0, 0, 8, 8);
		ctx.globalAlpha = 1;
		ctx.strokeStyle = color;
		ctx.beginPath();
		ctx.moveTo(0, 8);
		ctx.lineTo(8, 0);
		ctx.stroke();
		const pattern = ctx.createPattern(tile, 'repeat');
		if (pattern) hourPatterns.set(color, pattern);
		return pattern ?? color;
	}

	function timelineConfig(theme: ChartTheme, color: (key: string) => string) {
		const value = timeline!;
		const keys = [...new Set(value.points.map((p) => p.key))];
		return {
			type: 'bar' as const,
			data: {
				datasets: [
					{
						data: value.points,
						grouped: false,
						backgroundColor: value.points.map((p) =>
							p.resolution === 'hour' ? hourPattern(color(p.key)) : color(p.key)
						),
						borderColor: value.points.map((p) => color(p.key)),
						borderWidth: value.points.map((p) => (p.resolution === 'hour' ? 1 : 0)),
						borderRadius: 1,
						borderSkipped: false,
						minBarLength: 1,
						barThickness: 1
					}
				]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				animation: false as const,
				interaction: { mode: 'nearest' as const, intersect: true },
				scales: {
					x: {
						type: 'linear' as const,
						offset: false,
						min: 0,
						max: Math.max(1, value.dates.length),
						afterBuildTicks: (scale: { ticks: { value: number }[] }) => {
							scale.ticks = value.dates.map((_, i) => ({ value: i + 0.5 }));
						},
						grid: { display: false },
						border: { color: theme.gridline },
						ticks: {
							color: theme.mutedInk,
							maxRotation: 0,
							autoSkip: true,
							maxTicksLimit: 10,
							callback: (v: number | string) => {
								const date = value.dates[Math.floor(Number(v))];
								return date ? dayjs(date).format(bucket === 'month' ? 'MMM YYYY' : 'MMM D') : '';
							}
						}
					},
					y: {
						type: 'linear' as const,
						min: 0,
						max: 24,
						reverse: true,
						grid: { color: theme.gridline },
						border: { display: false },
						ticks: {
							stepSize: 2,
							color: theme.mutedInk,
							callback: (v: number | string) => clockHour(Number(v))
						}
					}
				},
				plugins: {
					legend: {
						display: keys.length <= MANY_SERIES,
						position: 'bottom' as const,
						onClick: (_event: unknown, item: { text: string }) => onToggle?.(item.text),
						labels: {
							color: theme.ink,
							usePointStyle: true,
							boxHeight: 14,
							pointStyleWidth: 16,
							generateLabels: () =>
								keys.map((key) => ({
									text: key,
									fillStyle: color(key),
									strokeStyle: theme.surface,
									pointStyle: pointStyle(key),
									hidden: false
								}))
						}
					},
					tooltip: {
						...tooltipBase(theme),
						callbacks: {
							title: (items: { dataIndex: number }[]) => {
								const p = value.points[items[0]?.dataIndex];
								return p
									? `${p.date} · ${sessionTime(p.startMs, timeZone)} - ${sessionTime(p.endMs, timeZone)}`
									: '';
							},
							label: (item: { dataIndex: number }) => {
								const p = value.points[item.dataIndex];
								return `${p.key}: ${formatDuration(p.seconds)} · ${deviceLabel(p.device)}${p.resolution === 'hour' ? ' · hour total; exact times unavailable' : p.estimated ? ' · estimated' : ''}`;
							},
							labelPointStyle: (item: { dataIndex: number }) => ({
								pointStyle: pointStyle(value.points[item.dataIndex].key),
								rotation: 0
							})
						}
					}
				}
			}
		};
	}

	function timelinePlugin(theme: ChartTheme): Plugin {
		return {
			id: 'timelineDays',
			afterDatasetsUpdate(c) {
				if (!timeline) return;
				c.getDatasetMeta(0).data.forEach((element, i) => {
					const p = timeline!.points[i];
					Object.assign(element, {
						width: Math.max(
							0.5,
							Math.abs(
								c.scales.x.getPixelForValue(p.x + p.width / 2) -
									c.scales.x.getPixelForValue(p.x - p.width / 2)
							) - 1
						)
					});
				});
			},
			beforeDatasetsDraw(c) {
				if (!timeline) return;
				c.ctx.save();
				for (const day of timeline.days) {
					const x = c.scales.x.getPixelForValue(day.x);
					if (!day.selected) {
						c.ctx.fillStyle = theme.gridline;
						c.ctx.fillRect(
							x,
							c.chartArea.top,
							c.scales.x.getPixelForValue(day.x + day.width) - x,
							c.chartArea.height
						);
					}
					c.ctx.strokeStyle = Number.isInteger(day.x) ? theme.mutedInk : theme.gridline;
					c.ctx.beginPath();
					c.ctx.moveTo(x, c.chartArea.top);
					c.ctx.lineTo(x, c.chartArea.bottom);
					c.ctx.stroke();
				}
				c.ctx.restore();
			}
		};
	}

	function render(): void {
		if (!canvas) return;
		chart?.destroy();
		const theme = readChartTheme();
		// Each series wears its app's brand color; unknown apps hash to a stable
		// token-palette slot so color follows the entity, never its rank.
		const color = (key: string): string => appColor(key) ?? theme.series[paletteIndex(key)];
		const config: any = timeline
			? timelineConfig(theme, color)
			: kind === 'stacked-bar' && data.series.length > MANY_SERIES
				? rankedConfig(theme, color)
				: perAppConfig(theme, color);
		if (showAverage) {
			const averageIndex = config.data.datasets.length;
			config.data.datasets.push({
				type: 'line',
				label: averageLabel,
				stack: 'average',
				data: average.map((v) => (v === null ? null : v / 3600)),
				borderColor: theme.ink,
				backgroundColor: theme.ink,
				borderWidth: 2,
				borderDash: [5, 3],
				pointRadius: average.filter((v) => v !== null).length === 1 ? 3 : 0,
				pointHoverRadius: 3,
				pointStyle: 'line',
				fill: false,
				spanGaps: false,
				order: -1
			});
			const tooltip = config.options.plugins.tooltip;
			const original = tooltip.callbacks;
			config.options.plugins.tooltip = {
				...tooltip,
				filter: (item: any) =>
					item.datasetIndex === averageIndex ? item.raw !== null : (tooltip.filter?.(item) ?? true),
				callbacks: {
					...original,
					label: (item: any) =>
						item.datasetIndex === averageIndex
							? `${averageLabel}: ${formatDuration(item.parsed.y * 3600)}`
							: original.label(item),
					...(original.labelColor
						? {
								labelColor: (item: any) =>
									item.datasetIndex === averageIndex
										? { backgroundColor: theme.ink, borderColor: theme.ink }
										: original.labelColor(item)
							}
						: {}),
					...(original.labelPointStyle
						? {
								labelPointStyle: (item: any) =>
									item.datasetIndex === averageIndex
										? { pointStyle: 'line', rotation: 0 }
										: original.labelPointStyle(item)
							}
						: {})
				}
			};
			const labels = config.options.plugins.legend.labels ?? {};
			config.options.plugins.legend.labels = {
				...labels,
				filter: (item: any) =>
					item.datasetIndex !== averageIndex && (!labels.filter || labels.filter(item, config.data))
			};
		}
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		chart = new Chart(canvas, {
			...config,
			options: { ...config.options, layout: { padding: { top: visibleMarkers.length ? 80 : 0 } } },
			plugins: [markerPlugin(theme), timelinePlugin(theme)]
		} as any);
	}

	onMount(() => () => chart?.destroy());
	$effect(() => {
		void data;
		void average;
		void kind;
		void markers;
		void bucket;
		void hourly;
		void timeline;
		render();
	});
</script>

{#if showAverage}<p class="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
		<span class="w-6 border-t-2 border-dashed border-foreground" aria-hidden="true"
		></span>{averageLabel}
	</p>{/if}
<div class="overflow-x-auto">
	<div
		class="relative h-[320px] w-full sm:h-[420px]"
		style:min-width={timeline ? `${timeline.days.length * 6}px` : undefined}
	>
		<canvas
			bind:this={canvas}
			aria-label={timeline
				? 'App usage timeline, midnight to midnight. Dates run left to right.'
				: hourly
					? 'Total app usage for each of the 24 hours of the day. Use Table for the values.'
					: 'Screen Time usage chart. Event markers are also listed below.'}
		></canvas>
		<MarkerTooltip.Provider>
			{#each markerLabels as position (position.key)}
				<MarkerTooltip.Root ignoreNonKeyboardFocus={false}>
					<MarkerTooltip.Trigger
						class="absolute h-6 truncate rounded bg-card px-1 text-center text-xs text-foreground outline-offset-2 focus-visible:outline-2"
						style={`left:${position.left}px;top:${position.top}px;width:${position.width}px`}
						aria-label={position.events.map((m) => `${m.date}: ${m.title}`).join('; ')}
					>
						{position.events[0].title}{position.events.length > 1
							? ` (+${position.events.length - 1})`
							: ''}
					</MarkerTooltip.Trigger>
					<MarkerTooltip.Content class="block max-h-60 max-w-xs overflow-y-auto break-words">
						{#each position.events as marker (marker.id)}<p>{marker.date}: {marker.title}</p>{/each}
					</MarkerTooltip.Content>
				</MarkerTooltip.Root>
			{/each}
		</MarkerTooltip.Provider>
	</div>
</div>

{#if visibleMarkers.length}
	<details class="mt-2 text-xs text-muted-foreground">
		<summary class="cursor-pointer py-2">Markers in view ({visibleMarkers.length})</summary>
		<ul class="max-h-40 space-y-1 overflow-y-auto py-2" aria-label="Markers in view">
			{#each [...visibleMarkers].sort((a, b) => a.date.localeCompare(b.date)) as marker (marker.id)}
				<li class="break-words">
					<time datetime={marker.date}>{marker.date}</time>: {marker.title}
				</li>
			{/each}
		</ul>
	</details>
{/if}
