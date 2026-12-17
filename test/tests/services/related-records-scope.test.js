import _ from 'lodash';
import mongoose from 'mongoose';
import loadFixture from 'mongoose-fixture-loader';
import Interface from 'forest-express';
import mongooseConnect from '../../utils/mongoose-connect';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import HasManyGetter from '../../../src/services/has-many-getter';
import ResourceCreator from '../../../src/services/resource-creator';
import ResourceUpdater from '../../../src/services/resource-updater';
import PieStatGetter from '../../../src/services/pie-stat-getter';
import ValueStatGetter from '../../../src/services/value-stat-getter';
import LineStatGetter from '../../../src/services/line-stat-getter';
import redactRelatedRecords from '../../../src/services/related-record-scopes';
import FiltersParser from '../../../src/services/filters-parser';

const user = { renderingId: 1, id: 7 };
const options = { Mongoose: mongoose, connections: { mongoose } };
const timezone = 'Europe/Paris';

const IN_SCOPE_ID = '61224d776a326fb40f000001';
const OUT_OF_SCOPE_ID = '61224d776a326fb40f000002';
const UNREFERENCED_ID = '61224d776a326fb40f000003';
const DELETED_ID = '61224d776a326fb40f000004';
const SPONSOR_ID = '61224d776a326fb40f000031';
const IN_SCOPE_TX = '61224d776a326fb40f000011';
const OUT_OF_SCOPE_TX = '61224d776a326fb40f000012';
const NO_BENEFICIARY_TX = '61224d776a326fb40f000013';
const DANGLING_TX = '61224d776a326fb40f000015';
const ACCOUNT_ID = '61224d776a326fb40f000021';
const EMPTY_ACCOUNT_ID = '61224d776a326fb40f000022';
const CREATED_TX = '61224d776a326fb40f000014';

const CUSTOMER_SCOPE = { field: 'country', operator: 'equal', value: 'FR' };
const AS_STORED = { redactRelatedRecords: false };
const PAID_AT = new Date('2026-11-10T10:00:00Z');

// Set by a test to make the customers' `pre('find')` hook leave Bob out.
let hideBobOnFind = false;
// Set by a test to make the customers' `post('find')` hook call a document method.
let readDocumentsOnFind = false;

const listParams = {
  fields: { RrsTransaction: '_id,amount,beneficiary' },
  page: { number: '1', size: '30' },
  sort: 'amount',
  timezone,
};

