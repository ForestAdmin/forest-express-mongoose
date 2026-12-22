import { inspect } from 'util';
import _ from 'lodash';

const WHOLE = { depth: null, maxArrayLength: null, maxStringLength: null };
export const isBinary = (value) => Buffer.isBuffer(value) || value?._bsontype === 'Binary';

// Keys compare once written out, whatever values they hold: an object key, a binary key and any
// other key never read alike.
export function textOf(key) {
  if (_.isPlainObject(key)) return `object:${inspect(key, WHOLE)}`;
  if (isBinary(key)) {
    const bytes = Buffer.isBuffer(key) ? key : key.buffer.subarray(0, key.position);
    return `binary:${Buffer.from(bytes).toString('hex')}`;
  }
  // A date written out drops its milliseconds.
  if (_.isDate(key)) return `date:${key.getTime()}`;
  return `value:${String(key)}`;
}
