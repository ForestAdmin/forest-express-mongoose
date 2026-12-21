import mongoose from 'mongoose';
import Interface from 'forest-express';
import mongooseConnect from '../../utils/mongoose-connect';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import ResourceUpdater from '../../../src/services/resource-updater';
import redactRelatedRecords, { redactCopies } from '../../../src/services/related-record-scopes';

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

      const served = await serve([await getOne(VISIBLE), await getOne(HIDDEN)], reader, options);

      expect(served.map(clientsOf)).toStrictEqual([['Alice', ALICE, ALICE], allNull]);
    });

    it('empties the related records and warns when their scope cannot be checked', async () => {
      expect.assertions(2);
      const record = await getOne(VISIBLE);
      Interface.scopeManager.getScopeForUser.mockRejectedValue(new Error('no rendering'));

      const [served] = await serve([record], {});

      expect(clientsOf(served)).toStrictEqual(allNull);
      expect(warnSpy.mock.calls[0]).toStrictEqual([
        'Related RcClient records served empty, their scope could not be checked: no rendering',
      ]);
    });
  });

  describe('on records custom code prepared', () => {
    it('serves frozen records, emptied on a copy only where needed', async () => {
      expect.assertions(3);
      const records = [ALICE, BOB].map((_id) => Object.freeze({
        _id: VISIBLE, buyer: Object.freeze({ _id: new ObjectId(_id) }),
      }));

      const served = await serve(records);

      expect(served[0]).toBe(records[0]);
      expect(served[1]).toStrictEqual({ _id: VISIBLE, buyer: null });
      expect(records[1].buyer).toStrictEqual({ _id: new ObjectId(BOB) });
    });

    it('empties a reference nested in an object when it is the only one hidden', async () => {
      expect.assertions(2);
      const [alice, bob] = [new ObjectId(ALICE), new ObjectId(BOB)];
      const record = { _id: VISIBLE, buyer: alice, details: { note: 'n', payer: bob } };

      const [served] = await serve([record]);

      expect(served).toStrictEqual({ _id: VISIBLE, buyer: alice, details: { note: 'n', payer: null } });
      expect(record.details.payer).toBe(bob);
    });

    it('empties and warns about a related record loaded without its key', async () => {
      expect.assertions(2);

      const [served] = await serve([{ _id: VISIBLE, buyer: { name: 'Bob' } }]);

      expect(served.buyer).toBeNull();
      expect(warnSpy.mock.calls).toStrictEqual([[
        'Related RcClient records served empty, their scope could not be checked: loaded without their _id',
      ]]);
    });

    it('checks an ObjectId key written as text as the ObjectId it stands for', async () => {
      expect.assertions(1);

      const served = await serve([{ _id: VISIBLE, buyer: ALICE }, { _id: HIDDEN, buyer: BOB }]);

      expect(served.map(({ buyer }) => buyer)).toStrictEqual([ALICE, null]);
    });

    it('empties a related record loaded through another one', async () => {
      expect.assertions(2);
      const [alice, bob] = [new ObjectId(ALICE), new ObjectId(BOB)];
      const sponsor = { _id: bob, name: 'Bob' };
      const record = { _id: VISIBLE, buyer: { _id: alice, sponsor: { _id: alice, sponsor } } };

      const [served] = await serve([record]);

      expect(served.buyer.sponsor).toStrictEqual({ _id: alice, sponsor: null });
      expect(record.buyer.sponsor.sponsor).toBe(sponsor);
    });

    it('empties a related record read through a getter of its own', async () => {
      expect.assertions(2);
      const buyer = { _id: new ObjectId(BOB), name: 'Bob' };
      const record = Object.defineProperty({ _id: HIDDEN }, 'buyer', { get: () => buyer, enumerable: true });

      const [served] = await serve([record]);

      expect(served.buyer).toBeNull();
      expect(record.buyer).toBe(buyer);
    });

    it.each(['get', 'value'])('drops from a copy the smart field %s an earlier serialization wrote', async (getter) => {
      expect.assertions(2);
      const { fields } = Interface.Schemas.schemas.RcOrder;
      fields.push({
        field: 'buyerName', type: 'String', isVirtual: true, [getter]: ({ buyer }) => buyer?.name,
      });
      const record = { _id: HIDDEN, buyer: { _id: new ObjectId(BOB), name: 'Bob' }, buyerName: 'Bob' };

      const [served] = await serve([record]);
      fields.pop();

      expect(served).toStrictEqual({ _id: HIDDEN, buyer: null });
      expect(record.buyerName).toBe('Bob');
    });
  });

  describe('on schemas of their own', () => {
    const ref = { type: 'ObjectId', ref: 'RcClient' };
    const reference = (field, name = 'RcClient') => ({ field, type: 'String', reference: `${name}._id` });
    const define = (name, definition, fields) => {
      Interface.Schemas.schemas[name] = { ...Interface.Schemas.schemas.RcOrder, name, fields };
      return mongoose.models[name] || mongoose.model(name, (
        definition instanceof mongoose.Schema ? definition : new mongoose.Schema(definition)));
    };
    const serveOne = async (model, record) => {
      const [served] = await redactCopies(model, [record], user, { timezone });
      return served;
    };

    it('gives the copy as parent to subdocuments held in an object, an array or a map', async () => {
      expect.assertions(8);
      const item = new mongoose.Schema({ city: String, receiver: ref });
      item.virtual('buyerKey').get(function buyerKey() { return this.ownerDocument().buyer; });
      const Trip = define('RcTrip', {
        buyer: ref, details: { stop: item }, stops: [item], byName: { type: Map, of: item },
      }, [reference('buyer'), reference('details@@@stop@@@receiver')]);
      const stop = { city: 'Lyon', receiver: BOB };
      const trip = new Trip({
        buyer: BOB, details: { stop }, stops: [stop], byName: { first: stop },
      });

      const served = await serveOne(Trip, trip);

      const subdocuments = ({ details, stops, byName }) => (
        [details.stop, stops[0], byName.get('first')]);
      const allTrue = [true, true, true];
      expect(subdocuments(served).map((held) => held.parent() === served)).toStrictEqual(allTrue);
      expect(subdocuments(served).map(({ buyerKey }) => buyerKey)).toStrictEqual(allNull);
      expect(subdocuments(served).map(({ city }) => city)).toStrictEqual(['Lyon', 'Lyon', 'Lyon']);
      expect(served.details.stop.receiver).toBeNull();
      expect(served.stops.id(trip.stops[0]._id).city).toBe('Lyon');
      expect(() => served.toJSON({ virtuals: true })).not.toThrow();
      expect(subdocuments(trip).map((held) => held.parent() === trip)).toStrictEqual(allTrue);
      expect(subdocuments(trip).map(({ buyerKey }) => String(buyerKey)))
        .toStrictEqual([BOB, BOB, BOB]);
    });

    it('empties a reference whose getter does not accept null', async () => {
      expect.assertions(2);
      const Tag = define('RcLabel', { buyer: { ...ref, get: (key) => key.toString() } }, [reference('buyer')]);
      const tag = new Tag({ buyer: BOB });

      const served = await serveOne(Tag, tag);

      expect(served.buyer).toBeNull();
      expect(tag.buyer).toBe(BOB);
    });

    it('empties what a related record holds when a getter returns it converted', async () => {
      expect.assertions(2);
      const Bill = define('RcBill', {
        buyer: { ...ref, get: (buyer) => buyer?.toObject?.() ?? buyer },
      }, [reference('buyer')]);
      const bill = new Bill({ buyer: await Client.findById(ALICE) });

      const served = await serveOne(Bill, bill);

      expect([served.buyer.name, served.buyer.sponsor]).toStrictEqual(['Alice', null]);
      expect(String(bill.buyer.sponsor)).toBe(BOB);
    });

    it('copies the subdocuments of arrays held in an array or a map', async () => {
      expect.assertions(6);
      const item = new mongoose.Schema({ city: String });
      item.virtual('buyerKey').get(function buyerKey() { return this.ownerDocument().buyer; });
      const Route = define('RcRoute', {
        buyer: ref, grid: [[item]], byName: { type: Map, of: [item] }, stops: [item],
      }, [reference('buyer')]);
      const route = Route.hydrate({
        _id: HIDDEN, buyer: BOB, grid: [[{ city: 'Lyon' }]], byName: { first: [{ city: 'Nice' }] }, stops: [{ city: 'Metz' }],
      });

      const served = await serveOne(Route, route);

      const held = [served.grid[0][0], served.byName.get('first')[0], served.stops[0]];
      expect(held.map(({ city }) => city)).toStrictEqual(['Lyon', 'Nice', 'Metz']);
      expect(held.map(({ buyerKey }) => buyerKey)).toStrictEqual(allNull);
      expect(served.modifiedPaths()).toStrictEqual([]);
      expect(served.stops[0].parentArray() === served.stops).toBe(true);
      expect(route.stops[0].parentArray() === route.stops).toBe(true);
      expect(String(route.grid[0][0].buyerKey)).toBe(BOB);
    });

    it.each([
      ['mixed', mongoose.Schema.Types.Mixed, String, 'c1'],
      ['nested', { tenant: Number }, { tenant: Number }, { tenant: 1 }],
    ])('serves a related record embedded whole, its model having %s keys', async (kind, keyType, heldType, key) => {
      expect.assertions(5);
      const name = `RcBuyer${kind}`;
      const Buyer = define(name, { _id: keyType, country: String, sponsor: ref }, [{ field: 'country', type: 'String' }, reference('sponsor')]);
      const embedded = new mongoose.Schema({ _id: heldType, country: String, sponsor: ref });
      embedded.virtual('payerKey').get(function payerKey() { return this.parent().payer; });
      const Deal = define(`RcDeal${kind}`, {
        customer: { type: embedded, ref: name }, payer: ref,
      }, [reference('customer', name), reference('payer')]);
      const deal = Deal.hydrate({ _id: HIDDEN, payer: BOB, customer: { _id: key, country: 'FR', sponsor: BOB } });

      const unscoped = await serveOne(Deal, deal);
      expect([unscoped.customer.country, unscoped.customer.sponsor]).toStrictEqual(['FR', null]);
      expect(unscoped.customer.payerKey).toBeNull();
      expect(String(deal.customer.sponsor)).toBe(BOB);

      await Buyer.deleteMany({});
      await Buyer.create({ _id: key, country: 'FR' });
      Interface.scopeManager.scopeAppliesToRelatedRecords
        .mockImplementation(async (_user, collectionName) => collectionName === name);
      Interface.scopeManager.getScopeForUser.mockResolvedValue({ field: 'country', operator: 'equal', value: 'FR' });
      const scoped = await serveOne(Deal, deal);
      expect(scoped === deal).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('gives the copy as parent to the related records populated on it', async () => {
      expect.assertions(4);
      const guest = new mongoose.Schema({ name: String });
      guest.virtual('payerKey').get(function payerKey() { return this.$parent()?.payer; });
      const Guest = define('RcGuest', guest, []);
      const Booking = define('RcBooking', {
        guest: { type: 'ObjectId', ref: 'RcGuest' }, payer: ref,
      }, [reference('guest', 'RcGuest'), reference('payer')]);
      const { _id } = await Guest.create({ name: 'Gil' });
      await Booking.deleteMany({});
      await Booking.create([{ guest: _id, payer: BOB }, { guest: _id, payer: BOB }]);
      // Both rows hold the same document, whose parent is the last one.
      const read = await Booking.find().populate('guest');

      const served = await redactCopies(Booking, read, user, { timezone });

      expect(served.map(({ payer, guest: { name } }) => [payer, name])).toStrictEqual([[null, 'Gil'], [null, 'Gil']]);
      expect(served.map(({ guest: { payerKey } }) => payerKey ?? null)).toStrictEqual([null, null]);
      expect(read.map(({ guest: { payerKey } }) => String(payerKey))).toStrictEqual([BOB, BOB]);
      expect(served.map((record) => record.modifiedPaths())).toStrictEqual([[], []]);
    });

    const scopeOn = (name) => {
      Interface.scopeManager.scopeAppliesToRelatedRecords
        .mockImplementation(async (_user, collectionName) => collectionName === name);
      Interface.scopeManager.getScopeForUser.mockImplementation(async (_user, collectionName) => (
        collectionName === name ? { field: 'country', operator: 'equal', value: 'FR' } : null));
    };

    it('checks the keys stored as binary data', async () => {
      expect.assertions(1);
      const Blob = define('RcBlob', { _id: Buffer, country: String }, [{ field: 'country', type: 'String' }]);
      const File = define('RcFile', { blob: { type: Buffer, ref: 'RcBlob' } }, [reference('blob', 'RcBlob')]);
      await Blob.deleteMany({});
      await Blob.create([{ _id: Buffer.from('ab'), country: 'DE' }, { _id: Buffer.from('cd'), country: 'FR' }]);
      scopeOn('RcBlob');

      const served = await redactCopies(File, [
        new File({ blob: Buffer.from('ab') }), new File({ blob: Buffer.from('cd') }),
      ], user, { timezone });

      expect(served.map(({ blob }) => blob && blob.toString())).toStrictEqual([null, 'cd']);
    });

    it.each([
      ['Decimal128', mongoose.Schema.Types.Decimal128, ['1.5', '2.5'], String],
      ['Date', Date, [new Date('2020-01-01'), new Date('2020-01-02')], (key) => key.toISOString()],
    ])('checks the keys stored as a %s', async (name, type, [hiddenKey, visibleKey], text) => {
      expect.assertions(1);
      const Kept = define(`RcKept${name}`, { _id: type, country: String }, [{ field: 'country', type: 'String' }]);
      const Held = define(`RcHeld${name}`, { kept: { type, ref: `RcKept${name}` } }, [reference('kept', `RcKept${name}`)]);
      await Kept.deleteMany({});
      await Kept.create([{ _id: hiddenKey, country: 'DE' }, { _id: visibleKey, country: 'FR' }]);
      scopeOn(`RcKept${name}`);

      const served = await redactCopies(Held, [
        new Held({ kept: hiddenKey }), new Held({ kept: visibleKey }),
      ], user, { timezone });

      expect(served.map(({ kept }) => kept && text(kept))).toStrictEqual([null, text(visibleKey)]);
    });

    it('tells apart date keys stored within the same second', async () => {
      expect.assertions(1);
      const hiddenKey = new Date('2020-01-01T00:00:00.100Z');
      const visibleKey = new Date('2020-01-01T00:00:00.200Z');
      const Day = define('RcDay', { _id: Date, country: String }, [{ field: 'country', type: 'String' }]);
      const Event = define('RcEvent', { day: { type: Date, ref: 'RcDay' } }, [reference('day', 'RcDay')]);
      await Day.deleteMany({});
      await Day.create([{ _id: hiddenKey, country: 'DE' }, { _id: visibleKey, country: 'FR' }]);
      scopeOn('RcDay');

      const served = await redactCopies(Event, [
        new Event({ day: hiddenKey }), new Event({ day: visibleKey }),
      ], user, { timezone });

      expect(served.map(({ day }) => day && day.toISOString()))
        .toStrictEqual([null, visibleKey.toISOString()]);
    });

    it('empties a related record loaded without its key beside a visible key written alike', async () => {
      expect.assertions(1);
      const Tag = define('RcTag', { _id: String, name: String, country: String }, [{ field: 'country', type: 'String' }]);
      const Label = define('RcLabel', { tag: { type: String, ref: 'RcTag' } }, [reference('tag', 'RcTag')]);
      await Tag.deleteMany({});
      await Tag.create([{ _id: 'undefined', country: 'FR' }]);
      scopeOn('RcTag');

      const served = await redactCopies(Label, [
        { tag: { name: 'Secret', country: 'DE' } }, { tag: 'undefined' },
      ], user, { timezone });

      expect(served.map(({ tag }) => tag)).toStrictEqual([null, 'undefined']);
    });

    it('serves as stored a key that is an object holding a reference', async () => {
      expect.assertions(2);
      define('RcLot', { _id: mongoose.Schema.Types.Mixed, owner: ref }, [reference('owner')]);
      const Plot = define('RcPlot', { site: { type: mongoose.Schema.Types.Mixed, ref: 'RcLot' } }, [reference('site', 'RcLot')]);
      const plot = new Plot({ site: { owner: new ObjectId(BOB), code: 'x' } });

      const served = await serveOne(Plot, plot);

      expect(served).toBe(plot);
      expect(String(served.site.owner)).toBe(BOB);
    });

    it('tells an object key from a text key written the same way', async () => {
      expect.assertions(1);
      const Zone = define('RcZone', { _id: mongoose.Schema.Types.Mixed, country: String }, [{ field: 'country', type: 'String' }]);
      const Area = define('RcArea', { zone: { type: mongoose.Schema.Types.Mixed, ref: 'RcZone' } }, [reference('zone', 'RcZone')]);
      await Zone.deleteMany({});
      await Zone.create([{ _id: { code: 1 }, country: 'DE' }, { _id: '{ code: 1 }', country: 'FR' }]);
      scopeOn('RcZone');

      const served = await redactCopies(Area, [new Area({ zone: { code: 1 } }), new Area({ zone: '{ code: 1 }' })], user, { timezone });

      expect(served.map(({ zone }) => zone)).toStrictEqual([null, '{ code: 1 }']);
    });

    it('checks a key with getters as it is stored', async () => {
      expect.assertions(1);
      const Code = define('RcCode', { _id: mongoose.Schema.Types.Mixed, country: String }, [{ field: 'country', type: 'String' }]);
      const key = new mongoose.Schema(
        { code: { type: String, get: (code) => code?.toLowerCase() } },
        { _id: false, toObject: { getters: true } },
      );
      const Item = define('RcItem', { code: { type: key, ref: 'RcCode' } }, [reference('code', 'RcCode')]);
      await Code.deleteMany({});
      await Code.create([{ _id: { code: 'ABC' }, country: 'DE' }, { _id: { code: 'abc' }, country: 'FR' }]);
      scopeOn('RcCode');

      const served = await serveOne(Item, new Item({ code: { code: 'ABC' } }));

      expect(served.code).toBeNull();
    });

    it('serves related records each populated on the other one', async () => {
      expect.assertions(3);
      const Twin = define('RcTwin', {
        twin: { type: 'ObjectId', ref: 'RcTwin' }, payer: ref,
      }, [reference('twin', 'RcTwin'), reference('payer')]);
      const [first, second] = [new Twin({ payer: BOB }), new Twin({})];
      first.twin = second;
      second.twin = first;

      const served = await serveOne(Twin, first);

      expect(served.payer).toBeNull();
      expect(served.twin.twin.payer).toBeNull();
      expect(String(first.twin.twin.payer)).toBe(BOB);
    });

    it('serves records and keys with a field named schema', async () => {
      expect.assertions(2);
      const Table = define('RcTable', { _id: mongoose.Schema.Types.Mixed }, []);
      const Query = define('RcQuery', {
        schema: String,
        stops: [new mongoose.Schema({ schema: String })],
        table: { type: new mongoose.Schema({ schema: String, name: String }, { _id: false }), ref: 'RcTable' },
        buyer: ref,
      }, [reference('table', Table.modelName), reference('buyer')]);

      const served = await serveOne(Query, new Query({
        schema: 'public', stops: [{ schema: 'a' }], table: { schema: 'public', name: 't' }, buyer: BOB,
      }));

      expect([served.buyer, served.table.name]).toStrictEqual([null, 't']);
      expect([served.get('schema'), served.stops[0].get('schema')]).toStrictEqual(['public', 'a']);
    });

    it('leaves alone the subdocuments of another document held in a mixed path', async () => {
      expect.assertions(2);
      const Cart = define('RcCart', { stops: [new mongoose.Schema({ city: String })] }, []);
      const Sale = define('RcSale', { buyer: ref, snapshot: mongoose.Schema.Types.Mixed }, [reference('buyer')]);
      const cart = new Cart({ stops: [{ city: 'Lyon' }] });

      const served = await serveOne(Sale, new Sale({ buyer: BOB, snapshot: cart.stops }));

      expect(served.snapshot[0].city).toBe('Lyon');
      expect(cart.stops[0].parentArray() === cart.stops).toBe(true);
    });

    it('serves a document holding subdocuments its schema does not declare', async () => {
      expect.assertions(2);
      const Loose = define('RcLoose', new mongoose.Schema({
        buyer: ref, stops: [new mongoose.Schema({ city: String })],
      }, { strict: false }), [reference('buyer')]);
      const loose = new Loose({ buyer: BOB, stops: [{ city: 'Lyon' }] });
      loose.set('extra', loose.stops);

      const served = await serveOne(Loose, loose);

      expect(served.buyer).toBeNull();
      expect(served.get('extra')[0].city).toBe('Lyon');
    });

    it('serves a copy whose emptied reference can be set and saved', async () => {
      expect.assertions(3);
      const Parcel = define('RcBox', { buyer: ref }, [reference('buyer')]);
      const parcel = await new Parcel({ buyer: BOB }).save();

      const served = await serveOne(Parcel, parcel);
      served.buyer = ALICE;
      await served.save();

      expect(String(served.buyer)).toBe(ALICE);
      expect(String((await Parcel.findById(parcel._id)).buyer)).toBe(ALICE);
      expect(String(parcel.buyer)).toBe(BOB);
    });

    it('keeps the getter of a visible related record on a copy', async () => {
      expect.assertions(2);
      const Gift = define('RcGift', {
        buyer: { ...ref, get: (buyer) => (buyer?.name ? { _id: buyer._id, name: '***' } : buyer) }, payer: ref,
      }, [reference('buyer'), reference('payer')]);
      const gift = new Gift({ buyer: await Client.findById(ALICE), payer: BOB });

      const served = await serveOne(Gift, gift);

      expect(served.payer).toBeNull();
      expect(served.buyer.name).toBe('***');
    });

    it('serves a record whose reference names no key', async () => {
      expect.assertions(1);
      const Memo = define('RcMemo', { buyer: ref }, [{ field: 'buyer', type: 'String', reference: 'RcClient' }]);
      const memo = new Memo({ buyer: ALICE });
      Interface.scopeManager.scopeAppliesToRelatedRecords.mockResolvedValue(false);

      expect(await serveOne(Memo, memo) === memo).toBe(true);
    });

    it('empties a related record that refers back to itself and has no key', async () => {
      expect.assertions(1);
      define('RcPlace', { _id: mongoose.Schema.Types.Mixed, country: String }, [{ field: 'country', type: 'String' }]);
      const Stay = define('RcStay', { place: { type: mongoose.Schema.Types.Mixed, ref: 'RcPlace' } }, [reference('place', 'RcPlace')]);
      Interface.scopeManager.scopeAppliesToRelatedRecords.mockResolvedValue(true);
      Interface.scopeManager.getScopeForUser.mockResolvedValue({ field: 'country', operator: 'equal', value: 'FR' });
      const place = { country: 'FR' };
      place.self = place;

      expect((await serveOne(Stay, { _id: VISIBLE, place })).place).toBeNull();
    });

    it.each([
      ['nested', () => ({ tenant: Number, code: Number })],
      ['embedded', () => {
        const schema = new mongoose.Schema({ tenant: Number, code: Number }, {
          _id: false, toObject: { virtuals: true },
        });
        schema.virtual('label').get(function label() { return `${this.tenant}-${this.code}`; });
        return schema;
      }],
    ])('checks a %s key, loaded alone or with its record', async (kind, keyDefinition) => {
      expect.assertions(4);
      const name = `RcDepot${kind}`;
      const Depot = define(name, { _id: keyDefinition(), country: String }, [{ field: 'country', type: 'String' }]);
      const Visit = define(`RcTour${kind}`, {
        depot: { type: keyDefinition(), ref: name }, buyer: ref,
      }, [reference('depot', name), reference('buyer')]);
      Interface.scopeManager.scopeAppliesToRelatedRecords.mockResolvedValue(true);
      Interface.scopeManager.getScopeForUser.mockResolvedValue({ field: 'country', operator: 'equal', value: 'FR' });
      await Depot.deleteMany({});
      await Depot.create([
        { _id: { tenant: 1, code: 2 }, country: 'FR' }, { _id: { tenant: 1, code: 3 }, country: 'US' },
      ]);
      const depots = await Depot.find().sort({ country: 1 });

      const whole = await redactCopies(Visit, depots
        .map((depot) => ({ depot })), user, { timezone });
      const alone = await redactCopies(Visit, depots
        .map(({ _id: { tenant, code } }) => ({ depot: { tenant, code } })), user, { timezone });

      const read = await redactCopies(Visit, [2, 3].map((code) => Visit.hydrate({
        _id: VISIBLE, depot: { tenant: 1, code }, buyer: BOB,
      })), user, { timezone });

      expect(read.map(({ depot }) => depot?.code ?? null)).toStrictEqual([2, null]);
      expect(read[0].depot.parent() === read[0]).toBe(true);
      expect(whole.map(({ depot }) => depot?.country ?? null)).toStrictEqual(['FR', null]);
      expect(alone.map(({ depot }) => depot?.code ?? null)).toStrictEqual([2, null]);
    });

    it('checks a key that is an object itself', async () => {
      expect.assertions(3);
      const Site = define('RcSite', { _id: mongoose.Schema.Types.Mixed, country: String }, [{ field: 'country', type: 'String' }]);
      const Visit = define('RcVisit', { site: { type: mongoose.Schema.Types.Mixed, ref: 'RcSite' } }, [reference('site', 'RcSite')]);
      Interface.scopeManager.scopeAppliesToRelatedRecords.mockResolvedValue(true);
      Interface.scopeManager.getScopeForUser.mockResolvedValue({ field: 'country', operator: 'equal', value: 'FR' });
      await Site.deleteMany({});
      await Site.create([
        { _id: { tenant: 1, code: 2 }, country: 'FR' }, { _id: { tenant: 1, code: 3 }, country: 'US' },
      ]);
      const visits = [2, 3].map((code) => new Visit({ site: { tenant: 1, code } }));

      const served = await redactCopies(Visit, visits, user, { timezone });

      expect(served[0] === visits[0]).toBe(true);
      expect(served[1].site).toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('empties a reference held under its whole path', async () => {
      expect.assertions(1);
      const record = { _id: HIDDEN, 'details.payer': new ObjectId(BOB) };

      expect(await serveOne(Order, record)).toStrictEqual({ _id: HIDDEN, 'details.payer': null });
    });

    it('empties in place a reference whose setter does not accept null', async () => {
      expect.assertions(1);
      const Stamp = define('RcStamp', {
        buyer: { ...ref, set: (value) => value.toString() },
      }, [reference('buyer')]);
      const stamp = new Stamp({ buyer: BOB });

      await redactRelatedRecords(Stamp, [stamp], user, timezone);

      expect(stamp.buyer).toBeNull();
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

    it('empties the reference a served related document holds in an object', async () => {
      expect.assertions(3);
      const orderRef = { type: 'ObjectId', ref: 'RcOrder' };
      const Parcel = mongoose.models.RcParcel || mongoose.model('RcParcel', new mongoose.Schema({ order: orderRef }));
      Interface.Schemas.schemas.RcParcel = {
        ...Interface.Schemas.schemas.RcOrder,
        name: 'RcParcel',
        fields: [{ field: 'order', type: 'String', reference: 'RcOrder._id' }],
      };
      const { _id } = await Parcel.create({ order: HIDDEN });
      const parcel = await Parcel.findById(_id).populate('order');

      const [served] = await redactCopies(Parcel, [parcel], user, { timezone });

      expect(clientsOf(served.order)).toStrictEqual(allNull);
      expect(served.order.details.note).toBe('n');
      expect(clientsOf(parcel.order)).toStrictEqual([BOB, BOB, BOB]);
    });

    it('gives a copied subdocument the copy as its parent', async () => {
      expect.assertions(2);
      const document = await Order.findById(HIDDEN).populate(paths);

      const [served] = await serve([document]);

      expect(served.shipping.parent()).toBe(served);
      expect(document.shipping.parent()).toBe(document);
    });

    it('saves only what changed after a record was served', async () => {
      expect.assertions(1);
      const document = await Order.findById(HIDDEN);
      await serve([document]);
      await Order.updateOne({ _id: HIDDEN }, { 'shipping.receiver': ALICE });

      document.amount = 40;
      await document.save();

      expect(await Order.findById(HIDDEN).lean()).toMatchObject({
        amount: 40, shipping: { receiver: new ObjectId(ALICE) },
      });
    });

    it('keeps the validation error of the document given', async () => {
      expect.assertions(2);
      const document = await Order.findById(HIDDEN);
      document.buyer = 'not a key';

      await serve([document]);

      expect(Object.keys(document.errors)).toStrictEqual(['buyer']);
      await expect(document.save()).rejects.toThrow('buyer');
    });

    it('empties a reference without running the setter of its schema', async () => {
      expect.assertions(2);
      const Seal = mongoose.models.RcSeal || mongoose.model('RcSeal', new mongoose.Schema({
        buyer: { type: 'ObjectId', ref: 'RcClient', set: (value) => value.toString() },
      }));
      Interface.Schemas.schemas.RcSeal = {
        ...Interface.Schemas.schemas.RcOrder,
        name: 'RcSeal',
        fields: [{ field: 'buyer', type: 'String', reference: 'RcClient._id' }],
      };
      const seal = new Seal({ buyer: BOB });

      const [served] = await redactCopies(Seal, [seal], user, { timezone });

      expect(served.buyer).toBeNull();
      expect(String(seal.buyer)).toBe(BOB);
    });

    it('serves a document holding a UUID or a Buffer reference', async () => {
      expect.assertions(4);
      const id = '09190f70-3d30-11e5-8814-0f4df9a59c41';
      const Parts = mongoose.models.RcParts || mongoose.model('RcParts', new mongoose.Schema({
        buyer: { type: 'ObjectId', ref: 'RcClient' },
        tag: { type: mongoose.Schema.Types.UUID, ref: 'RcTag' },
        code: { type: Buffer, ref: 'RcTag' },
      }));
      const reference = (field, name) => ({ field, type: 'String', reference: `${name}._id` });
      Interface.Schemas.schemas.RcTag = { ...Interface.Schemas.schemas.RcClient, name: 'RcTag', fields: [] };
      Interface.Schemas.schemas.RcParts = {
        ...Interface.Schemas.schemas.RcOrder,
        name: 'RcParts',
        fields: [reference('buyer', 'RcClient'), reference('tag', 'RcTag'), reference('code', 'RcTag')],
      };
      const parts = [ALICE, BOB].map((buyer) => new Parts({ buyer, tag: id, code: Buffer.from('abc') }));

      const served = await redactCopies(Parts, parts, user, { timezone });

      expect(served[0]).toBe(parts[0]);
      expect(served[1].buyer).toBeNull();
      expect(String(served[1].code)).toBe('abc');
      expect(() => served[1].toJSON()).not.toThrow();
    });
  });
});
