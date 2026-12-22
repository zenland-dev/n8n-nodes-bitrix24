import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { extractRows } from '../../../shared/list';
import { bitrix24Request } from '../../../shared/transport';
import type { DayOrder } from './portalDates';
import { dayOrder, isoDate } from './portalDates';

/**
 * System fields lists.element.update clears when they are missing from FIELDS. The rest of
 * what lists.element.get answers is either read-only (dates, authors, BP_PUBLISHED) or kept
 * by Bitrix24 itself: the section and the two pictures.
 */
const CLEARED_FIELDS = ['NAME', 'SORT', 'ACTIVE_FROM', 'ACTIVE_TO', 'PREVIEW_TEXT', 'DETAIL_TEXT'];

const PROPERTY = /^PROPERTY_\d+$/;

const DATE_TYPES = ['S:Date', 'S:DateTime'];

/** System dates: they go back as they came, and also show how the portal writes dates. */
const SYSTEM_DATES = ['ACTIVE_FROM', 'ACTIVE_TO', 'DATE_CREATE', 'TIMESTAMP_X'];

/** HTML/Text properties can answer {TEXT, TYPE} where update takes the text. */
function plain(value: unknown): unknown {
	if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'TEXT' in value) {
		return (value as IDataObject).TEXT;
	}
	return value;
}

/** The values of a property with their IDs, empty ones left out. */
function valuesOf(held: unknown): Array<[string, unknown]> {
	const values: Array<[string, unknown]> =
		held !== null && typeof held === 'object' ? Object.entries(held as IDataObject) : [['', held]];
	return values.filter(([, value]) => value !== null && value !== undefined && value !== '');
}

interface KeptDate {
	multiple: boolean;
	/** Value ID and the date as the portal writes it. */
	values: Array<[string, string]>;
}

interface KeptFields {
	fields: IDataObject;
	/** Date and Date/Time properties, which cannot go back as they came. */
	dates: Record<string, KeptDate>;
	/** Every date read, to tell the day from the month. */
	written: string[];
	/** Current code of the element, or an empty string. */
	code: string;
}

/**
 * What an update has to send back so that the element keeps it.
 *
 * lists.element.update overwrites the whole element: a field missing from FIELDS is
 * cleared, NAME and the mandatory fields are required every time, and an element found by
 * ID alone loses its code. The documentation says to read the element first and pass the
 * current values together with the new ones, which is what this does.
 *
 * `target` is the list and the element as the update names them; `changed` holds the
 * fields the user typed, which are left out of the answer.
 */
async function fieldsKept(
	this: IExecuteFunctions,
	target: IDataObject,
	changed: IDataObject,
	itemIndex: number,
): Promise<KeptFields> {
	const element = await readElement.call(this, target, itemIndex);
	if (element === undefined) {
		throw new NodeOperationError(this.getNode(), 'Element not found', {
			itemIndex,
			description: 'The list has no element with this ID or code, or the webhook user cannot read it. Nothing was changed.',
		});
	}

	const fields: IDataObject = {};
	for (const name of CLEARED_FIELDS) {
		const value = element[name];
		if (value !== undefined && value !== null && value !== '') fields[name] = value;
	}

	const dates: Record<string, KeptDate> = {};
	const written = SYSTEM_DATES.map((name) => String(element[name] ?? '')).filter((date) => date !== '');

	const properties = Object.keys(element).filter((name) => PROPERTY.test(name) && !(name in changed));
	if (properties.length > 0) {
		// The element answers values without their types, and files must not go back as IDs.
		const list = { ...target };
		delete list.ELEMENT_ID;
		delete list.ELEMENT_CODE;
		const answer = await bitrix24Request.call(this, 'lists.field.get', list, { itemIndex });
		const types = (answer.result ?? {}) as IDataObject;

		for (const name of properties) {
			const field = (types[name] ?? {}) as IDataObject;
			const type = String(field.TYPE ?? '');
			// Bitrix24 keeps the files of a File field, and refuses their IDs in an update.
			if (type === 'F') continue;

			const held = element[name];
			const filled = valuesOf(held);
			if (filled.length === 0) continue;

			if (DATE_TYPES.includes(type)) {
				const values = filled.map(([id, value]): [string, string] => [id, String(value)]);
				dates[name] = { multiple: field.MULTIPLE === 'Y', values };
				written.push(...values.map(([, value]) => value));
				continue;
			}

			if (type === 'S:DiskFile' || type === '') {
				throw new NodeOperationError(
					this.getNode(),
					type === ''
						? `Bitrix24 did not say what type the field ${name} has`
						: `The element holds Drive files in ${name}, and this update would detach them`,
					{
						itemIndex,
						description: `Nothing was changed. Give ${name} in Fields (JSON) with the value it should hold, or turn off Keep Other Fields to let Bitrix24 clear what is missing.`,
					},
				);
			}

			fields[name] =
				field.MULTIPLE === 'Y' && !Array.isArray(held)
					? // Keyed by value ID, the form the documentation gives for keeping existing values.
						(Object.fromEntries(filled.map(([id, value]) => [id, plain(value)])) as IDataObject)
					: field.MULTIPLE === 'Y'
						? (filled.map(([, value]) => plain(value)) as string[])
						: (plain(filled[0][1]) as string);
		}
	}

	return { fields, dates, written, code: String(element.CODE ?? '').trim() };
}

