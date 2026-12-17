import { Schemas } from 'forest-express';
import _ from 'lodash';
import moment from 'moment';
import utils from '../utils/schema';
import getScopedParams from '../utils/scopes';
import QueryBuilder from './query-builder';
import {
  emptyHiddenHeldKeys, redactKeysHeldBy, visibleJoinedRowsStages,
} from './related-record-scopes';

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
    const stages = await visibleJoinedRowsStages(field, this._user, timezone, this._opts);
    if (stages) jsonQuery.push(...stages);
  }

  async perform() {
    const params = await getScopedParams(this._params, this._model, this._user);
    const field = _.find(this._schema.fields, { field: params.groupByFieldName });
    const queryBuilder = new QueryBuilder(this._model, params, this._opts, this._user);
    const populateGroupByField = this._getReference(params.groupByFieldName);
    const groupByFieldName = populateGroupByField
      ? params.groupByFieldName.replace(':', '.') : params.groupByFieldName;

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

    const subFieldName = params.groupByFieldName.split(':')[1];
    if (populateGroupByField && subFieldName) {
      records.value = await emptyHiddenHeldKeys(
        populateGroupByField, subFieldName, records.value, this._user, params.timezone, this._opts,
      );
    }
    // Grouped by the reference itself, each slice is keyed by the related record served whole.
    if (populateGroupByField && !subFieldName) {
      const relatedRecords = records.value.map((slice) => slice.key).filter(_.isPlainObject);
      await redactKeysHeldBy(
        utils.getReferenceModel(this._opts, populateGroupByField.reference),
        relatedRecords, this._user, params.timezone,
      );
    }

    if (field && field.type === 'Date') {
      _.each(records.value, (record) => {
        record.key = moment(record.key).format('DD/MM/YYYY HH:mm:ss');
      });
    }

    return records;
  }
}

module.exports = PieStatGetter;
