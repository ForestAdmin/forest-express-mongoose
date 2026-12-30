import _ from 'lodash';
import createError from 'http-errors';
import Interface, { BaseFiltersParser, BaseOperatorDateParser, SchemaUtils } from 'forest-express';
import { NoMatchingOperatorError, InvalidFiltersFormatError } from './errors';
import utils from '../utils/schema';
import Flattener from './flattener';
import getScopedParams from '../utils/scopes';
import { castKey, isBinary, textOf } from '../utils/key-text';
import { isObjectId } from '../utils/object-id';
import {
  listsAlong, referencesOf, referencesBeneath, typesAt, typesBeneath,
} from '../utils/held-references';

const AGGREGATOR_OPERATORS = ['and', 'or'];

const MATCHES_NOTHING = { _id: { $in: [] } };

const warningFor = (collectionName, error) => (
  `Related ${collectionName} records served empty, their scope could not be checked: ${error.message}`
);

const { FLATTEN_SEPARATOR } = Flattener;

const MATCHES_NO_ROW = { field: '_id', operator: 'in', value: [] };

// Conditions as read from a request, whose values are JSON, but for the keys JSON does not hold.
const asRequested = (conditions) => _.cloneDeepWith(conditions, (value) => {
  if (isBinary(value) || value?._bsontype === 'Decimal128') return value;
  return _.isObject(value) && !Array.isArray(value) && !_.isPlainObject(value)
    ? JSON.parse(JSON.stringify(value)) : undefined;
});

// What a negated operator refuses.
const NEGATED_OPERATORS = { not: 'equal', not_equal: 'equal', not_contains: 'contains' };

// Read as mongoose casts a record id, so a scope count and a findById agree on the record.
// Number reads a string the same way, for a mongoose older than 5.4 that has no cast().
function buildNumberParser(Mongoose) {
  const { Number: MongooseNumber } = Mongoose.Schema.Types;
  const castNumber = typeof MongooseNumber.cast === 'function' ? MongooseNumber.cast() : Number;

  return (value) => {
    // A blank or boolean value names no number, as it did under parseInt.
    const isBlank = typeof value === 'string' && value.trim() === '';
    if (value === null || isBlank || typeof value === 'boolean') return NaN;
    try {
      return castNumber(value);
    } catch (error) {
      // A value mongoose refuses matches no record, as parseInt's NaN did.
      return NaN;
    }
  };
}