async function readElement(
	this: IExecuteFunctions,
	target: IDataObject,
	itemIndex: number,
): Promise<IDataObject | undefined> {
	const body = await bitrix24Request.call(this, 'lists.element.get', target, { itemIndex });
	return extractRows(body.result)[0];
}

/** The kept dates as the update takes them, read in the given order. */
function datesIn(
	this: IExecuteFunctions,
	dates: Record<string, KeptDate>,
	order: DayOrder,
	itemIndex: number,
): IDataObject {
	const fields: IDataObject = {};
	for (const [name, { multiple, values }] of Object.entries(dates)) {
		const entries = values.map(([id, date]): [string, string] => {
			const iso = isoDate(date, order);
			if (iso === undefined) {
				throw new NodeOperationError(this.getNode(), `The date in ${name} is written in a way the node does not know: ${date}`, {
					itemIndex,
					description: `Nothing was changed. Give ${name} in Fields (JSON) as YYYY-MM-DD, or turn off Keep Other Fields to let Bitrix24 clear what is missing.`,
				});
			}
			return [id, iso];
		});
		fields[name] = multiple ? Object.fromEntries(entries) : entries[0][1];
	}
	return fields;
}

/** Names of the kept dates the element does not hold any more. Midnight can be written without a time. */
function datesChanged(dates: Record<string, KeptDate>, element: IDataObject | undefined): string[] {
	const comparable = (values: Array<[string, unknown]>) =>
		values
			.map(([, date]) => (isoDate(String(date), 'dmy') ?? String(date)).replace(/ 00:00:00$/, ''))
			.sort()
			.join('|');
	return Object.entries(dates)
		.filter(([name, { values }]) => comparable(values) !== comparable(valuesOf(element?.[name])))
		.map(([name]) => name);
}

/**
 * Updates an element so that the fields left out keep their values. Fills in the code of
 * the element in `params`: found by ID alone, it would be saved with an empty one.
 *
 * When the dates of the element do not show whether the day or the month comes first, the
 * likelier order is written, the element is read again, and if its dates came out
 * different the update is repeated with the other order.
 */
export async function updateKeepingFields(
	this: IExecuteFunctions,
	params: IDataObject,
	changed: IDataObject,
	itemIndex: number,
): Promise<boolean> {
	const target = { ...params };
	const kept = await fieldsKept.call(this, target, changed, itemIndex);
	if (params.ELEMENT_CODE === undefined && kept.code !== '') params.ELEMENT_CODE = kept.code;

	const { order, sure } = dayOrder(kept.written);
	const check = !sure && Object.keys(kept.dates).length > 0;
	const orders: DayOrder[] = check ? [order, order === 'dmy' ? 'mdy' : 'dmy'] : [order];
	let wrong: string[] = [];

	for (const each of orders) {
		const dates = datesIn.call(this, kept.dates, each, itemIndex);
		const body = await bitrix24Request.call(
			this,
			'lists.element.update',
			{ ...params, FIELDS: { ...kept.fields, ...dates, ...changed } },
			{ itemIndex },
		);
		if (body.result !== true) return false;
		if (!check) return true;
		wrong = datesChanged(kept.dates, await readElement.call(this, target, itemIndex));
		if (wrong.length === 0) return true;
	}

	throw new NodeOperationError(this.getNode(), `The element was updated, but Bitrix24 saved other dates in ${wrong.join(', ')}`, {
		itemIndex,
		description: 'Check these fields in the element. Giving them in Fields (JSON) as YYYY-MM-DD sets them for certain.',
	});
}
