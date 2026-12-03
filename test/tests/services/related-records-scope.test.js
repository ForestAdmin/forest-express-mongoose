import mongoose from 'mongoose';
import loadFixture from 'mongoose-fixture-loader';
import Interface from 'forest-express';
import mongooseConnect from '../../utils/mongoose-connect';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import HasManyGetter from '../../../src/services/has-many-getter';
import ResourceCreator from '../../../src/services/resource-creator';
import ResourceUpdater from '../../../src/services/resource-updater';

const user = { renderingId: 1, id: 7 };
const options = { Mongoose: mongoose, connections: { mongoose } };
const timezone = 'Europe/Paris';

const IN_SCOPE_ID = '61224d776a326fb40f000001';
const OUT_OF_SCOPE_ID = '61224d776a326fb40f000002';
const IN_SCOPE_TX = '61224d776a326fb40f000011';
const OUT_OF_SCOPE_TX = '61224d776a326fb40f000012';
const NO_BENEFICIARY_TX = '61224d776a326fb40f000013';
const ACCOUNT_ID = '61224d776a326fb40f000021';
const CREATED_TX = '61224d776a326fb40f000014';

const CUSTOMER_SCOPE = { field: 'country', operator: 'equal', value: 'FR' };
const AS_STORED = { redactRelatedRecords: false };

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
            { field: 'beneficiary', type: 'String', reference: 'RrsCustomer._id' },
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

    CustomerModel = mongoose.model('RrsCustomer', new mongoose.Schema({
      _id: { type: 'ObjectId' },
      name: { type: String },
      country: { type: String },
    }), 'rrs_customers');
    TransactionModel = mongoose.model('RrsTransaction', new mongoose.Schema({
      _id: { type: 'ObjectId' },
      amount: { type: Number },
      beneficiary: { type: 'ObjectId', ref: 'RrsCustomer' },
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
        { _id: IN_SCOPE_ID, name: 'Alice', country: 'FR' },
        { _id: OUT_OF_SCOPE_ID, name: 'Bob', country: 'DE' },
      ]),
      loadFixture(TransactionModel, [
        { _id: IN_SCOPE_TX, amount: 10, beneficiary: IN_SCOPE_ID },
        { _id: OUT_OF_SCOPE_TX, amount: 20, beneficiary: OUT_OF_SCOPE_ID },
        { _id: NO_BENEFICIARY_TX, amount: 30, beneficiary: null },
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
        __v: 0,
      });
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
        __v: 0,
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
  });
});
