import { Schemas } from 'forest-express';
import _ from 'lodash';
import moment from 'moment';
import Flattener from './flattener';
import utils from '../utils/schema';
import getScopedParams from '../utils/scopes';
import QueryBuilder from './query-builder';
import { referencesPastMaps } from '../utils/held-references';
import { redactSlices, refuseHiddenKeys, visibleJoinedRowsStages } from './related-record-scopes';

class PieStatGetter {
  constructor(model, params, opts, user) {
    this._model = model;
    this._params = params;
    this._opts = { Mongoose: this._model.base, connections: this._model.base.connections };
    this._user = user;
    this._schema = Schemas.schemas[utils.getModelName(this._model)];
  }

  _getReference(fieldName) {
    const fieldNameWithoutSubField = fieldName.includes(':') ? fieldName.split(':')[0] : fieldName;
    const currentField = _.find(this._schema.fields, { field: fieldNameWithoutSubField });
    return currentField.reference ? currentField : null;
  }

  // A row whose related record the scope hides is left out, rather than grouped by a hidden value.
  async _leaveOutHiddenRelatedRecords(field, timezone, jsonQuery) {
    const stages = await visibleJoinedRowsStages(
      field, this._user, timezone, this._opts, this._model, jsonQuery,
    );
    if (stages) jsonQuery.push(...stages);
  }

  async perform() {
    const params = await getScopedParams(this._params, this._model, this._user);
    const field = _.find(this._schema.fields, { field: params.groupByFieldName });
    const queryBuilder = new QueryBuilder(this._model, params, this._opts, this._user);
    const populateGroupByField = this._getReference(params.groupByFieldName);
    const groupByFieldName = populateGroupByField
      ? params.groupByFieldName.replace(':', '.') : params.groupByFieldName;
    const subFieldName = params.groupByFieldName.split(':')[1];
    // A label is served as a list of the records it is read from serves it.
    const isOnRelated = Boolean(populateGroupByField && subFieldName);
    const labelModel = isOnRelated
      ? utils.getReferenceModel(this._opts, populateGroupByField.reference) : this._model;
    const labelPath = Flattener.unflattenFieldName(subFieldName ?? groupByFieldName);

    await refuseHiddenKeys(this._model, [params.aggregateFieldName], this._user, params.timezone);
    // A part of a key does not tell whose it is, nor does a label no type is found for.
    const holderPath = labelPath.split('.').slice(0, -1).join('.');
    const isPastMaps = referencesPastMaps(labelModel, labelPath).length > 0;
    await refuseHiddenKeys(
      labelModel, [isPastMaps ? labelPath : holderPath], this._user, params.timezone,
    );

    const jsonQuery = await queryBuilder.getQueryWithFiltersAndJoins(null);
    if (populateGroupByField) {
      queryBuilder.addJoinToQuery(populateGroupByField, jsonQuery);
      await this._leaveOutHiddenRelatedRecords(populateGroupByField, params.timezone, jsonQuery);
    }

    const query = this._model.aggregate(jsonQuery);

    let sum = 1;
    if (params.aggregateFieldName) {
      sum = `$${params.aggregateFieldName}`;
    }

    const records = {
      value: await query
        .group({
          _id: `$${groupByFieldName}`,
          count: { $sum: sum },
        })
        .project({
          key: '$_id',
          value: '$count',
          _id: false,
        })
        .sort({ value: -1 })
        .exec(),
    };

    records.value = await redactSlices(
      labelModel,
      labelPath,
      isOnRelated && Array.isArray(populateGroupByField.type) ? 1 : 0,
      records.value,
      this._user,
      params.timezone,
    );

    if (field && field.type === 'Date') {
      _.each(records.value, (record) => {
        record.key = moment(record.key).format('DD/MM/YYYY HH:mm:ss');
      });
    }

    return records;
  }
}

module.exports = PieStatGetter;
