import _ from 'lodash';
import { isJoinedReference } from './schema';
import Flattener from '../services/flattener';
import { valueAt } from './mongoose-document';

/*
 * The references a record holds, wherever they sit. The Forest schema names the ones a query joins;
 * the ones in embedded objects and lists are read from the mongoose schema, which knows them all.
 */

/** The reference a mongoose path declares, or that its elements do, as `collection._id`. */
export function referenceOf(type) {
  const ref = type?.options?.ref ?? type?.caster?.options?.ref;
  const name = ref?.modelName ?? ref;
  return typeof name === 'string' ? `${name}._id` : null;
}

// The schemas of the objects a path embeds, one by kind of object it accepts.
const embeddedSchemas = ({ schema }) => (
  schema ? [schema, ...Object.values(schema.discriminators ?? {})] : []);

const elementTypeOf = (type) => (type.instance === 'Map' ? type.$__schemaType : type.caster);

/** Every reference declared at a mongoose path or anywhere beneath it. */
export function referencesBeneath(type, seen = new Set()) {
  if (!type?.instance) return [];
  const reference = referenceOf(type);
  if (reference) return [reference];

  const schemas = embeddedSchemas(type).filter((schema) => !seen.has(schema));
  schemas.forEach((schema) => seen.add(schema));
  return _.uniq([
    ...schemas.flatMap((schema) => Object.values(schema.paths)),
    elementTypeOf(type),
  ].flatMap((held) => referencesBeneath(held, seen)));
}

/** The mongoose types at a path of the model, or beneath it when it is a nested object. */
export function typesAt(model, path) {
  const type = model.schema?.path?.(path);
  if (type) return [type];
  return Object.entries(model.schema?.paths ?? {})
    .filter(([name]) => name.startsWith(`${path}.`))
    .map(([, nested]) => nested);
}

const isMapElement = (name) => name.includes('$*');

function findIn(schemas, prefix, record, add) {
  schemas.forEach((schema) => Object.entries(schema.paths).forEach(([name, type]) => {
    // The key of the record itself is what names it, whatever it is made of.
    if (isMapElement(name) || (!prefix && name.split('.')[0] === '_id')) return;
    // The two call each other: an element of a list may be an object holding references.
    // eslint-disable-next-line no-use-before-define
    findAt(type, `${prefix}${name}`, record, add);
  }));
}

function findAt(type, path, record, add) {
  const value = valueAt(record, path);
  if (!type || !_.isObject(value)) {
    if (!_.isNil(value) && referenceOf(type)) add(path, referenceOf(type));
    return;
  }

  const reference = referenceOf(type);
  if (reference) {
    add(path, reference);
  } else if (Array.isArray(value)) {
    value.forEach((_element, index) => {
      if (type.schema) findIn(embeddedSchemas(type), `${path}.${index}.`, record, add);
      else findAt(elementTypeOf(type), `${path}.${index}`, record, add);
    });
  } else if (type.instance === 'Map') {
    const names = value instanceof Map ? [...value.keys()] : Object.keys(value);
    names.forEach((name) => findAt(elementTypeOf(type), `${path}.${name}`, record, add));
  } else {
    findIn(embeddedSchemas(type), `${path}.`, record, add);
  }
}

/**
 * Where a record holds references, and what it holds there: a key or the related record, or a list
 * of them.
 * @returns {{ path: string, reference: string, isList: boolean, values: any[] }[]}
 */
export function heldReferences(model, schema, record) {
  const places = new Map();
  const add = (path, reference) => {
    const value = valueAt(record, path);
    if (_.isNil(value) || places.has(path)) return;
    const isList = Array.isArray(value);
    places.set(path, {
      path, reference, isList, values: isList ? Array.from(value) : [value],
    });
  };

  (schema?.fields ?? []).filter(isJoinedReference)
    .forEach(({ field, reference }) => add(Flattener.unflattenFieldName(field), reference));
  if (model.schema?.paths) findIn([model.schema], '', record, add);
  return [...places.values()];
}
