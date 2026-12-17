import mongoose from 'mongoose';
import Interface from 'forest-express';
import mongooseConnect from '../../utils/mongoose-connect';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import ResourceUpdater from '../../../src/services/resource-updater';
import { redactCopies } from '../../../src/services/related-record-scopes';

const user = { renderingId: 1, id: 7 };
const timezone = 'Europe/Paris';
const AS_STORED = { redactRelatedRecords: false };
const ALICE = '61224d776a326fb40f000001';
const BOB = '61224d776a326fb40f000002';
const VISIBLE = '61224d776a326fb40f000011';
const HIDDEN = '61224d776a326fb40f000012';
const { ObjectId } = mongoose.Types;

describe('service > redact copies', () => {
  let Order;
  let Client;
  let warnSpy;

  beforeAll(async () => {
    const reference = (field) => ({ field, type: 'String', reference: 'RcClient._id' });
    const collection = (name, fields) => ({
      name, idField: '_id', primaryKeys: ['_id'], searchFields: [], fields: [{ field: '_id', type: 'String' }, ...fields],
    });
    Interface.Schemas = {
      schemas: {
        RcOrder: collection('RcOrder', [
          { field: 'amount', type: 'Number' },
          reference('buyer'), reference('details@@@payer'), reference('shipping@@@receiver'),
        ]),
        RcClient: collection('RcClient', [
          { field: 'name', type: 'String' }, { field: 'country', type: 'String' }, reference('sponsor'),
        ]),
      },
    };
    await mongooseConnect();
    const ref = { type: 'ObjectId', ref: 'RcClient' };
    const clientSchema = new mongoose.Schema({ name: String, country: String, sponsor: ref });
    clientSchema.virtual('label').get(function label() { return `${this.name} (${this.country})`; });
    Client = mongoose.model('RcClient', clientSchema, 'rc_clients');
    Order = mongoose.model('RcOrder', new mongoose.Schema({
      amount: Number,
      length: Number,
      buyer: ref,
      details: { note: String, payer: ref },
      shipping: new mongoose.Schema({ city: String, receiver: ref }, { _id: false }),
    }), 'rc_orders');
  });

  afterAll(async () => { await mongoose.connection.close(); });

  beforeEach(async () => {
    await Promise.all([Client.deleteMany({}), Order.deleteMany({})]);
    await Client.create([
      {
        _id: ALICE, name: 'Alice', country: 'FR', sponsor: BOB,
      },
      { _id: BOB, name: 'Bob', country: 'DE' },
    ]);
    const orderOf = (_id, client) => ({
      _id,
      amount: 10,
      length: 0,
      buyer: client,
      details: { note: 'n', payer: client },
      shipping: { city: 'Lyon', receiver: client },
    });
    await Order.create([orderOf(VISIBLE, ALICE), orderOf(HIDDEN, BOB)]);
    jest.spyOn(Interface.scopeManager, 'getScopeForUser').mockImplementation(async (_user, name) => (
      name === 'RcClient' ? { field: 'country', operator: 'equal', value: 'FR' } : null));
    jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords')
      .mockImplementation(async (_user, name) => name === 'RcClient');
    warnSpy = jest.spyOn(Interface.logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => { jest.restoreAllMocks(); });

  const getOne = (recordId) => new ResourceGetter(Order, { timezone, recordId }, user, AS_STORED)
    .perform();
  const serve = (records, reader = user, options = { timezone }) =>
    redactCopies(Order, records, reader, options);
  const clientsOf = ({ buyer, details, shipping }) => [buyer, details.payer, shipping.receiver]
    .map((client) => client?.name ?? (client && String(client)));
  const allNull = [null, null, null];

  describe('on records the getters return', () => {
    it('empties on a copy the related records the scope hides, nested ones included', async () => {
      expect.assertions(4);
      const record = await getOne(HIDDEN);

      const [served] = await serve([record]);

      expect(clientsOf(served)).toStrictEqual(allNull);
      expect([served.amount, served.details.note, served.shipping.city]).toStrictEqual([10, 'n', 'Lyon']);
      expect(clientsOf(record)).toStrictEqual(['Bob', BOB, BOB]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('empties on a copy the key a served related record holds', async () => {
      expect.assertions(3);
      const record = await getOne(VISIBLE);

      const [served] = await serve([record]);

      expect(clientsOf(served)).toStrictEqual(['Alice', ALICE, ALICE]);
      expect(served.buyer.sponsor).toBeNull();
      expect(String(record.buyer.sponsor)).toBe(BOB);
    });

    it('serves a list in its order, with the records given where nothing is hidden', async () => {
      expect.assertions(4);
      await Client.updateOne({ _id: ALICE }, { $unset: { sponsor: 1 } });
      const params = { fields: { RcOrder: '_id,amount,buyer' }, sort: '_id', timezone };
      const [records] = await new ResourcesGetter(Order, null, params, user, AS_STORED).perform();

      const served = await serve(records);

      expect(served).toHaveLength(2);
      expect(served[0]).toBe(records[0]);
      expect([String(served[1]._id), served[1].buyer]).toStrictEqual([HIDDEN, null]);
      expect(records[1].buyer.name).toBe('Bob');
    });

    it('keeps the link of a record saved after it was served', async () => {
      expect.assertions(1);
      const record = await getOne(HIDDEN);
      await serve([record]);

      const { buyer, details, shipping } = record;
      await new ResourceUpdater(Order, { timezone, recordId: HIDDEN }, {
        amount: 20, buyer: buyer._id, details, shipping,
      }, user, AS_STORED).perform();

      expect(clientsOf(await getOne(HIDDEN))).toStrictEqual(['Bob', BOB, BOB]);
    });

    it('returns the records given when the scope does not apply to related records', async () => {
      expect.assertions(1);
      Interface.scopeManager.scopeAppliesToRelatedRecords.mockResolvedValue(false);
      const record = await getOne(HIDDEN);

      const [served] = await serve([record]);

      expect(served).toBe(record);
    });

    it.each([
      ['an empty timezone', user, { timezone: '' }],
      ['fields given as a list', user, { timezone, fields: { RcOrder: ['_id', 'buyer'] } }],
    ])('empties the related records with %s', async (_name, reader, options) => {
      expect.assertions(1);

      const [served] = await serve([await getOne(HIDDEN)], reader, options);

      expect(clientsOf(served)).toStrictEqual(allNull);
    });

    it('empties the related records and warns when their scope cannot be checked', async () => {
      expect.assertions(2);
      const record = await getOne(VISIBLE);
      Interface.scopeManager.getScopeForUser.mockRejectedValue(new Error('no rendering'));

      const [served] = await serve([record], {});

      expect(clientsOf(served)).toStrictEqual(allNull);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('RcClient'));
    });
  });

  describe('on mongoose documents', () => {
    const paths = ['buyer', 'details.payer', 'shipping.receiver'];

    it('empties a copy that stays a document and leaves the one given unchanged', async () => {
      expect.assertions(7);
      const document = await Order.findById(HIDDEN).populate(paths);
      document.amount = 30;
      // Read once, so mongoose has cached the nested object.
      expect(document.details.payer.name).toBe('Bob');
      const before = JSON.stringify(document);

      const [served] = await serve([document]);

      expect(clientsOf(served)).toStrictEqual(allNull);
      expect(clientsOf(served.toObject())).toStrictEqual(allNull);
      expect(served).toBeInstanceOf(Order);
      expect(JSON.stringify(document)).toBe(before);
      expect(document.modifiedPaths()).toStrictEqual(['amount']);
      await document.save();
      expect(await Order.findById(HIDDEN).lean()).toMatchObject({
        amount: 30, buyer: new ObjectId(BOB), details: { payer: new ObjectId(BOB) },
      });
    });

    it('empties the key of a document whose reference is not populated', async () => {
      expect.assertions(2);
      const document = await Order.findById(HIDDEN);

      const [served] = await serve([document]);

      expect(clientsOf(served)).toStrictEqual(allNull);
      expect(String(document.buyer)).toBe(BOB);
    });

    it('keeps the getters of a served related document whose key is emptied', async () => {
      expect.assertions(4);
      const document = await Order.findById(VISIBLE).populate(paths);

      const [served] = await serve([document]);

      expect(served.buyer.label).toBe('Alice (FR)');
      expect([served.buyer.sponsor, served.details.payer.sponsor]).toStrictEqual([null, null]);
      expect(String(document.buyer.sponsor)).toBe(BOB);
      expect(document.buyer.isModified()).toBe(false);
    });
  });
});