function FiltersParser(model, timezone, options, user) {
  const modelSchema = Interface.Schemas.schemas[utils.getModelName(model)];

  const parseNumber = buildNumberParser(options.Mongoose);
  const parseDate = (value) => new Date(value);
  const parseBoolean = (value) => {
    if (['true', 'yes', '1'].includes(value)) { return true; }
    if (['false', 'no', '0'].includes(value)) { return false; }

    return typeof value === 'boolean' ? value : null;
  };
  // An object here would reach the query as an operator rather than a value to compare.
  // Only a real ObjectId passes: a JSON object can carry the same `_bsontype`.
  const refuseObject = (value) => {
    if (value !== null && typeof value === 'object' && !(value instanceof options.Mongoose.Types.ObjectId)) {
      throw createError(400, 'A filter value on this field must be a single value.');
    }
    return value;
  };
  const parseString = (value) => refuseObject(value);
  const parseObjectId = (value) => {
    refuseObject(value);

    // This fix issue where using aggregation pipeline, mongoose does not
    // automatically cast 'looking like' string value to ObjectId
    // CF Github Issue https://github.com/Automattic/mongoose/issues/1399
    const { ObjectId } = options.Mongoose.Types;
    if (ObjectId.isValid(value) && new ObjectId(value).toString() === value) {
      return new ObjectId(value);
    }

    return value;
  };
  const parseOther = (value) => value;

  this.operatorDateParser = new BaseOperatorDateParser({
    operators: { GTE: '$gte', LTE: '$lte' },
    timezone,
  });

  this.perform = async (filtersString) => BaseFiltersParser
    .perform(filtersString, this.formatAggregation, this.formatCondition, modelSchema);

  this.formatAggregation = async (aggregator, formatedConditions) => {
    const aggregatorOperator = this.formatAggregatorOperator(aggregator);
    // No alternative to meet matches nothing: mongoose drops an empty $or, and MongoDB refuses it.
    if (aggregatorOperator === '$or' && !formatedConditions?.length) return MATCHES_NOTHING;

    return { [aggregatorOperator]: formatedConditions };
  };

  this.formatCondition = async (condition, isSmartField = false) => {
    if (isSmartField) {
      return this.formatOperatorValue(
        condition.field,
        condition.operator,
        condition.value,
      );
    }

    const formatedField = this.formatField(condition.field);

    return {
      [Flattener.unflattenFieldName(formatedField)]: await this.formatOperatorValue(
        condition.field,
        condition.operator,
        condition.value,
      ),
    };
  };

  // Other ways mongoose accepts to declare a text or ObjectId path: values keep their form.
  const isOtherTextOrObjectIdType = (type) => type === options.Mongoose.Types.ObjectId
    || (typeof type === 'string' && ['string', 'objectid'].includes(type.toLowerCase()));

  this.getParserForType = (type) => {
    const mongooseTypes = options.Mongoose.Schema.Types;

    switch (type) {
      case 'Number':
      case Number:
      case mongooseTypes.Number:
        return parseNumber;
      case 'Date':
      case Date:
      case mongooseTypes.Date:
        return parseDate;
      case 'Boolean':
      case Boolean:
      case mongooseTypes.Boolean:
        return parseBoolean;
      case 'ObjectId':
      case 'objectid':
      case mongooseTypes.ObjectId:
      case options.Mongoose.Types.ObjectId:
        return parseObjectId;
      case 'String':
      case String:
      case mongooseTypes.String:
        return parseString;
      default: return isOtherTextOrObjectIdType(type) ? refuseObject : parseOther;
    }
  };

  const pathOf = (field) => Flattener.unflattenFieldName(this.formatField(field));

  const keyTypeOf = (type) => {
    const { instance } = type.caster?.instance ? type.caster : type;
    return instance === 'ObjectID' ? 'ObjectId' : instance;
  };

  // The types of the keys a path holds: several when it depends on the kind of embedded object.
  const keyTypesAt = (path) => {
    const types = typesAt(model, path);
    return types.some((type) => referencesOf(type).length) ? _.uniq(types.map(keyTypeOf)) : [];
  };

  // A key written in a filter, as each of these types stores it. One a type refuses may be that of
  // another.
  const keysNamed = (value, keyTypes) => {
    const parsed = keyTypes.map((type) => _.attempt(() => {
      const parse = this.getParserForType(type);
      return Array.isArray(value) ? value.map((one) => parse(one)) : parse(value);
    }));
    if (parsed.length && parsed.every(_.isError)) throw parsed[0];
    // One a type reads as nothing, as a date or a boolean does of an id, names no key of that type.
    const isRead = (key) => _.castArray(key).every((one, index) => (_.isNil(one)
      ? _.isNil(_.castArray(value)[index]) : !Number.isNaN(_.isDate(one) ? one.getTime() : one)));
    return _.uniqWith(parsed.filter((key) => !_.isError(key) && isRead(key)), _.isEqual);
  };

  this.getParserForField = async (key) => {
    const [fieldName, subfieldName] = key.split(':');

    const field = SchemaUtils.getField(modelSchema, fieldName);

    if (!field) {
      throw new InvalidFiltersFormatError(`Field '${fieldName}' not found on collection '${modelSchema.name}'`);
    }

    const fieldPath = subfieldName ? `${fieldName}${FLATTEN_SEPARATOR}${subfieldName}` : fieldName;

    // NOTICE: either nested or virtual, not both
    const fieldType = field.isVirtual
      ? field.type
      : utils.getNestedFieldType(model.schema, fieldPath);

    // The type of the keys a list holds, or an element of a list of objects.
    const keyTypes = !fieldType || Array.isArray(fieldType) ? keyTypesAt(pathOf(key)) : [];
    // A value is left as written where it may be of several types.
    if (!fieldType && keyTypes.length !== 1) return (val) => val;

    const parse = this.getParserForType(keyTypes[0] ?? fieldType);

    return (value) => {
      if (value && Array.isArray(value)) {
        return value.map(parse);
      }
      return parse(value);
    };
  };

  this.formatAggregatorOperator = (aggregatorOperator) => {
    if (AGGREGATOR_OPERATORS.includes(aggregatorOperator)) return `$${aggregatorOperator}`;
    throw new NoMatchingOperatorError();
  };

  this.formatOperatorValue = async (field, operator, value) => {
    if (this.operatorDateParser.isDateOperator(operator)) {
      return this.operatorDateParser.getDateFilter(operator, value);
    }

    const parseFct = await this.getParserForField(field);
    const keyTypes = keyTypesAt(pathOf(field));
    if (keyTypes.length > 1 && !_.isNil(value)) {
      const isText = operator === 'in' && typeof value === 'string';
      const isWholeList = ['equal', 'not', 'not_equal'].includes(operator);
      const written = isText ? value.split(',').map((one) => one.trim()) : value;
      const values = isWholeList ? [written] : _.castArray(written);
      const keys = values.flatMap((one) => keysNamed(one, keyTypes));
      if (['in', 'equal'].includes(operator)) return { $in: keys };
      if (['not_in', 'not', 'not_equal'].includes(operator)) return { $nin: keys };
    }

    switch (operator) {
      case 'not':
      case 'not_equal':
        return { $ne: parseFct(value) };
      case 'greater_than':
      case 'after':
        return { $gt: parseFct(value) };
      case 'less_than':
      case 'before':
        return { $lt: parseFct(value) };
      case 'contains':
        return new RegExp(`.*${parseFct(value)}.*`);
      case 'starts_with':
        return new RegExp(`^${parseFct(value)}.*`);
      case 'ends_with':
        return new RegExp(`.*${parseFct(value)}$`);
      case 'not_contains':
        return { $not: new RegExp(`.*${parseFct(value)}.*`) };
      case 'present':
        return { $exists: true, $ne: null };
      case 'blank':
        return { $in: [null, ''] };
      case 'equal':
        return value === null ? null : parseFct(value);
      // Only built here, for a list to hold none of many keys.
      case 'not_in':
        return { $nin: parseFct(value) };
      case 'in':
        return (Array.isArray(value))
          ? { $in: parseFct(value) }
          : { $in: value.split(',').map((elem) => elem.trim()) };
      default:
        throw new NoMatchingOperatorError();
    }
  };

  this.formatField = (field) => field.replace(':', '.');

  this.getAssociations = async (filtersString) => BaseFiltersParser.getAssociations(filtersString);

  this.formatAggregationForReferences = (aggregator, conditions) => ({ aggregator, conditions });

  this.formatConditionForReferences = async (condition) => {
    if (_.isEmpty(condition)) {
      throw new InvalidFiltersFormatError('Empty condition in filter');
    }
    if (!_.isObject(condition)) {
      throw new InvalidFiltersFormatError('Condition cannot be a raw value');
    }
    if (Array.isArray(condition)) {
      throw new InvalidFiltersFormatError('Filters cannot be a raw array');
    }
    if (!_.isString(condition.field)
      || !_.isString(condition.operator)
      || _.isUndefined(condition.value)) {
      throw new InvalidFiltersFormatError('Invalid condition format');
    }

    const [fieldName, subFieldName] = this.formatField(condition.field).split('.');
    if (!subFieldName) {
      return this.restrictReferenceKeyCondition(condition, fieldName);
    }

    // Mongoose Aggregate don't parse the value automatically.
    const field = SchemaUtils.getField(modelSchema, fieldName);

    if (!field) {
      throw new InvalidFiltersFormatError(`Field '${fieldName}' not found on collection '${modelSchema.name}'`);
    }

    if (!field.reference) {
      return this.restrictReferenceKeyCondition(condition, fieldName);
    }

    const subModel = utils.getReferenceModel(options, field.reference);
    const subModelFilterParser = new FiltersParser(subModel, timezone, options, user);
    const newCondition = {
      operator: condition.operator,
      value: condition.value,
      unescapedValue: condition.unescapedValue,
      field: Flattener.unflattenFieldName(subFieldName),
    };
    // A key the related record holds follows its own collection's scope, as on the listed record.
    const subCondition = await subModelFilterParser
      .restrictReferenceKeyCondition(newCondition, subFieldName);
    const referencedKey = utils.getReferenceField(field.reference);
    // `find` casts the values and runs the related model's query hooks, as it did unscoped.
    const matchingRecords = await subModel
      .find(await subModelFilterParser.perform(asRequested(subCondition)));
    const matchingKeys = matchingRecords.map((record) => record[referencedKey]);
    const scope = user
      ? await FiltersParser.relatedScopeCondition(field, user, timezone, options)
      : null;

    // A related record the scope hides matches no condition, whatever its operator.
    const subModelIds = scope
      ? await FiltersParser.relatedKeysAmong(field, scope, matchingKeys, options)
      : matchingKeys;

    const resultCondition = {
      field: fieldName,
      operator: 'in',
      value: subModelIds,
    };
    if (condition.operator === 'blank') {
      return {
        aggregator: 'or',
        conditions: [{
          field: Flattener.unflattenFieldName(fieldName),
          operator: 'blank',
          value: null,
        }, resultCondition],
      };
    }

    return resultCondition;
  };

  // The distinct keys the rows matching every condition hold at a path.
  const storedKeysAt = async (path, conditions = [], keyCondition = {}) => (await model.aggregate([
    { $match: { $and: [{ [path]: { $exists: true } }, ...conditions] } },
    ...listsAlong(model, path).map((list) => ({ $unwind: `$${list}` })),
    { $group: { _id: `$${path}` } },
    { $match: { $and: [{ _id: { $ne: null } }, keyCondition] } },
  ])).map(({ _id }) => _id);

  // The fields along the path of a condition that hold a list, the last one included.
  const listFieldsAlong = (path, conditionField) => listsAlong(model, path).map((prefix) => {
    if (prefix === path) return conditionField;
    const { field } = modelSchema.fields.find((declared) => (
      `${prefix}.`.startsWith(`${Flattener.unflattenFieldName(declared.field)}.`)));
    return [field, prefix.slice(Flattener.unflattenFieldName(field).length + 1)]
      .filter(Boolean).join(':');
  });

  // Compared with a whole list, as the user sees it: the keys they may see and no other, whatever
  // their order.
  const restrictWholeListCondition = async ({ field, value }, isRefused, path, visibleAmong) => {
    const keyTypes = keyTypesAt(path);
    const named = value.map((key) => (keyTypes.length ? keysNamed(key, keyTypes) : [key]));
    const visibleNamed = new Set((await visibleAmong(named.flat())).map(textOf));
    if (!named.every((keys) => keys.some((key) => visibleNamed.has(textOf(key))))) {
      return isRefused ? { field: '_id', operator: 'present', value: null } : MATCHES_NO_ROW;
    }

    // Read in the rows holding the keys named only, so that few are written into the query.
    const beside = await storedKeysAt(path, named.map((keys) => ({ [path]: { $in: keys } })));
    const others = (await visibleAmong(beside)).filter((key) => !visibleNamed.has(textOf(key)));
    return isRefused ? {
      aggregator: 'or',
      conditions: [
        { field, operator: 'equal', value: null },
        ...value.map((key) => ({ field, operator: 'not_in', value: [key] })),
        { field, operator: 'in', value: others },
      ],
    } : {
      aggregator: 'and',
      conditions: [
        { field, operator: 'not_equal', value: null },
        ...value.map((key) => ({ field, operator: 'in', value: [key] })),
        { field, operator: 'not_in', value: others },
      ],
    };
  };

  // On a row holding several keys, a condition reads those of the related records the user may see
  // and no other: a hidden key does not make the row match, nor keep it from matching beside a
  // visible one. A row holding hidden keys only is left out of a negated condition, as for a single
  // reference to a hidden record, unless the condition compares the whole list.
  const restrictKeysCondition = async (condition, lists, visibleKeysMatching, visibleAmong) => {
    const { field, operator, value } = condition;
    if (value === null && operator === 'equal') return condition;

    const refused = NEGATED_OPERATORS[operator];
    if (Array.isArray(value) && [operator, refused].includes('equal')) {
      return restrictWholeListCondition(
        condition, Boolean(refused), pathOf(field), visibleAmong,
      );
    }

    const visible = { field, operator: 'in', value: await visibleKeysMatching(condition) };
    if (!refused) return visible;

    const isRefused = value === null
      ? { field, operator: 'not_equal', value: null }
      : {
        field,
        operator: 'not_in',
        value: await visibleKeysMatching({ ...condition, operator: refused }),
      };
    return {
      aggregator: 'and',
      conditions: [
        isRefused,
        {
          aggregator: 'or',
          conditions: [
            { field, operator: 'equal', value: null },
            // A list holds no related record when it is empty, not only when null.
            ...lists.map((list) => ({ field: list, operator: 'equal', value: [] })),
            visible,
          ],
        },
      ],
    };
  };

  // A value describing an embedded object or a list as a whole would be compared with the keys
  // stored in it: it matches no row when some of them may be hidden.
  this.restrictWholeValueCondition = async (condition, types) => {
    // An empty list describes no key.
    if (!_.isObject(condition.value) || _.isEqual(condition.value, [])) return condition;

    const scopes = await Promise.all(_.uniq(types.flatMap((type) => referencesBeneath(type)))
      .map((reference) => FiltersParser
        .relatedScopeCondition({ reference }, user, timezone, options)));
    return scopes.some(Boolean) ? MATCHES_NO_ROW : condition;
  };

  // A condition on the reference itself reads the related record's key, so it matches what it
  // matches unscoped, less the rows whose related record is hidden: on a row with no related
  // record, or on a related record the user may see. `blank` already leaves out every stored key.
  this.restrictReferenceKeyCondition = async (condition, fieldName) => {
    if (!user || condition.operator === 'blank') return condition;

    const declared = SchemaUtils.getField(modelSchema, fieldName);
    // A smart relationship is filtered by the customer's own code, never by its stored key.
    if (!declared || declared.isVirtual) return condition;

    const path = pathOf(condition.field);
    const types = typesAt(model, path);
    // Several when it depends on the kind of embedded object.
    const collections = [declared.reference].filter(Boolean).map(utils.getReferenceCollectionName);
    // A child model may declare the key of another collection there.
    const named = _.compact([declared.reference, ..._.uniq(types.flatMap(referencesOf))
      .filter((reference) => !collections.includes(utils.getReferenceCollectionName(reference)))]);
    // Other kinds may hold a plain value there: none of a related record.
    const references = named.length && !declared.reference
      && types.some((type) => !referencesOf(type).length) ? [...named, null] : named;
    if (!references.length) {
      // The key of the record itself is what names it, whatever it is made of.
      if (path === '_id') return condition;
      return this.restrictWholeValueCondition(condition, [...types, ...typesBeneath(model, path)]);
    }

    const scopes = await Promise.all(references.map((reference) => reference && FiltersParser
      .relatedScopeCondition({ reference }, user, timezone, options)));
    if (!scopes.some(Boolean)) return condition;

    // The keys of the related records the user may see that a condition matches.
    const visibleKeysMatching = async (keyCondition) => (references.length > 1
      ? this.sharedKeysMatching(keyCondition, path, types, scopes, references)
      : FiltersParser.relatedKeys(
        { reference: references[0] },
        { $and: [await this.queryOnRelatedKey(keyCondition, references[0]), scopes[0]] },
        options,
      ));

    const visibleAmong = (keys) => this.sharedKeysAmong(keys, types, scopes, references);

    // Where some kinds hold plain values, a list is not compared as a whole.
    if (references.includes(null) && Array.isArray(condition.value)
      && ['equal', 'not', 'not_equal'].includes(condition.operator)) return MATCHES_NO_ROW;

    const lists = listFieldsAlong(path, condition.field);
    if (Array.isArray(declared.type) || lists.length) {
      return restrictKeysCondition(condition, lists, visibleKeysMatching, visibleAmong);
    }

    // The condition itself stays, so it matches no more than it does unscoped.
    return {
      aggregator: 'and',
      conditions: [
        condition,
        {
          aggregator: 'or',
          conditions: [
            { field: condition.field, operator: 'equal', value: null },
            { field: condition.field, operator: 'in', value: await visibleKeysMatching(condition) },
          ],
        },
      ],
    };
  };

  // The keys stored at a path that may hold those of several collections.
  this.sharedKeysMatching = async (keyCondition, path, types, scopes, references) => {
    const queries = await Promise.all(references
      .filter((reference) => reference && utils.getReferenceModel(options, reference))
      .map((reference) => this.queryOnRelatedKey(keyCondition, reference)));
    if (!queries.length) return [];
    // A text may hold the key of a record stored under another type, which these are cast to.
    const [asHeld] = Object.values(await this.perform(JSON.stringify(keyCondition)));
    queries.push({ _id: asHeld });
    const stored = await storedKeysAt(path, [], { $or: queries });
    return this.sharedKeysAmong(stored, types, scopes, references);
  };

  // Among keys that may be those of several collections, the ones a collection lets be seen, less
  // those of a hidden record of another, since a key does not tell which one it belongs to.
  this.sharedKeysAmong = async (keys, types, scopes, references) => {
    const typeOfKey = (key) => {
      if (isObjectId(key)) return 'ObjectId';
      return { string: 'String', number: 'Number' }[typeof key];
    };
    const verdicts = await Promise.all(references.map(async (reference, index) => {
      const keyTypes = types.filter((type) => (reference
        ? referencesOf(type).includes(reference) : !referencesOf(type).length))
        .map(keyTypeOf);
      // Another type, such as Mixed, may hold any key.
      const isOfAnyType = _.difference(keyTypes, ['ObjectId', 'String', 'Number']).length > 0;
      const held = keys.filter((key) => (
        isOfAnyType || !typeOfKey(key) || keyTypes.includes(typeOfKey(key))
        // A map holds as a text the key of an object whose kind it does not read.
        || (keyTypes.includes('ObjectId') && /^[\da-f]{24}$/i.test(key))));
      if (!scopes[index]) return { visible: held, hidden: [] };
      // Looked up as the related records store it, then returned as it is held.
      const relatedModel = utils.getReferenceModel(options, reference);
      const cast = (key) => castKey(key, relatedModel, utils.getReferenceField(reference));
      const heldAmong = (found) => {
        const texts = new Set(found.map(textOf));
        return held.filter((key) => texts.has(textOf(cast(key))));
      };
      const sought = held.map(cast);
      const visible = heldAmong(await FiltersParser
        .relatedKeysAmong({ reference }, scopes[index], sought, options));
      const existing = heldAmong(await FiltersParser
        .existingKeysAmong({ reference }, sought, options));
      return { visible, hidden: _.differenceBy(existing, visible, textOf) };
    }));
    const visible = _.uniqBy(verdicts.flatMap((verdict) => verdict.visible), textOf);
    return _.differenceBy(visible, verdicts.flatMap(({ hidden }) => hidden), textOf);
  };

  // A condition on a key as the related collection reads it.
  this.queryOnRelatedKey = async (condition, reference) => {
    // Parsed as the reference itself is, so a value that names no key matches none, as unscoped.
    const [matchingKey] = Object.values(await this.perform(JSON.stringify(condition)));
    const relatedModel = utils.getReferenceModel(options, reference);
    const uncastQuery = { [utils.getReferenceField(reference)]: matchingKey };
    try {
      // Cast as `find` casts it, since the keys are read through an aggregate that casts nothing.
      return relatedModel.find().cast(relatedModel, uncastQuery);
    } catch {
      // A value no key can take is left as written, and the aggregate compares it as the
      // filter does with the related scope off.
      return uncastQuery;
    }
  };

  this.replaceAllReferences = async (filtersString) => BaseFiltersParser
    .perform(filtersString, this.formatAggregationForReferences, this.formatConditionForReferences);
}

