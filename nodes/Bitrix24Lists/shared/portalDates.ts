/**
 * Dates of list elements.
 *
 * lists.element.get writes them the way the portal shows them, and lists.element.update
 * reads what it gets as ISO 8601. A date sent back as it came is saved without an error
 * and wrong: 01/02/2026 comes back as 2 January where it was 1 February, and 31/12/2026
 * as an empty field. So a date has to be rewritten, and for that the order of day and
 * month has to be known. No method of the lists permission tells it.
 */
export type DayOrder = 'dmy' | 'mdy' | 'ymd';

const DATE =
	/^(\d{1,4})([./-])(\d{1,2})\2(\d{1,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?m\.?)?)?$/i;

/**
 * The order the portal writes dates in, from dates it wrote. `sure` is false when every
 * one of them reads both ways; then `order` is the likelier of the two.
 */
export function dayOrder(dates: string[]): { order: DayOrder; sure: boolean } {
	let twelveHours = false;
	let twoWays = false;

	for (const date of dates) {
		const match = DATE.exec(date.trim());
		if (match === null) continue;
		if (match[1].length === 4) return { order: 'ymd', sure: true };
		// Dots mean day first everywhere.
		if (match[2] === '.' || Number(match[1]) > 12) return { order: 'dmy', sure: true };
		if (Number(match[3]) > 12) return { order: 'mdy', sure: true };
		if (match[1] !== match[3]) twoWays = true;
		if (match[8] !== undefined) twelveHours = true;
	}

	return { order: twelveHours ? 'mdy' : 'dmy', sure: !twoWays };
}

const two = (value: string | number): string => String(value).padStart(2, '0');

/** A date of the portal as YYYY-MM-DD, with HH:MM:SS if it has a time; undefined if it is no date. */
export function isoDate(date: string, order: DayOrder): string | undefined {
	const match = DATE.exec(date.trim());
	if (match === null) return undefined;
	const [, first, , second, third, hours, minutes, seconds, half] = match;
	const [year, month, day] =
		order === 'ymd'
			? [first, second, third]
			: order === 'mdy'
				? [third, first, second]
				: [third, second, first];
	if (year.length !== 4 || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) {
		return undefined;
	}

	const iso = `${year}-${two(month)}-${two(day)}`;
	if (hours === undefined) return iso;
	const hour =
		half === undefined ? Number(hours) : (Number(hours) % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
	return `${iso} ${two(hour)}:${minutes}:${seconds ?? '00'}`;
}
