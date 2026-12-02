import _ from 'lodash';
import createError from 'http-errors';
import Interface, { BaseFiltersParser, BaseOperatorDateParser, SchemaUtils } from 'forest-express';
import { NoMatchingOperatorError, InvalidFiltersFormatError } from './errors';
import utils from '../utils/schema';
import Flattener from './flattener';

const AGGREGATOR_OPERATORS = ['and', 'or'];

const { FLATTEN_SEPARATOR } = Flattener;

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

function FiltersParser(model, timezone, options) {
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
      case mongooseTypes.ObjectId:
        return parseObjectId;
      case 'String':
      case String:
      case mongooseTypes.String:
        return parseString;
      default: return isOtherTextOrObjectIdType(type) ? refuseObject : parseOther;
    }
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

    if (!fieldType) return (val) => val;

    const parse = this.getParserForType(fieldType);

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
        return parseFct(value);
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
      return condition;
    }

    // Mongoose Aggregate don't parse the value automatically.
    const field = SchemaUtils.getField(modelSchema, fieldName);

    if (!field) {
      throw new InvalidFiltersFormatError(`Field '${fieldName}' not found on collection '${modelSchema.name}'`);
    }

    if (!field.reference) {
      return condition;
    }

    const subModel = utils.getReferenceModel(options, field.reference);
    const subModelFilterParser = new FiltersParser(subModel, timezone, options);
    const newCondition = {
      operator: condition.operator,
      value: condition.value,
      field: Flattener.unflattenFieldName(subFieldName),
    };
    const query = await subModelFilterParser.perform(JSON.stringify(newCondition));
    const [, referencedKey] = field.reference.split('.');
    const subModelRecords = await subModel.find(query);
    const subModelIds = subModelRecords.map((record) => record[referencedKey]);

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

  this.replaceAllReferences = async (filtersString) => BaseFiltersParser
    .perform(filtersString, this.formatAggregationForReferences, this.formatConditionForReferences);
}

module.exports = FiltersParser;