/**
 * The condition a related record must meet to be seen, when the server flags its collection's
 * scope as applying to related records; null when nothing restricts it. A scope that cannot be
 * checked lets no related record be seen, as the records it serves are then empty.
 */
FiltersParser.relatedScopeCondition = async (field, user, timezone, options) => {
  if (!field?.reference) return null;

  const collectionName = utils.getReferenceCollectionName(field.reference);
  try {
    if (!await Interface.scopeManager.scopeAppliesToRelatedRecords(user, collectionName)) {
      return null;
    }

    const relatedModel = utils.getReferenceModel(options, field.reference);
    if (!relatedModel) throw new Error(`the model ${collectionName} is not loaded`);

    const params = await getScopedParams({ timezone }, relatedModel, user);
    if (!params.filters) return null;

    const scopeParser = new FiltersParser(relatedModel, timezone, options);
    const filters = await scopeParser.replaceAllReferences(params.filters);
    return await scopeParser.perform(asRequested(filters));
  } catch (error) {
    Interface.logger.warn(warningFor(collectionName, error));
    return MATCHES_NOTHING;
  }
};

// The keys of the related records matching `condition`, read without loading the records.
// An aggregate matches a scope's values as the filters parser built them, as a scope on the
// listed collection is matched, where `find` would cast them and throw on some.
FiltersParser.relatedKeys = async (field, condition, options) => {
  const relatedModel = utils.getReferenceModel(options, field.reference);
  if (!relatedModel) return [];

  const referencedKey = utils.getReferenceField(field.reference);
  const records = await relatedModel
    .aggregate([{ $match: condition }, { $project: { [referencedKey]: 1 } }]);
  return records.map((record) => record[referencedKey]);
};

