const _ = require('lodash');
const Interface = require('forest-express');
const createError = require('http-errors');
const ResourcesGetter = require('./resources-getter');
const utils = require('../utils/schema');
const Flattener = require('./flattener');
const { isObjectId } = require('../utils/object-id');
const { default: redactRelatedRecords } = require('./related-record-scopes');
const { keepHiddenKeys, replaceChangedKinds, withoutHiddenKeys } = require('./hidden-keys-keeper');
const { isRefusedSave } = require('./errors');

class ResourceUpdater {
  constructor(model, params, record, user, { redactRelatedRecords: redact = true } = {}) {
    this._model = model;
    this._params = params;
    this._record = record;
    this._user = user;
    this._redactRelatedRecords = redact;
  }

  async perform() {
    const modelName = utils.getModelName(this._model);
    const schema = Interface.Schemas.schemas[utils.getModelName(this._model)];

    const recordId = this._getRecordId();
    if (!await this._isAllowed(recordId)) {
      throw createError(404, `The ${this._model.name} #${recordId} does not exist.`);
    }

    // NOTICE: Old versions of MongoDB (2.X) seem to refuse the presence of
    //         the _id in the $set. So we remove it. It is useless anyway.
    delete this._record._id;

    const flattenedFields = Flattener.getFlattenedFieldsName(schema.fields);
    const changes = await keepHiddenKeys(
      this._model, recordId, this._record, this._user, this._params.timezone,
      { isReadAsStored: !this._redactRelatedRecords },
    );
    const flattened = Flattener.flattenRecordDataForUpdates(changes, null, flattenedFields);
    const update = await replaceChangedKinds(
      this._model, recordId, flattened, this._user, this._params.timezone,
    );

    const query = this._model.findByIdAndUpdate(
      recordId,
      { $set: update },
      { new: true, runValidators: true },
    );

    _.each(schema.fields, (field) => {
      if (field.reference) { query.populate({ path: field.field, strictPopulate: false }); }
    });

    let updatedRecord;
    try {
      updatedRecord = await query.lean().exec();
    } catch (cause) {
      const saved = update === flattened ? changes : update;
      const error = await withoutHiddenKeys(cause, this._record, saved, {
        model: this._model, recordId, user: this._user, timezone: this._params.timezone,
      });
      // Answered without an agent log, or already logged.
      if (isRefusedSave(error) || error !== cause) throw error;
      Interface.logger.error(`Cannot update the ${modelName} #${recordId} because of an unexpected issue: ${error}`);
      throw error;
    }

    if (updatedRecord && this._redactRelatedRecords) {
      await redactRelatedRecords(this._model, [updatedRecord], this._user, this._params.timezone);
    }

    return updatedRecord;
  }

  // The record the URL names. A body id may only repeat it, and a caller that passes
  // no record id falls back to the body's, as long as it is a single value.
  _getRecordId() {
    const { recordId } = this._params;
    const bodyId = this._record._id;
    const isSingleValue = (id) => ['string', 'number'].includes(typeof id) || isObjectId(id);

    if (bodyId !== undefined && !isSingleValue(bodyId)) {
      throw createError(400, 'The record id must be a single value.');
    }
    if (recordId === undefined || recordId === null) {
      if (bodyId === undefined) throw createError(400, 'The record id is missing.');
      return bodyId;
    }
    if (bodyId !== undefined && String(bodyId) !== String(recordId)) {
      throw createError(400, 'The record id in the body does not match the URL.');
    }

    return recordId;
  }

  /**
   * Check if the record is in scope for the given user.
   * We can't do that in a single request to mongo, as checking scopes requires using
   * an aggregation pipeline to perform $lookups
   */
  async _isAllowed(recordId) {
    const params = {
      timezone: this._params.timezone,
      filters: JSON.stringify({ field: '_id', operator: 'equal', value: recordId }),
    };

    return await new ResourcesGetter(this._model, null, params, this._user).count() === 1;
  }
}

module.exports = ResourceUpdater;