describe('service > related records scope', () => {
  let TransactionModel;
  let CustomerModel;
  let AccountModel;
  let getScopeSpy;
  let appliesSpy;
  let warnSpy;

  beforeAll(async () => {
    Interface.Schemas = {
      schemas: {
        RrsTransaction: {
          name: 'RrsTransaction',
          idField: '_id',
          primaryKeys: ['_id'],
          searchFields: [],
          fields: [
            { field: '_id', type: 'String', isRequired: true },
            { field: 'amount', type: 'Number' },
            { field: 'paidAt', type: 'Date' },
            { field: 'beneficiary', type: 'String', reference: 'RrsCustomer._id' },
            { field: 'payer', type: 'String', reference: 'RrsCustomer._id' },
            { field: 'details@@@payee', type: 'String', reference: 'RrsCustomer._id' },
            {
              field: 'smartPayee', type: 'String', reference: 'RrsCustomer._id', isVirtual: true,
            },
            {
              field: 'smartTicket', type: 'String', reference: 'RrsSmartTicket.id', isVirtual: true,
            },
          ],
        },
        RrsCustomer: {
          name: 'RrsCustomer',
          idField: '_id',
          primaryKeys: ['_id'],
          searchFields: [],
          fields: [
            { field: '_id', type: 'String' },
            { field: 'name', type: 'String' },
            { field: 'country', type: 'String' },
            { field: 'referrer', type: 'String' },
            { field: 'points', type: 'Number' },
            { field: 'sponsor', type: 'String' },
            { field: 'referredBy', type: 'String', reference: 'RrsCustomer._id' },
            { field: 'meta@@@owner', type: 'String', reference: 'RrsCustomer._id' },
            {
              field: 'nameAndCountry',
              type: 'String',
              isVirtual: true,
              filter: ({ condition }) => ({
                $expr: { $eq: [{ $concat: ['$name', ' ', '$country'] }, condition.value] },
              }),
            },
          ],
        },
        RrsAccount: {
          name: 'RrsAccount',
          idField: '_id',
          primaryKeys: ['_id'],
          searchFields: [],
          fields: [
            { field: '_id', type: 'String' },
            { field: 'transactions', type: ['String'], reference: 'RrsTransaction._id' },
          ],
        },
      },
    };

    await mongooseConnect();

    const customerSchema = new mongoose.Schema({
      _id: { type: 'ObjectId' },
      name: { type: String },
      country: { type: String },
      referrer: { type: 'ObjectId' },
      points: { type: Number },
      sponsor: { type: mongoose.Types.ObjectId },
      referredBy: { type: 'ObjectId' },
      meta: { owner: { type: 'ObjectId' } },
    });
    customerSchema.pre('find', function leaveOutBob() {
      if (hideBobOnFind) this.and([{ name: { $ne: 'Bob' } }]);
    });
    customerSchema.post('find', (docs) => {
      if (readDocumentsOnFind) docs.forEach((doc) => doc.toObject());
    });
    CustomerModel = mongoose.model('RrsCustomer', customerSchema, 'rrs_customers');
    TransactionModel = mongoose.model('RrsTransaction', new mongoose.Schema({
      _id: { type: 'ObjectId' },
      amount: { type: Number, min: 0 },
      paidAt: { type: Date },
      beneficiary: { type: 'ObjectId', ref: 'RrsCustomer' },
      payer: { type: mongoose.Types.ObjectId },
      details: { payee: { type: 'ObjectId' } },
    }), 'rrs_transactions');
    AccountModel = mongoose.model('RrsAccount', new mongoose.Schema({
      _id: { type: 'ObjectId' },
      transactions: [{ type: 'ObjectId', ref: 'RrsTransaction' }],
    }), 'rrs_accounts');

    await Promise.all([
      CustomerModel.deleteMany({}), TransactionModel.deleteMany({}), AccountModel.deleteMany({}),
    ]);
    await Promise.all([
      loadFixture(CustomerModel, [
        {
          _id: IN_SCOPE_ID, name: 'Alice', country: 'FR', points: 10, sponsor: SPONSOR_ID,
        },
        {
          _id: OUT_OF_SCOPE_ID, name: 'Bob', country: 'DE', points: 20,
        },
        { _id: UNREFERENCED_ID, name: 'Carol', country: 'FR' },
      ]),
      loadFixture(TransactionModel, [
        {
          _id: IN_SCOPE_TX, amount: 10, paidAt: PAID_AT, beneficiary: IN_SCOPE_ID,
        },
        {
          _id: OUT_OF_SCOPE_TX, amount: 20, paidAt: PAID_AT, beneficiary: OUT_OF_SCOPE_ID,
        },
        {
          _id: NO_BENEFICIARY_TX, amount: 30, paidAt: PAID_AT, beneficiary: null,
        },
      ]),
      loadFixture(AccountModel, [
        { _id: ACCOUNT_ID, transactions: [IN_SCOPE_TX, OUT_OF_SCOPE_TX] },
      ]),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.close();
  });

  beforeEach(() => {
    getScopeSpy = jest.spyOn(Interface.scopeManager, 'getScopeForUser')
      .mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsCustomer' ? CUSTOMER_SCOPE : null));
    appliesSpy = jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords')
      .mockImplementation(async (_user, collectionName) => collectionName === 'RrsCustomer');
    warnSpy = jest.spyOn(Interface.logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Alice, the related record in scope, holds a key to `referrerId` for the time of `run`.
  const whileAliceReferredBy = async (referrerId, run) => {
    await CustomerModel.updateOne({ _id: IN_SCOPE_ID }, { referredBy: referrerId });
    try {
      await run();
    } finally {
      await CustomerModel.updateOne({ _id: IN_SCOPE_ID }, { $unset: { referredBy: 1 } });
    }
  };

  const beneficiaries = (records) => records
    .map((record) => [String(record._id), record.beneficiary ? record.beneficiary.name : null]);

  describe('when listing records', () => {
    it('serves empty a related record outside its collection scope and keeps the row', async () => {
      expect.assertions(1);

      const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
        .perform();

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, 'Alice'],
        [OUT_OF_SCOPE_TX, null],
        [NO_BENEFICIARY_TX, null],
      ]);
    });

    it('keeps every field of a related record inside its collection scope', async () => {
      expect.assertions(1);

      const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
        .perform();

      expect(records[0].beneficiary).toStrictEqual({
        _id: new mongoose.Types.ObjectId(IN_SCOPE_ID),
        name: 'Alice',
        country: 'FR',
        points: 10,
        sponsor: new mongoose.Types.ObjectId(SPONSOR_ID),
        __v: 0,
      });
    });

    it('empties the key a served related record holds to a record outside its collection scope', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
          .perform();

        expect(records[0].beneficiary.referredBy).toBeNull();
      });
    });

    it('keeps the key a served related record holds to a record inside its collection scope', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(UNREFERENCED_ID, async () => {
        const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
          .perform();

        expect(records[0].beneficiary.referredBy)
          .toStrictEqual(new mongoose.Types.ObjectId(UNREFERENCED_ID));
      });
    });

    it('applies a related scope testing an ObjectId field as blank', async () => {
      expect.assertions(1);

      getScopeSpy.mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsCustomer' ? {
          aggregator: 'and',
          conditions: [CUSTOMER_SCOPE, { field: 'referrer', operator: 'blank', value: null }],
        } : null));

      const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
        .perform();

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, 'Alice'],
        [OUT_OF_SCOPE_TX, null],
        [NO_BENEFICIARY_TX, null],
      ]);
    });

    it('asks whether the related collection scope applies to related records for the user', async () => {
      expect.assertions(1);

      await new ResourcesGetter(TransactionModel, options, listParams, user).perform();

      expect(appliesSpy).toHaveBeenCalledWith(user, 'RrsCustomer');
    });

    it('serves the related record as stored when its scope does not apply to related records', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);

      const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
        .perform();

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, 'Alice'],
        [OUT_OF_SCOPE_TX, 'Bob'],
        [NO_BENEFICIARY_TX, null],
      ]);
    });

    it('serves the related record as stored when the user has no scope on its collection', async () => {
      expect.assertions(1);

      getScopeSpy.mockResolvedValue(null);

      const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
        .perform();

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, 'Alice'],
        [OUT_OF_SCOPE_TX, 'Bob'],
        [NO_BENEFICIARY_TX, null],
      ]);
    });

    it('serves every related record empty and warns when its scope cannot be checked', async () => {
      expect.assertions(2);

      getScopeSpy.mockImplementation(async (_user, collectionName) => {
        if (collectionName === 'RrsCustomer') throw new Error('scope unavailable');
        return null;
      });

      const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
        .perform();

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, null],
        [OUT_OF_SCOPE_TX, null],
        [NO_BENEFICIARY_TX, null],
      ]);
      expect(warnSpy).toHaveBeenCalledWith(
        'Related RrsCustomer records served empty, their scope could not be checked: scope unavailable',
      );
    });

    it('does not check any scope when no related record is loaded', async () => {
      expect.assertions(2);

      const params = { ...listParams, fields: { RrsTransaction: '_id,amount' } };

      const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
        .perform();

      expect(records).toHaveLength(3);
      expect(appliesSpy).not.toHaveBeenCalled();
    });

    it('serves related records as stored when the caller asks for them as stored', async () => {
      expect.assertions(1);

      const [records] = await new ResourcesGetter(
        TransactionModel, options, listParams, user, AS_STORED,
      ).perform();

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, 'Alice'],
        [OUT_OF_SCOPE_TX, 'Bob'],
        [NO_BENEFICIARY_TX, null],
      ]);
    });

    it('counts every row, those whose related record is served empty included', async () => {
      expect.assertions(1);

      const count = await new ResourcesGetter(TransactionModel, options, listParams, user).count();

      expect(count).toBe(3);
    });
  });

  describe('when getting one record', () => {
    it('serves empty a related record outside its collection scope', async () => {
      expect.assertions(1);

      const record = await new ResourceGetter(
        TransactionModel, { timezone, recordId: OUT_OF_SCOPE_TX }, user,
      ).perform();

      expect(record).toStrictEqual({
        _id: new mongoose.Types.ObjectId(OUT_OF_SCOPE_TX),
        amount: 20,
        paidAt: PAID_AT,
        beneficiary: null,
        __v: 0,
      });
    });

    it('keeps a related record inside its collection scope', async () => {
      expect.assertions(1);

      const record = await new ResourceGetter(
        TransactionModel, { timezone, recordId: IN_SCOPE_TX }, user,
      ).perform();

      expect(record.beneficiary).toStrictEqual({
        _id: new mongoose.Types.ObjectId(IN_SCOPE_ID),
        name: 'Alice',
        country: 'FR',
        points: 10,
        sponsor: new mongoose.Types.ObjectId(SPONSOR_ID),
        __v: 0,
      });
    });
  });

  describe('when getting one record whose related record holds a key', () => {
    it('empties the key to a record outside its collection scope', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        const params = { recordId: IN_SCOPE_TX, timezone };
        const record = await new ResourceGetter(TransactionModel, params, user).perform();

        expect(record.beneficiary.referredBy).toBeNull();
      });
    });
  });

  describe('when getting one record as stored', () => {
    it('serves the related record as stored', async () => {
      expect.assertions(1);

      const record = await new ResourceGetter(
        TransactionModel, { timezone, recordId: OUT_OF_SCOPE_TX }, user, AS_STORED,
      ).perform();

      expect(record.beneficiary.name).toBe('Bob');
    });
  });

  describe('when updating a record', () => {
    const update = (redaction) => new ResourceUpdater(
      TransactionModel, { timezone, recordId: OUT_OF_SCOPE_TX }, { amount: 20 }, user, redaction,
    ).perform();

    it('serves empty the related record of the updated record outside its collection scope', async () => {
      expect.assertions(1);

      const record = await update();

      expect(record.beneficiary).toBeNull();
    });

    it('serves the related record as stored when the caller asks for it as stored', async () => {
      expect.assertions(1);

      const record = await update(AS_STORED);

      expect(record.beneficiary.name).toBe('Bob');
    });
  });

  describe('when creating a record', () => {
    const create = async (redaction) => {
      const record = await new ResourceCreator(
        TransactionModel,
        { timezone },
        { _id: CREATED_TX, amount: 40, beneficiary: OUT_OF_SCOPE_ID },
        user,
        redaction,
      ).perform();
      await TransactionModel.deleteOne({ _id: record._id });
      return record;
    };

    it('serves empty the related record of the created record outside its collection scope', async () => {
      expect.assertions(1);

      const record = await create();

      expect(record.beneficiary).toBeNull();
    });

    it('serves the related record as stored when the caller asks for it as stored', async () => {
      expect.assertions(1);

      const record = await create(AS_STORED);

      expect(record.beneficiary.name).toBe('Bob');
    });
  });

  describe('when filtering on a field of a related record', () => {
    const filtered = async (operator, value, subField = 'name') => {
      const params = {
        ...listParams,
        filters: JSON.stringify({ field: `beneficiary:${subField}`, operator, value }),
      };
      const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
        .perform();
      return records.map((record) => String(record._id));
    };

    it('does not match a related record outside its collection scope on its hidden value', async () => {
      expect.assertions(1);

      expect(await filtered('equal', 'Bob')).toStrictEqual([]);
    });

    it('matches a related record inside its collection scope', async () => {
      expect.assertions(1);

      expect(await filtered('equal', 'Alice')).toStrictEqual([IN_SCOPE_TX]);
    });

    it('does not match a related record outside its collection scope as blank', async () => {
      expect.assertions(1);

      await CustomerModel.updateOne({ _id: OUT_OF_SCOPE_ID }, { $unset: { name: 1 } });
      try {
        expect(await filtered('blank', null)).toStrictEqual([NO_BENEFICIARY_TX]);
      } finally {
        await CustomerModel.updateOne({ _id: OUT_OF_SCOPE_ID }, { name: 'Bob' });
      }
    });

    it('does not match a key the related record holds to a record outside its collection scope', async () => {
      expect.assertions(2);

      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        expect(await filtered('equal', OUT_OF_SCOPE_ID, 'referredBy')).toStrictEqual([]);
        expect(await filtered('present', null, 'referredBy')).toStrictEqual([]);
      });
    });

    it('refuses a filter on a flattened reference the related record holds', async () => {
      expect.assertions(1);

      await expect(filtered('equal', OUT_OF_SCOPE_ID, 'meta@@@owner'))
        .rejects.toThrow("Field 'meta.owner' not found on collection 'RrsCustomer'");
    });

    it('matches a key the related record holds to a record inside its collection scope', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(UNREFERENCED_ID, async () => {
        expect(await filtered('equal', UNREFERENCED_ID, 'referredBy')).toStrictEqual([IN_SCOPE_TX]);
      });
    });

    it('matches a list of numbers given as text on a field of a related record', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);

      expect(await filtered('in', '10,20', 'points')).toStrictEqual([IN_SCOPE_TX, OUT_OF_SCOPE_TX]);
    });

    it('matches an id given as text on a related field typed mongoose.Types.ObjectId', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);

      expect(await filtered('equal', SPONSOR_ID, 'sponsor')).toStrictEqual([IN_SCOPE_TX]);
    });

    it.each([
      ['not_equal', 'Alice'],
      ['not_contains', 'x'],
    ])('does not match a related record outside its collection scope on %s %s', async (operator, value) => {
      expect.assertions(1);

      expect(await filtered(operator, value)).not.toContain(OUT_OF_SCOPE_TX);
    });

    it('matches on a negated operator the related records inside their collection scope only', async () => {
      expect.assertions(1);

      expect(await filtered('not_equal', 'Carol')).toStrictEqual([IN_SCOPE_TX]);
    });

    it('does not count a row on the hidden value of its related record', async () => {
      expect.assertions(1);

      const params = {
        ...listParams,
        filters: JSON.stringify({ field: 'beneficiary:name', operator: 'equal', value: 'Bob' }),
      };
      const count = await new ResourcesGetter(TransactionModel, options, params, user).count();

      expect(count).toBe(0);
    });

    it('matches the stored value when the related scope does not apply to related records', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);

      expect(await filtered('equal', 'Bob')).toStrictEqual([OUT_OF_SCOPE_TX]);
    });

    it('matches no related record and warns when its scope cannot be checked', async () => {
      expect.assertions(2);

      getScopeSpy.mockImplementation(async (_user, collectionName) => {
        if (collectionName === 'RrsCustomer') throw new Error('scope unavailable');
        return null;
      });

      expect(await filtered('equal', 'Alice')).toStrictEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        'Related RrsCustomer records served empty, their scope could not be checked: scope unavailable',
      );
    });

    it('does not match a hidden value in a has-many relation', async () => {
      expect.assertions(1);

      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
        filters: JSON.stringify({ field: 'beneficiary:name', operator: 'equal', value: 'Bob' }),
      };
      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();

      expect(records).toStrictEqual([]);
    });

    it('matches a related record inside its collection scope in a has-many relation', async () => {
      expect.assertions(1);

      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
        filters: JSON.stringify({ field: 'beneficiary:name', operator: 'equal', value: 'Alice' }),
      };
      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();

      expect(records.map((record) => String(record._id))).toStrictEqual([IN_SCOPE_TX]);
    });

    it('sums a row whose related record is inside its collection scope in a value chart', async () => {
      expect.assertions(1);

      const params = {
        timezone,
        filter: { field: 'beneficiary:name', operator: 'equal', value: 'Alice' },
      };
      const result = await new ValueStatGetter(TransactionModel, params, options, user).perform();

      expect(result).toStrictEqual({ value: { countCurrent: 1 } });
    });

    it('does not sum a row on the hidden value of its related record in a value chart', async () => {
      expect.assertions(1);

      const params = {
        timezone,
        filter: { field: 'beneficiary:name', operator: 'equal', value: 'Bob' },
      };
      const result = await new ValueStatGetter(TransactionModel, params, options, user).perform();

      expect(result).toStrictEqual({ value: { countCurrent: 0 } });
    });
  });

  describe('when filtering on the reference to a related record', () => {
    const filtered = async (operator, value) => {
      const params = {
        ...listParams,
        filters: JSON.stringify({ field: 'beneficiary', operator, value }),
      };
      const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
        .perform();
      return records.map((record) => String(record._id));
    };

    it('does not match the key of a related record outside its collection scope', async () => {
      expect.assertions(1);

      expect(await filtered('equal', OUT_OF_SCOPE_ID)).toStrictEqual([]);
    });

    it('matches the key of a related record inside its collection scope', async () => {
      expect.assertions(1);

      expect(await filtered('equal', IN_SCOPE_ID)).toStrictEqual([IN_SCOPE_TX]);
    });

    it('matches nothing on a value that is not a key, as with the related scope off', async () => {
      expect.assertions(1);

      expect(await filtered('equal', 'abc')).toStrictEqual([]);
    });

    it('matches nothing on a text operator, as with the related scope off', async () => {
      expect.assertions(1);

      expect(await filtered('contains', 'abc')).toStrictEqual([]);
    });

    it('matches on a negated text operator every row but one pointing to a hidden record', async () => {
      expect.assertions(1);

      expect(await filtered('not_contains', 'abc')).toStrictEqual([IN_SCOPE_TX, NO_BENEFICIARY_TX]);
    });

    it('matches on a negated operator the rows with no related record but not a hidden one', async () => {
      expect.assertions(1);

      expect(await filtered('not_equal', IN_SCOPE_ID)).toStrictEqual([NO_BENEFICIARY_TX]);
    });

    it('matches as present only the related records inside their collection scope', async () => {
      expect.assertions(1);

      expect(await filtered('present', null)).toStrictEqual([IN_SCOPE_TX]);
    });

    it('matches as blank only the rows with no related record', async () => {
      expect.assertions(1);

      expect(await filtered('blank', null)).toStrictEqual([NO_BENEFICIARY_TX]);
    });

    it('matches the stored key when the related scope does not apply to related records', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);

      expect(await filtered('equal', OUT_OF_SCOPE_ID)).toStrictEqual([OUT_OF_SCOPE_TX]);
    });

    it('does not match a hidden key in a has-many relation', async () => {
      expect.assertions(1);

      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
        filters: JSON.stringify({ field: 'beneficiary', operator: 'equal', value: OUT_OF_SCOPE_ID }),
      };
      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();

      expect(records).toStrictEqual([]);
    });
  });

  describe('when filtering on the reference to a related record in a has-many relation', () => {
    const listedChildren = async (operator, value) => {
      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
        filters: JSON.stringify({ field: 'beneficiary', operator, value }),
      };
      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();
      return records.map((record) => String(record._id));
    };

    it('matches the key of a related record inside its collection scope', async () => {
      expect.assertions(1);

      expect(await listedChildren('equal', IN_SCOPE_ID)).toStrictEqual([IN_SCOPE_TX]);
    });

    it('matches keys given as comma-separated text', async () => {
      expect.assertions(1);

      expect(await listedChildren('in', `${IN_SCOPE_ID},${OUT_OF_SCOPE_ID}`))
        .toStrictEqual([IN_SCOPE_TX]);
    });
  });

  describe('when searching', () => {
    beforeAll(() => { Interface.Schemas.schemas.RrsTransaction.searchFields = undefined; });
    afterAll(() => { Interface.Schemas.schemas.RrsTransaction.searchFields = []; });

    const searched = async (search) => {
      const params = { ...listParams, search };
      const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
        .perform();
      return records.map((record) => String(record._id));
    };

    it.each([
      ['outside', OUT_OF_SCOPE_ID],
      ['inside', IN_SCOPE_ID],
    ])('does not match the key of a related record %s its collection scope', async (_label, id) => {
      expect.assertions(1);

      expect(await searched(id)).toStrictEqual([]);
    });

    it('counts no row when the scoped reference is the only field searched', async () => {
      expect.assertions(1);

      Interface.Schemas.schemas.RrsTransaction.searchFields = ['beneficiary'];
      try {
        const params = { ...listParams, search: OUT_OF_SCOPE_ID };
        expect(await new ResourcesGetter(TransactionModel, options, params, user).count()).toBe(0);
      } finally {
        Interface.Schemas.schemas.RrsTransaction.searchFields = undefined;
      }
    });

    it('lists no row of a has-many relation when no field is left to search', async () => {
      expect.assertions(1);

      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
        search: 'Bob',
      };
      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();

      expect(records).toStrictEqual([]);
    });

    it('still matches the id of the listed record', async () => {
      expect.assertions(1);

      expect(await searched(OUT_OF_SCOPE_TX)).toStrictEqual([OUT_OF_SCOPE_TX]);
    });

    it('matches the stored key when the related scope does not apply to related records', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);

      expect(await searched(OUT_OF_SCOPE_ID)).toStrictEqual([OUT_OF_SCOPE_TX]);
    });

    it('does not match a hidden key in a has-many relation', async () => {
      expect.assertions(1);

      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
        search: OUT_OF_SCOPE_ID,
      };
      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();

      expect(records).toStrictEqual([]);
    });
  });

  describe('when filtering through a to-many reference', () => {
    const TRANSACTION_SCOPE = { field: 'amount', operator: 'less_than', value: 15 };

    const keysMatched = async (condition) => {
      getScopeSpy.mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsTransaction' ? TRANSACTION_SCOPE : null));
      appliesSpy.mockImplementation(async (_user, collectionName) => collectionName === 'RrsTransaction');
      const parser = new FiltersParser(AccountModel, timezone, options, user);
      const { value } = await parser.replaceAllReferences(JSON.stringify(condition));
      return value.map(String);
    };

    it('keeps out the related records outside their collection scope on a field of them', async () => {
      expect.assertions(1);

      expect(await keysMatched({ field: 'transactions:amount', operator: 'in', value: '10,20' }))
        .toStrictEqual([IN_SCOPE_TX]);
    });
  });

  describe('when filtering on a reference holding several related records', () => {
    it('does not match a negated key the reference holds beside another visible key', async () => {
      expect.assertions(1);

      getScopeSpy.mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsTransaction'
          ? { field: 'amount', operator: 'less_than', value: 25 }
          : null));
      appliesSpy.mockImplementation(async (_user, collectionName) => collectionName === 'RrsTransaction');
      const filters = JSON.stringify({ field: 'transactions', operator: 'not_equal', value: IN_SCOPE_TX });
      const conditions = await FiltersParser.scopedConditions(
        AccountModel, { filters, timezone }, options, user,
      );

      expect(await AccountModel.find({ $and: conditions }).lean()).toStrictEqual([]);
    });

    describe('when a row holds no related record in an empty list', () => {
      beforeAll(async () => {
        await AccountModel.create({ _id: EMPTY_ACCOUNT_ID, transactions: [] });
      });

      afterAll(async () => {
        await AccountModel.deleteOne({ _id: EMPTY_ACCOUNT_ID });
      });

      it('matches a negated key on that row as it does unscoped', async () => {
        expect.assertions(1);

        getScopeSpy.mockImplementation(async (_user, collectionName) => (
          collectionName === 'RrsTransaction'
            ? { field: 'amount', operator: 'less_than', value: 25 }
            : null));
        appliesSpy.mockImplementation(async (_user, collectionName) => collectionName === 'RrsTransaction');
        const filters = JSON.stringify({ field: 'transactions', operator: 'not_equal', value: IN_SCOPE_TX });
        const conditions = await FiltersParser.scopedConditions(
          AccountModel, { filters, timezone }, options, user,
        );
        const accounts = await AccountModel.find({ $and: conditions }).lean();

        expect(accounts.map(({ _id }) => String(_id))).toStrictEqual([EMPTY_ACCOUNT_ID]);
      });
    });
  });

  describe('when a chart filters on a field of a related record', () => {
    const lineChart = (value) => new LineStatGetter(TransactionModel, {
      timezone,
      groupByFieldName: 'paidAt',
      timeRange: 'Day',
      filter: { field: 'beneficiary:name', operator: 'equal', value },
    }, options, user).perform();

    const pieChart = (value) => new PieStatGetter(TransactionModel, {
      timezone,
      groupByFieldName: 'amount',
      filter: { field: 'beneficiary:name', operator: 'equal', value },
    }, options, user).perform();

    it('does not count a row on the hidden value of its related record in a line chart', async () => {
      expect.assertions(1);

      expect(await lineChart('Bob')).toStrictEqual({ value: [] });
    });

    it('counts a row whose related record is inside its collection scope in a line chart', async () => {
      expect.assertions(1);

      expect(await lineChart('Alice')).toStrictEqual({
        value: [{ label: '10/11/2026', values: { value: 1 } }],
      });
    });

    it('does not group a row on the hidden value of its related record in a pie chart', async () => {
      expect.assertions(1);

      expect(await pieChart('Bob')).toStrictEqual({ value: [] });
    });

    it('groups a row whose related record is inside its collection scope in a pie chart', async () => {
      expect.assertions(1);

      expect(await pieChart('Alice')).toStrictEqual({ value: [{ key: 10, value: 1 }] });
    });
  });

  describe('when grouping a pie chart by a field of a related record', () => {
    it('leaves out the rows whose related record is outside its collection scope', async () => {
      expect.assertions(1);

      const params = { timezone, groupByFieldName: 'beneficiary:name' };
      const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

      expect(_.sortBy(result.value, 'key')).toStrictEqual([
        { key: 'Alice', value: 1 },
        { key: null, value: 1 },
      ]);
    });

    it('leaves out the rows whose related record is outside a scope of several conditions', async () => {
      expect.assertions(1);

      getScopeSpy.mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsCustomer'
          ? {
            aggregator: 'and',
            conditions: [
              CUSTOMER_SCOPE,
              { field: 'name', operator: 'not_equal', value: 'Alice' },
            ],
          }
          : null));
      const params = { timezone, groupByFieldName: 'beneficiary:name' };
      const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

      expect(result.value).toStrictEqual([{ key: null, value: 1 }]);
    });

    it('leaves out the rows whose related record is outside a scope on a smart field', async () => {
      expect.assertions(1);

      getScopeSpy.mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsCustomer'
          ? { field: 'nameAndCountry', operator: 'equal', value: 'Alice FR' }
          : null));
      const params = { timezone, groupByFieldName: 'beneficiary:name' };
      const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

      expect(_.sortBy(result.value, 'key')).toStrictEqual([
        { key: 'Alice', value: 1 },
        { key: null, value: 1 },
      ]);
    });

    it('leaves out the rows whose related record is outside a scope combining a smart field', async () => {
      expect.assertions(1);

      getScopeSpy.mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsCustomer'
          ? {
            aggregator: 'or',
            conditions: [
              { field: 'nameAndCountry', operator: 'equal', value: 'Bob DE' },
              { field: 'name', operator: 'equal', value: 'Carol' },
            ],
          }
          : null));
      const params = { timezone, groupByFieldName: 'beneficiary:name' };
      const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

      expect(_.sortBy(result.value, 'key')).toStrictEqual([
        { key: 'Bob', value: 1 },
        { key: null, value: 1 },
      ]);
    });

    it('groups with the empty slice a key the related record holds to a record outside its scope', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        const params = { timezone, groupByFieldName: 'beneficiary:referredBy' };
        const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

        expect(result.value).toStrictEqual([{ key: null, value: 2 }]);
      });
    });

    it('labels a slice with a key the related record holds to a record inside its scope', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(UNREFERENCED_ID, async () => {
        const params = { timezone, groupByFieldName: 'beneficiary:referredBy' };
        const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

        expect(_.sortBy(result.value.map(({ key, value }) => ({ key: key && String(key), value })), 'key'))
          .toStrictEqual([
            { key: UNREFERENCED_ID, value: 1 },
            { key: null, value: 1 },
          ]);
      });
    });

    it('groups with the empty slice a hidden key whose rows add up to zero', async () => {
      expect.assertions(1);

      await TransactionModel.updateOne({ _id: IN_SCOPE_TX }, { amount: 0 });
      try {
        await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
          const params = {
            timezone, groupByFieldName: 'beneficiary:referredBy', aggregateFieldName: 'amount',
          };
          const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

          expect(result.value).toStrictEqual([{ key: null, value: 30 }]);
        });
      } finally {
        await TransactionModel.updateOne({ _id: IN_SCOPE_TX }, { amount: 10 });
      }
    });

    it('opens an empty slice for a hidden key when every row holds a key', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        const params = {
          timezone,
          groupByFieldName: 'beneficiary:referredBy',
          filter: { field: 'amount', operator: 'equal', value: 10 },
        };
        const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

        expect(result.value).toStrictEqual([{ key: null, value: 1 }]);
      });
    });

    it('labels a slice with a key the related record holds when no related scope applies', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);
      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        const params = { timezone, groupByFieldName: 'beneficiary:referredBy' };
        const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

        expect(result.value.map(({ key, value }) => ({ key: key && String(key), value })))
          .toStrictEqual([
            { key: null, value: 2 },
            { key: OUT_OF_SCOPE_ID, value: 1 },
          ]);
      });
    });

    it('leaves out the rows whose related record is hidden when grouping by the related record itself', async () => {
      expect.assertions(1);

      const params = { timezone, groupByFieldName: 'beneficiary' };
      const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

      expect(_.sortBy(result.value.map(({ key, value }) => ({ name: key && key.name, value })), 'name'))
        .toStrictEqual([
          { name: 'Alice', value: 1 },
          { name: null, value: 1 },
        ]);
    });

    it('empties a key the related record holds to a record outside its scope when grouping by it', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        const params = { timezone, groupByFieldName: 'beneficiary' };
        const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

        expect(result.value.filter(({ key }) => key).map(({ key }) => key.referredBy))
          .toStrictEqual([null]);
      });
    });

    it('keeps in the empty group a row referencing a deleted related record', async () => {
      expect.assertions(1);

      await TransactionModel.create({ _id: DANGLING_TX, amount: 40, beneficiary: DELETED_ID });

      try {
        const params = { timezone, groupByFieldName: 'beneficiary:name' };
        const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

        expect(_.sortBy(result.value, 'key')).toStrictEqual([
          { key: 'Alice', value: 1 },
          { key: null, value: 2 },
        ]);
      } finally {
        await TransactionModel.deleteOne({ _id: DANGLING_TX });
      }
    });

    it('keeps only the rows with no existing related record when its scope cannot be checked', async () => {
      expect.assertions(1);

      getScopeSpy.mockImplementation(async (_user, collectionName) => {
        if (collectionName === 'RrsCustomer') throw new Error('scope unavailable');
        return null;
      });
      await TransactionModel.create({ _id: DANGLING_TX, amount: 40, beneficiary: DELETED_ID });

      try {
        const params = { timezone, groupByFieldName: 'beneficiary:name' };
        const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

        expect(result.value).toStrictEqual([{ key: null, value: 2 }]);
      } finally {
        await TransactionModel.deleteOne({ _id: DANGLING_TX });
      }
    });

    it('keeps every row when the related scope does not apply to related records', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);

      const params = { timezone, groupByFieldName: 'beneficiary:name' };
      const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

      expect(_.sortBy(result.value, 'key')).toStrictEqual([
        { key: 'Alice', value: 1 },
        { key: 'Bob', value: 1 },
        { key: null, value: 1 },
      ]);
    });
  });

  describe('when the reference to a related record is immutable', () => {
    it('serves empty a related record outside its collection scope', async () => {
      expect.assertions(1);

      Interface.Schemas.schemas.RrsLockedTransaction = {
        ...Interface.Schemas.schemas.RrsTransaction, name: 'RrsLockedTransaction',
      };
      const LockedModel = mongoose.models.RrsLockedTransaction
        || mongoose.model('RrsLockedTransaction', new mongoose.Schema({
          _id: { type: 'ObjectId' },
          amount: { type: Number },
          beneficiary: { type: 'ObjectId', ref: 'RrsCustomer', immutable: true },
        }), 'rrs_transactions');

      const records = await LockedModel
        .find({ _id: { $in: [IN_SCOPE_TX, OUT_OF_SCOPE_TX] } }).sort({ amount: 1 })
        .populate('beneficiary');
      await redactRelatedRecords(LockedModel, records, user, timezone);

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, 'Alice'],
        [OUT_OF_SCOPE_TX, null],
      ]);
    });
  });

  describe('when filtering on a reference typed mongoose.Types.ObjectId', () => {
    it('matches as present the rows whose related record is inside its collection scope', async () => {
      expect.assertions(1);

      await TransactionModel.updateOne({ _id: IN_SCOPE_TX }, { payer: IN_SCOPE_ID });
      await TransactionModel.updateOne({ _id: OUT_OF_SCOPE_TX }, { payer: OUT_OF_SCOPE_ID });
      try {
        const params = {
          ...listParams,
          filters: JSON.stringify({ field: 'payer', operator: 'present', value: null }),
        };
        const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
          .perform();

        expect(records.map((record) => String(record._id))).toStrictEqual([IN_SCOPE_TX]);
      } finally {
        await TransactionModel.updateMany(
          { _id: { $in: [IN_SCOPE_TX, OUT_OF_SCOPE_TX] } }, { $unset: { payer: 1 } },
        );
      }
    });
  });

  describe('when parsing an equality to null', () => {
    it('matches a null value on a Number field', async () => {
      expect.assertions(1);

      const parser = new FiltersParser(CustomerModel, timezone, options);

      expect(await parser.perform(JSON.stringify({ field: 'points', operator: 'equal', value: null })))
        .toStrictEqual({ points: null });
    });
  });

  describe('when filtering on a smart relationship', () => {
    it('leaves its condition to the customer code', async () => {
      expect.assertions(1);

      const condition = { field: 'smartPayee', operator: 'equal', value: OUT_OF_SCOPE_ID };
      const parser = new FiltersParser(TransactionModel, timezone, options, user);

      expect(await parser.replaceAllReferences(JSON.stringify(condition))).toStrictEqual(condition);
    });
  });

  describe('when the related collection is not a model Mongoose holds', () => {
    it('lets no related record be seen and warns', async () => {
      expect.assertions(2);

      appliesSpy.mockResolvedValue(true);
      const condition = await FiltersParser.relatedScopeCondition(
        { field: 'smartTicket', reference: 'RrsSmartTicket.id' }, user, timezone, options,
      );

      expect(await TransactionModel.find(condition)).toStrictEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        'Related RrsSmartTicket records served empty, their scope could not be checked: the model RrsSmartTicket is not loaded',
      );
    });

    it('groups a pie chart by a reference to it in the empty slice', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);
      const params = { timezone, groupByFieldName: 'smartTicket' };
      const result = await new PieStatGetter(TransactionModel, params, options, user).perform();

      expect(result).toStrictEqual({ value: [{ key: null, value: 3 }] });
    });
  });

  describe('when the find hook of the related model reads its documents', () => {
    beforeEach(() => { readDocumentsOnFind = true; });
    afterEach(() => { readDocumentsOnFind = false; });

    it('matches a row on a field of its related record', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);
      const params = {
        ...listParams,
        filters: JSON.stringify({ field: 'beneficiary:name', operator: 'equal', value: 'Alice' }),
      };
      const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
        .perform();

      expect(records.map((record) => String(record._id))).toStrictEqual([IN_SCOPE_TX]);
    });
  });

  describe('when the related model hides records from find', () => {
    beforeEach(() => { hideBobOnFind = true; });
    afterEach(() => { hideBobOnFind = false; });

    it('does not match a related record its find hook leaves out', async () => {
      expect.assertions(1);

      appliesSpy.mockResolvedValue(false);
      const params = {
        ...listParams,
        filters: JSON.stringify({ field: 'beneficiary:name', operator: 'equal', value: 'Bob' }),
      };
      const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
        .perform();

      expect(records).toStrictEqual([]);
    });
  });

  describe("when the user's own scope crosses a scoped relation", () => {
    const TRANSACTION_SCOPE = { field: 'beneficiary:country', operator: 'equal', value: 'DE' };

    beforeEach(() => {
      getScopeSpy.mockImplementation(async (_user, collectionName) => {
        if (collectionName === 'RrsCustomer') return CUSTOMER_SCOPE;
        return collectionName === 'RrsTransaction' ? TRANSACTION_SCOPE : null;
      });
    });

    it('keeps the rows the scope allows and serves their hidden related record empty', async () => {
      expect.assertions(1);

      const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
        .perform();

      expect(beneficiaries(records)).toStrictEqual([[OUT_OF_SCOPE_TX, null]]);
    });

    it('lets the user update a row the scope allows', async () => {
      expect.assertions(1);

      const record = await new ResourceUpdater(
        TransactionModel, { timezone, recordId: OUT_OF_SCOPE_TX }, { amount: 20 }, user,
      ).perform();

      expect(String(record._id)).toBe(OUT_OF_SCOPE_TX);
    });

    it('keeps the rows the scope allows in a has-many relation', async () => {
      expect.assertions(1);

      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
      };
      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();

      expect(beneficiaries(records)).toStrictEqual([[OUT_OF_SCOPE_TX, null]]);
    });
  });

  describe('when the related scope itself crosses a relation', () => {
    it('serves the related records its condition on their own related record allows', async () => {
      expect.assertions(1);

      getScopeSpy.mockImplementation(async (_user, collectionName) => (
        collectionName === 'RrsCustomer'
          ? { field: 'referredBy:country', operator: 'equal', value: 'FR' }
          : null));

      await whileAliceReferredBy(UNREFERENCED_ID, async () => {
        const [records] = await new ResourcesGetter(TransactionModel, options, listParams, user)
          .perform();

        expect(beneficiaries(records)).toStrictEqual([
          [IN_SCOPE_TX, 'Alice'],
          [OUT_OF_SCOPE_TX, null],
          [NO_BENEFICIARY_TX, null],
        ]);
      });
    });
  });

  describe('when a flattened reference of the listed record points to a related record', () => {
    const whilePayee = async (payeeId, run) => {
      await TransactionModel.updateOne({ _id: IN_SCOPE_TX }, { 'details.payee': payeeId });
      try {
        await run();
      } finally {
        await TransactionModel.updateOne({ _id: IN_SCOPE_TX }, { $unset: { details: 1 } });
      }
    };

    it('serves empty the key of a related record outside its collection scope', async () => {
      expect.assertions(1);

      await whilePayee(OUT_OF_SCOPE_ID, async () => {
        const params = { recordId: IN_SCOPE_TX, timezone };
        const record = await new ResourceGetter(TransactionModel, params, user).perform();

        expect(record.details.payee).toBeNull();
      });
    });

    it('keeps the key of a related record inside its collection scope', async () => {
      expect.assertions(1);

      await whilePayee(UNREFERENCED_ID, async () => {
        const params = { recordId: IN_SCOPE_TX, timezone };
        const record = await new ResourceGetter(TransactionModel, params, user).perform();

        expect(String(record.details.payee)).toBe(UNREFERENCED_ID);
      });
    });

    it('is not searched by key', async () => {
      expect.assertions(1);

      Interface.Schemas.schemas.RrsTransaction.searchFields = undefined;
      try {
        await whilePayee(UNREFERENCED_ID, async () => {
          const params = { ...listParams, search: UNREFERENCED_ID };
          const [records] = await new ResourcesGetter(TransactionModel, options, params, user)
            .perform();

          expect(records).toStrictEqual([]);
        });
      } finally {
        Interface.Schemas.schemas.RrsTransaction.searchFields = [];
      }
    });
  });

  describe('when the check of a related record fails after an update is saved', () => {
    it('serves the related record empty and warns', async () => {
      expect.assertions(2);

      jest.spyOn(CustomerModel, 'aggregate').mockRejectedValueOnce(new Error('aggregate failed'));

      const record = await new ResourceUpdater(
        TransactionModel, { timezone, recordId: IN_SCOPE_TX }, { amount: 10 }, user,
      ).perform();

      expect(record.beneficiary).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        'Related RrsCustomer records served empty, their scope could not be checked: aggregate failed',
      );
    });
  });

  describe('when an update is refused by a validator of the model', () => {
    it('logs no error', async () => {
      expect.assertions(2);

      const errorSpy = jest.spyOn(Interface.logger, 'error').mockImplementation(() => {});

      await expect(new ResourceUpdater(
        TransactionModel, { timezone, recordId: IN_SCOPE_TX }, { amount: -1 }, user,
      ).perform()).rejects.toThrow('Validation failed');
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });

  describe('when an update is refused by a unique index', () => {
    it('logs no error', async () => {
      expect.assertions(2);

      const errorSpy = jest.spyOn(Interface.logger, 'error').mockImplementation(() => {});
      const { exec } = mongoose.Query.prototype;
      jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function refuseUpdate(...args) {
        if (this.op !== 'findOneAndUpdate') return exec.apply(this, args);
        return Promise.reject(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
      });

      await expect(new ResourceUpdater(
        TransactionModel, { timezone, recordId: IN_SCOPE_TX }, { amount: 10 }, user,
      ).perform()).rejects.toThrow('E11000 duplicate key error');
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });

  describe('when an update fails for an unexpected reason', () => {
    it('logs the error', async () => {
      expect.assertions(2);

      const errorSpy = jest.spyOn(Interface.logger, 'error').mockImplementation(() => {});
      const { exec } = mongoose.Query.prototype;
      jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function failUpdate(...args) {
        if (this.op !== 'findOneAndUpdate') return exec.apply(this, args);
        return Promise.reject(new Error('connection lost'));
      });

      await expect(new ResourceUpdater(
        TransactionModel, { timezone, recordId: IN_SCOPE_TX }, { amount: 10 }, user,
      ).perform()).rejects.toThrow('connection lost');
      expect(errorSpy).toHaveBeenCalledWith(
        `Cannot update the RrsTransaction #${IN_SCOPE_TX} because of an unexpected issue: Error: connection lost`,
      );
    });
  });

  describe('when listing the records of a has-many relation', () => {
    it('serves empty the related records of the listed records outside their collection scope', async () => {
      expect.assertions(1);

      const params = {
        recordId: ACCOUNT_ID,
        associationName: 'transactions',
        timezone,
        page: { number: '1', size: '10' },
      };

      const [records] = await new HasManyGetter(
        AccountModel, TransactionModel, options, params, user,
      ).perform();

      expect(beneficiaries(records)).toStrictEqual([
        [IN_SCOPE_TX, 'Alice'],
        [OUT_OF_SCOPE_TX, null],
      ]);
    });

    it('empties the key a served related record holds to a record outside its collection scope', async () => {
      expect.assertions(1);

      await whileAliceReferredBy(OUT_OF_SCOPE_ID, async () => {
        const params = {
          recordId: ACCOUNT_ID,
          associationName: 'transactions',
          timezone,
          page: { number: '1', size: '10' },
        };

        const [records] = await new HasManyGetter(
          AccountModel, TransactionModel, options, params, user,
        ).perform();

        const alice = records.find((record) => String(record._id) === IN_SCOPE_TX).beneficiary;
        expect(alice.referredBy).toBeNull();
      });
    });
  });
});
