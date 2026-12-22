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

const kindsOf = (schema) => Object.values(schema.discriminators ?? {});

// The schemas of the objects a path embeds, one by kind of object it accepts.
const embeddedSchemas = ({ schema }) => (schema ? [schema, ...kindsOf(schema)] : []);

// The schemas describing one object: that of its own kind first, or all when its kind is unknown.
function schemasOf(schema, object) {
  // A list may hold null in place of an object.
  const kind = _.isObject(object) && valueAt(object, schema.options?.discriminatorKey ?? '__t');
  if (!kind) return [schema];
  const own = kindsOf(schema).find(({ discriminatorMapping }) => (
    discriminatorMapping?.value === kind));
  return own ? [own, schema] : [schema, ...kindsOf(schema)];
}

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

const typesBeneathIn = (schema, path) => Object.entries(schema?.paths ?? {})
  .filter(([name]) => name.startsWith(`${path}.`))
  .map(([name, type]) => [name.slice(path.length), type]);

function typesIn(schema, path) {
  const type = schema?.path?.(path);
  if (type) return [type];

  // A path that only some kinds of embedded objects have.
  const names = path.split('.');
  return names.slice(1).flatMap((_name, index) => {
    const embedded = schema?.path?.(names.slice(0, index + 1).join('.'))?.schema;
    const rest = names.slice(index + 1).join('.').replace(/^\d+\./, '');
    return embedded ? kindsOf(embedded).flatMap((kind) => typesIn(kind, rest)) : [];
  });
}

/** The mongoose types of a path of the model: several when it depends on the kind of object. */
export const typesAt = (model, path) => _.uniq(typesIn(model.schema, path));

/** The mongoose types beneath a path of the model that is a nested object. */
export const typesBeneath = (model, path) => typesBeneathIn(model.schema, path)
  .map(([, type]) => type);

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
    value.forEach((element, index) => {
      if (type.schema) findIn(schemasOf(type.schema, element), `${path}.${index}.`, record, add);
      else findAt(elementTypeOf(type), `${path}.${index}`, record, add);
    });
  } else if (type.instance === 'Map') {
    const names = value instanceof Map ? [...value.keys()] : Object.keys(value);
    names.forEach((name) => findAt(elementTypeOf(type), `${path}.${name}`, record, add));
  } else if (type.schema) {
    findIn(schemasOf(type.schema, value), `${path}.`, record, add);
  }
}

const joinedReferences = (schema) => (schema?.fields ?? []).filter(isJoinedReference)
  .map(({ field, reference }) => [Flattener.unflattenFieldName(field), reference]);

function placesOf(record, find) {
  const places = new Map();
  find((path, reference) => {
    const value = valueAt(record, path);
    if (_.isNil(value) || places.has(path)) return;
    const isList = Array.isArray(value);
    places.set(path, {
      path, reference, isList, values: isList ? Array.from(value) : [value],
    });
  });
  return [...places.values()];
}

/**
 * Where a record holds references, and what it holds there: a key or the related record, or a list
 * of them.
 * @returns {{ path: string, reference: string, isList: boolean, values: any[] }[]}
 */
export const heldReferences = (model, schema, record) => placesOf(record, (add) => {
  joinedReferences(schema).forEach(([path, reference]) => add(path, reference));
  if (model.schema?.paths) findIn(schemasOf(model.schema, record), '', record, add);
});

/** Likewise for a holder keeping, under `name`, a value read at `path` of the model's records. */
export const referencesInValue = (model, schema, path, name, holder) => placesOf(holder, (add) => {
  joinedReferences(schema).filter(([joined]) => joined === path || joined.startsWith(`${path}.`))
    .forEach(([joined, reference]) => add(`${name}${joined.slice(path.length)}`, reference));
  typesAt(model, path).forEach((type) => findAt(type, name, holder, add));
  typesBeneathIn(model.schema, path)
    .filter(([rest]) => !isMapElement(rest))
    .forEach(([rest, type]) => findAt(type, `${name}${rest}`, holder, add));
});

/** How many lists a path of the model goes through before its end. */
export const listsBefore = (model, path) => path.split('.').slice(0, -1)
  .filter((_name, index, names) => (
    model.schema?.path?.(names.slice(0, index + 1).join('.'))?.instance === 'Array')).length;