// The keys of the related records `scope` lets through, among `amongKeys` when given.
FiltersParser.relatedKeysAmong = async (field, scope, amongKeys, options) => {
  if (scope === MATCHES_NOTHING) return [];

  const referencedKey = utils.getReferenceField(field.reference);
  const condition = amongKeys
    ? { $and: [{ [referencedKey]: { $in: amongKeys } }, scope] }
    : scope;
  return FiltersParser.relatedKeys(field, condition, options);
};

// The keys that are those of a record, among the ones given: any may be when the collection is not
// loaded. Read without the hooks of the project, which may leave a record out.
FiltersParser.existingKeysAmong = async (field, keys, options) => {
  const relatedModel = utils.getReferenceModel(options, field.reference);
  if (!relatedModel) return keys;

  const referencedKey = utils.getReferenceField(field.reference);
  const { discriminatorMapping: kind } = relatedModel.schema;
  const records = await relatedModel.collection.find({
    [referencedKey]: { $in: keys }, ...(kind && !kind.isRoot ? { [kind.key]: kind.value } : {}),
  }, { projection: { [referencedKey]: 1 } }).toArray();
  return records.map((record) => record[referencedKey]);
};

/**
 * The conditions of `params.filters` for `user`. When getScopedParams kept the caller's own scope
 * apart, it is intersected as written, as agent v2 does: it decides which rows exist for them, so
 * related scopes restrict only the request's filters.
 */
FiltersParser.scopedConditions = async (model, params, options, user) => {
  const conditionsOf = async (parser, filters) => {
    if (!filters) return [];
    const replaced = await parser.replaceAllReferences(filters);
    return [await parser.perform(asRequested(replaced))];
  };
  const parser = new FiltersParser(model, params.timezone, options, user);
  if (!params.scopeKeptApart) return conditionsOf(parser, params.filters);

  const scopeParser = new FiltersParser(model, params.timezone, options);
  return [
    ...await conditionsOf(parser, params.requestFilters),
    ...await conditionsOf(scopeParser, params.scopeFilters),
  ];
};

FiltersParser.MATCHES_NOTHING = MATCHES_NOTHING;
FiltersParser.warningFor = warningFor;

module.exports = FiltersParser;
