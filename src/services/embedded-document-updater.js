const _ = require('lodash');
const { withoutHiddenFields, withoutHiddenKeys } = require('./hidden-fields');

class EmbeddedDocumentUpdater {
  constructor(model, params, association, record, user) {
    this._model = model;
    this._params = params;
    this._association = association;
    this._record = record;
    this._user = user;
  }

  async perform() {
    const { recordId } = this._params;
    const recordIndex = parseInt(this._params.recordIndex, 10);

    delete this._record._id;

    const changes = _.mapKeys(this._record, (_value, name) => `${this._association}.${recordIndex}.${name}`);
    // The versions of forest-express that do not give the user save the element as sent.
    const $set = this._user ? await withoutHiddenFields(
      this._model, recordId, changes, this._user, this._params.timezone,
    ) : changes;

    try {
      return await this._model.findByIdAndUpdate(recordId, { $set });
    } catch (error) {
      if (!this._user) throw error;
      throw await withoutHiddenKeys(error, {
        model: this._model, recordId, user: this._user, timezone: this._params.timezone,
      });
    }
  }
}

module.exports = EmbeddedDocumentUpdater;
