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
  // A number never matches the text of it, where one of another numeric type does.
  return `${typeof key === 'string' ? 'text' : 'value'}:${String(key)}`;
}

// A key written as text, such as an ObjectId read from JSON, is cast to the type the related
// records store it as, which the query compares it with. One that does not cast matches none.
export function castKey(key, model, referencedKey) {
  const schemaType = referencedKey && model?.schema.path(referencedKey);
  if (_.isObject(key) || _.isNil(key) || !schemaType?.cast) return key;
  try {
    return schemaType.cast(key);
  } catch (error) {
    return key;
  }
}
