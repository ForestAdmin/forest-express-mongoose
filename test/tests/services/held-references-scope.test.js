import mongoose from 'mongoose';
import Interface from 'forest-express';
import mongooseConnect from '../../utils/mongoose-connect';
import getSchema from '../../../src/adapters/mongoose';
import Flattener from '../../../src/services/flattener';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import ResourceUpdater from '../../../src/services/resource-updater';
import HasManyGetter from '../../../src/services/has-many-getter';
import PieStatGetter from '../../../src/services/pie-stat-getter';
import { redactCopies } from '../../../src/services/related-record-scopes';
import { referencesOf } from '../../../src/utils/held-references';

const { ObjectId } = mongoose.Types;
const user = { renderingId: 1, id: 7 };
const timezone = 'Europe/Paris';

const ALICE = '61224d776a326fb40f000001';
const BOB = '61224d776a326fb40f000002';
const CAROL = '61224d776a326fb40f000003';
const DAVE = '61224d776a326fb40f000004';
const ORDER = '61224d776a326fb40f000011';
const SHOP = '61224d776a326fb40f000021';
const LINE_1 = '61224d776a326fb40f000031';
const LINE_2 = '61224d776a326fb40f000032';

// Alice, Carol and Dave are in scope, Bob is not. Alice holds keys to Bob and Carol everywhere.
describe('service > scope of the references a record holds in lists and embedded objects', () => {
  let Client;
  let Order;
  let Shop;
  let warnSpy;

  beforeAll(async () => {
    await mongooseConnect();
    const ref = { type: 'ObjectId', ref: 'HrClient' };
    const treeSchema = new mongoose.Schema({ owner: ref }, { _id: false });
    treeSchema.add({ children: [treeSchema] });

    const eventSchema = new mongoose.Schema({ label: String }, { discriminatorKey: 'kind', _id: false });
    const taggedSchema = new mongoose.Schema({ label: String }, { _id: false });
    taggedSchema.add({ code: { type: String, ref: 'HrCode' }, rank: { type: Number, ref: 'HrRank' } });

    Client = mongoose.model('HrClient', new mongoose.Schema({
      name: String,
      country: String,
      friends: [ref],
      meta: { owner: ref, note: String, pals: [ref] },
      sub: new mongoose.Schema({ owner: ref, note: String }, { _id: false }),
      lines: [{ owner: ref, quantity: Number }],
      steps: [new mongoose.Schema({ owner: ref, label: String, quantity: Number }, { _id: false })],
      byRole: { type: Map, of: ref },
      tree: treeSchema,
      codes: { best: { type: String, ref: 'HrCode' }, all: [{ type: String, ref: 'HrCode' }] },
      posts: { type: Map, of: new mongoose.Schema({ owner: ref, room: String }, { _id: false }) },
      box: { owner: ref },
      events: [eventSchema],
      tagged: [taggedSchema],
    }), 'hr_clients');
    const clientEvents = Client.schema.path('events');
    clientEvents.discriminator('Coded', new mongoose.Schema({ target: { type: String, ref: 'HrCode' } }, { _id: false }));
    clientEvents.discriminator('Owned', new mongoose.Schema({ target: ref, owner: ref }, { _id: false }));
    const Code = mongoose.model('HrCode', new mongoose.Schema({ _id: String, open: Boolean }), 'hr_codes');
    mongoose.model('HrRank', new mongoose.Schema({ _id: Number, open: Boolean }), 'hr_ranks');
    Order = mongoose.model('HrOrder', new mongoose.Schema({
      amount: Number, buyer: ref, details: { payer: ref, note: String },
    }), 'hr_orders');
    Shop = mongoose.model('HrShop', new mongoose.Schema({ clients: [ref] }), 'hr_shops');

    const options = { Mongoose: mongoose, connections: { mongoose } };
    const schemas = await Promise.all([Client, Code, Order, Shop]
      .map((model) => getSchema(model, options)));
    Interface.Schemas = {
      schemas: Object.fromEntries(schemas.map((schema) => [schema.name, schema])),
    };
    new Flattener(Interface.Schemas.schemas.HrOrder, ['details'], Order, options).flattenFields();

    await Promise.all([Client, Code, Order, Shop].map((model) => model.deleteMany({})));
    await Code.create([{ _id: 'abc', open: false }, { _id: 'xyz', open: true }]);
    await Order.create({
      _id: ORDER, amount: 10, buyer: ALICE, details: { payer: BOB, note: 'n' },
    });
    await Shop.create({ _id: SHOP, clients: [ALICE, CAROL, DAVE] });
  });

  afterAll(async () => { await mongoose.connection.close(); });

  beforeEach(async () => {
    await Client.deleteMany({});
    await Client.create([
      {
        _id: ALICE,
        name: 'Alice',
        country: 'FR',
        friends: [BOB, CAROL],
        meta: { owner: BOB, note: 'n', pals: [BOB, CAROL] },
        sub: { owner: BOB, note: 'n' },
        lines: [
          { _id: LINE_1, owner: BOB, quantity: 1 }, { _id: LINE_2, owner: CAROL, quantity: 2 },
        ],
        steps: [{ owner: BOB, label: 'a' }, { owner: CAROL, label: 'b' }],
        byRole: { boss: BOB, peer: CAROL },
        tree: { owner: CAROL, children: [{ owner: CAROL, children: [{ owner: BOB }] }] },
        codes: { best: 'abc', all: ['abc', 'xyz'] },
        posts: { desk: { owner: BOB, room: 'a' } },
        events: [
          { kind: 'Coded', label: 'a', target: 'xyz' },
          {
            kind: 'Owned', label: 'b', target: BOB, owner: BOB,
          },
        ],
        tagged: [{ label: 'a', code: 'abc', rank: 41 }],
      },
      { _id: BOB, name: 'Bob', country: 'DE' },
      {
        _id: CAROL,
        name: 'Carol',
        country: 'FR',
        friends: [DAVE],
        meta: { owner: DAVE, pals: [DAVE] },
        lines: [{ _id: LINE_1, owner: DAVE, quantity: 1 }],
        codes: { best: 'xyz', all: ['xyz'] },
        box: { owner: DAVE },
        events: [{ kind: 'Owned', label: 'c', owner: DAVE }],
      },
      { _id: DAVE, name: 'Dave', country: 'FR' },
    ]);
    const scopes = {
      HrClient: { field: 'country', operator: 'equal', value: 'FR' },
      HrCode: { field: 'open', operator: 'equal', value: true },
    };
    jest.spyOn(Interface.scopeManager, 'getScopeForUser')
      .mockImplementation(async (_user, name) => scopes[name] ?? null);
    jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords')
      .mockImplementation(async (_user, name) => name in scopes);
    warnSpy = jest.spyOn(Interface.logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => { jest.restoreAllMocks(); });

  const withoutRelatedScopes = () => Interface.scopeManager.scopeAppliesToRelatedRecords
    .mockResolvedValue(false);
  const json = (value) => JSON.parse(JSON.stringify(value));
  const list = async (model, params) => {
    const [records] = await new ResourcesGetter(model, null, { timezone, ...params }, user)
      .perform();
    return records;
  };
  const getAlice = () => new ResourceGetter(Client, { timezone, recordId: ALICE }, user).perform();

  // What Alice's embedded references hold once served to the user, in eleven assertions.
  const expectAliceServed = (served) => {
    const alice = json(served);
    expect(alice.meta).toStrictEqual({ owner: null, note: 'n', pals: [CAROL] });
    expect(alice.sub).toStrictEqual({ owner: null, note: 'n' });
    expect(alice.lines).toStrictEqual([
      { _id: LINE_1, owner: null, quantity: 1 }, { _id: LINE_2, owner: CAROL, quantity: 2 },
    ]);
    expect(alice.steps).toStrictEqual([{ owner: null, label: 'a' }, { owner: CAROL, label: 'b' }]);
    expect(alice.byRole).toStrictEqual({ boss: null, peer: CAROL });
    expect(alice.tree.children[0].owner).toBe(CAROL);
    expect(alice.tree.children[0].children[0].owner).toBeNull();
    expect(alice.codes).toStrictEqual({ best: null, all: ['xyz'] });
    expect(alice.posts).toStrictEqual({ desk: { owner: null, room: 'a' } });
    expect(alice.events).toStrictEqual([
      { kind: 'Coded', label: 'a', target: 'xyz' },
      {
        kind: 'Owned', label: 'b', target: null, owner: null,
      },
    ]);
    expect(JSON.stringify(alice)).not.toContain(BOB);
  };

  describe('when serving records', () => {
    it('leaves out the keys a related record holds in lists and embedded objects', async () => {
      expect.assertions(12);

      const [order] = await list(Order, { fields: { HrOrder: '_id,buyer' } });

      expect(json(order.buyer.friends)).toStrictEqual([CAROL]);
      expectAliceServed(order.buyer);
    });

    it('leaves out the keys the listed record holds in lists and embedded objects', async () => {
      expect.assertions(12);

      const [alice] = await list(Client, { sort: 'name' });

      expect(json(alice.friends)).toStrictEqual([CAROL]);
      expectAliceServed(alice);
    });

    it('leaves out the hidden records and keys of a record read by id', async () => {
      expect.assertions(12);

      const alice = await getAlice();

      expect(alice.friends.map(({ name }) => name)).toStrictEqual(['Carol']);
      expectAliceServed(alice);
    });

    it('leaves them out of the documents of a has-many relation', async () => {
      expect.assertions(12);

      const params = { recordId: SHOP, associationName: 'clients', timezone };
      const [[alice]] = await new HasManyGetter(Shop, Client, null, params, user).perform();

      expect(alice.friends.map(({ name }) => name)).toStrictEqual(['Carol']);
      expectAliceServed(alice);
    });

    it('serves a list holding null among its objects', async () => {
      expect.assertions(1);
      await Client.collection.updateOne(
        { _id: new ObjectId(ALICE) }, { $set: { lines: [null, { owner: new ObjectId(BOB) }] } },
      );

      const [alice] = await list(Client, { sort: 'name' });

      expect(json(alice.lines)).toStrictEqual([null, { owner: null }]);
    });

    it('serves the keys as stored when no scope applies to related records', async () => {
      expect.assertions(2);
      withoutRelatedScopes();

      const [alice] = json(await list(Client, { sort: 'name' }));

      expect(alice.friends).toStrictEqual([BOB, CAROL]);
      expect(alice.meta).toStrictEqual({ owner: BOB, note: 'n', pals: [BOB, CAROL] });
    });

    it('serves no key and warns when the scope cannot be checked', async () => {
      expect.assertions(4);
      Interface.scopeManager.getScopeForUser.mockImplementation(async (_user, name) => {
        if (name === 'HrClient') throw new Error('no rendering');
        return null;
      });

      const [order] = await list(Order, { fields: { HrOrder: '_id,details' } });
      const [served] = await redactCopies(Client, [await Client.findById(ALICE).lean()], user);

      expect(order.details).toStrictEqual({ payer: null, note: 'n' });
      expect(served.friends).toStrictEqual([]);
      expect(served.meta.pals).toStrictEqual([]);
      expect(warnSpy.mock.calls[0][0]).toContain('scope could not be checked: no rendering');
    });
  });

  describe('when serving copies of records custom code holds', () => {
    it.each([
      ['a plain record', () => Client.findById(ALICE).lean()],
      ['a document', () => Client.findById(ALICE)],
    ])('leaves the keys out of a copy of %s and the record as it was', async (_name, read) => {
      expect.assertions(13);
      const record = await read();
      const before = json(record);

      const [served] = await redactCopies(Client, [record], user, { timezone });

      expect(json(served.friends)).toStrictEqual([CAROL]);
      expectAliceServed(served);
      expect(json(record)).toStrictEqual(before);
    });

    it.each([
      ['plain records', (query) => query.lean()],
      ['documents', (query) => query],
    ])('leaves hidden records out of a populated list of %s', async (_name, read) => {
      expect.assertions(4);
      await Client.updateOne({ _id: CAROL }, { friends: [BOB, DAVE] });
      const record = await read(Client.findById(ALICE)
        .populate({ path: 'friends', populate: 'friends' }));
      const before = json(record);

      const [served] = await redactCopies(Client, [record], user, { timezone });

      expect(served.friends.map(({ name }) => name)).toStrictEqual(['Carol']);
      expect(served.friends[0].friends.map(({ name }) => name)).toStrictEqual(['Dave']);
      expect(JSON.stringify(served)).not.toContain(BOB);
      expect(json(record)).toStrictEqual(before);
    });

    it('leaves the keys out of the records populated in an embedded object', async () => {
      expect.assertions(3);
      await Client.updateOne({ _id: CAROL }, { 'meta.owner': BOB });
      const record = await Client.findById(ALICE).populate('meta.pals lines.owner');
      const before = json(record);

      const [served] = await redactCopies(Client, [record], user, { timezone });

      expect(served.meta.pals.map(({ name, meta }) => [name, meta.owner]))
        .toStrictEqual([['Carol', null]]);
      expect(JSON.stringify(served)).not.toContain(BOB);
      expect(json(record)).toStrictEqual(before);
    });

    it('gives the copy as parent to the records of a list', async () => {
      expect.assertions(2);
      const record = await Client.findById(ALICE).populate('friends');

      const [served] = await redactCopies(Client, [record], user, { timezone });

      expect(served.friends[0].$parent() === served).toBe(true);
      expect(record.friends[1].$parent() === record).toBe(true);
    });

    it('leaves a map and a list of a document as they were in a plain record holding them', async () => {
      expect.assertions(3);
      const { byRole, posts, lines } = await Client.findById(ALICE);
      const before = json({ byRole, posts, lines });

      const [served] = await redactCopies(
        Client, [{
          _id: ALICE, byRole, posts, lines,
        }], user, { timezone },
      );

      expect(json(served.byRole)).toStrictEqual({ boss: null, peer: CAROL });
      expect(json(served.lines[0].owner)).toBeNull();
      expect(json({ byRole, posts, lines })).toStrictEqual(before);
    });

    it('gives back the record itself when every key it holds is visible', async () => {
      expect.assertions(1);
      const record = await Client.findById(CAROL).lean();

      const [served] = await redactCopies(Client, [record], user, { timezone });

      expect(served).toBe(record);
    });

    it('keeps a reference the key of the record itself holds', async () => {
      expect.assertions(1);
      const schema = new mongoose.Schema({
        _id: new mongoose.Schema({ client: { type: 'ObjectId', ref: 'HrClient' }, year: Number }, { _id: false }),
      });
      const Yearly = mongoose.model('HrYearly', schema, 'hr_yearly');
      Interface.Schemas.schemas.HrYearly = await getSchema(
        Yearly, { Mongoose: mongoose, connections: { mongoose } },
      );
      const record = { _id: { client: new ObjectId(BOB), year: 2026 } };

      expect(await redactCopies(Yearly, [record], user, { timezone })).toStrictEqual([record]);
    });
  });

  describe('when filtering', () => {
    const matched = async (field, operator, value = null) => (
      await list(Client, { sort: 'name', filters: JSON.stringify({ field, operator, value }) })
    ).map(({ name }) => name);

    describe.each([
      ['meta:owner'], ['sub:owner'], ['steps:owner'], ['lines:owner'], ['meta:pals'], ['friends'],
    ])('on %s', (field) => {
      it('matches no row by a hidden key', async () => {
        expect.assertions(2);

        expect(await matched(field, 'equal', BOB)).toStrictEqual([]);
        expect(await matched(field, 'in', [BOB])).toStrictEqual([]);
      });
    });

    it.each([
      ['meta:owner', ['Carol']],
      ['lines:owner', ['Carol']],
      ['meta:pals', ['Carol']],
      ['friends', ['Carol']],
    ])('matches a row by a visible key on %s', async (field, names) => {
      expect.assertions(1);

      expect(await matched(field, 'equal', DAVE)).toStrictEqual(names);
    });

    it.each([
      ['meta:owner', ['Carol']],
      ['lines:owner', ['Alice', 'Carol']],
      ['meta:pals', ['Alice', 'Carol']],
      ['friends', ['Alice', 'Carol']],
    ])('matches as present on %s the rows holding a visible key', async (field, names) => {
      expect.assertions(1);

      expect(await matched(field, 'present')).toStrictEqual(names);
    });

    it.each([
      ['lines:owner'], ['meta:pals'], ['friends'],
    ])('does not tell on %s that a row holds a hidden key beside a visible one', async (field) => {
      expect.assertions(2);

      expect(await matched(field, 'not_equal', BOB)).toStrictEqual(['Alice', 'Carol', 'Dave']);
      expect(await matched(field, 'not_equal', CAROL)).toStrictEqual(['Carol', 'Dave']);
    });

    it('does not match a hidden key beside an element holding none', async () => {
      expect.assertions(1);
      await Client.updateOne({ _id: ALICE }, { lines: [{ owner: BOB }, { quantity: 3 }] });

      expect(await matched('lines:owner', 'equal', BOB)).toStrictEqual([]);
    });

    it.each([
      ['codes:best', 'starts_with', 'a', []],
      ['codes:all', 'contains', 'b', []],
      ['codes:all', 'not_contains', 'b', ['Alice', 'Carol', 'Dave']],
      ['codes:all', 'not_contains', 'y', ['Dave']],
    ])('reads only visible text keys on %s %s %s', async (field, operator, value, names) => {
      expect.assertions(1);

      expect(await matched(field, operator, value)).toStrictEqual(names);
    });

    it.each([
      ['lines', { $elemMatch: { owner: BOB } }],
      ['codes', { best: 'abc', all: ['abc', 'xyz'] }],
      ['meta', { $ne: { owner: BOB } }],
    ])('matches no row by a value describing the whole of %s', async (field, value) => {
      expect.assertions(2);
      const filters = JSON.stringify({ field, operator: 'equal', value });
      const params = {
        recordId: SHOP, associationName: 'clients', timezone, filters,
      };

      expect(await matched(field, 'equal', value)).toStrictEqual([]);
      expect((await new HasManyGetter(Shop, Client, null, params, user).perform())[0])
        .toStrictEqual([]);
    });

    it('matches no row by a hidden key a related record holds in a list', async () => {
      expect.assertions(2);
      const count = (value) => new ResourcesGetter(Order, null, {
        timezone, filters: JSON.stringify({ field: 'buyer:friends', operator: 'equal', value }),
      }, user).count();

      expect(await count(BOB)).toBe(0);
      expect(await count(CAROL)).toBe(1);
    });

    it('reads as such a list compared with a whole one', async () => {
      expect.assertions(4);

      expect(await matched('friends', 'equal', [])).toStrictEqual(['Dave']);
      expect(await matched('friends', 'equal', [DAVE])).toStrictEqual(['Carol']);
      expect(await matched('friends', 'equal', [BOB, CAROL])).toStrictEqual([]);
      expect(await matched('friends', 'not_equal', [BOB, CAROL]))
        .toStrictEqual(['Alice', 'Carol', 'Dave']);
    });

    it('matches an embedded object as present whatever the only key it holds', async () => {
      expect.assertions(1);

      expect(await matched('box', 'present')).toStrictEqual(['Carol']);
    });

    it.each([
      ['present', null, ['Carol']],
      ['equal', BOB, []],
      ['equal', DAVE, ['Carol']],
    ])('reads only visible keys of a kind of embedded object: %s %s', async (operator, value, names) => {
      expect.assertions(1);

      expect(await matched('events:owner', operator, value)).toStrictEqual(names);
    });

    it.each([
      ['friends', 'not_equal', null, ['Alice', 'Carol', 'Dave']],
      ['friends', 'not', BOB, ['Alice', 'Carol', 'Dave']],
      ['meta:pals', 'not', CAROL, ['Carol', 'Dave']],
    ])('reads only visible keys on %s %s %s', async (field, operator, value, names) => {
      expect.assertions(1);

      expect(await matched(field, operator, value)).toStrictEqual(names);
    });

    it('matches the stored values when no scope applies to related records', async () => {
      expect.assertions(2);
      withoutRelatedScopes();

      expect(await matched('meta:owner', 'equal', BOB)).toStrictEqual(['Alice']);
      expect(await matched('codes', 'equal', { best: 'xyz', all: ['xyz'] }))
        .toStrictEqual(['Carol']);
    });
  });

  describe('when searching', () => {
    const found = async (search, extended) => (
      await list(Client, { search, searchExtended: extended })).map(({ name }) => name);

    it('matches no row by a key an embedded object holds', async () => {
      expect.assertions(3);

      expect(await found(BOB)).toStrictEqual([]);
      expect(await found('abc')).toStrictEqual([]);
      expect(await found('abc', '1')).toStrictEqual([]);
    });

    it('reads a number key of a list of objects only when every key is visible', async () => {
      expect.assertions(3);
      const scoped = Interface.scopeManager.getScopeForUser.getMockImplementation();

      expect(await found('41', '1')).toStrictEqual(['Alice']);

      Interface.scopeManager.getScopeForUser.mockImplementation(async (_user, name) => (
        name === 'HrRank' ? { field: 'open', operator: 'equal', value: true } : scoped(_user, name)));
      Interface.scopeManager.scopeAppliesToRelatedRecords.mockResolvedValue(true);

      expect(await found('41', '1')).toStrictEqual([]);
      expect(await found('Alice', '1')).toStrictEqual(['Alice']);
    });

    it('still matches a record by its own id', async () => {
      expect.assertions(1);

      expect(await found(ALICE)).toStrictEqual(['Alice']);
    });

    it('matches the stored key when no scope applies to related records', async () => {
      expect.assertions(1);
      withoutRelatedScopes();

      expect(await found(BOB)).toStrictEqual(['Alice']);
    });
  });

  describe('when grouping a pie chart', () => {
    const labels = async (model, groupByFieldName) => {
      const { value } = await new PieStatGetter(
        model, { timezone, groupByFieldName, aggregator: 'Count' }, null, user,
      ).perform();
      return value.map(({ key }) => json(key));
    };

    it('leaves hidden records out of the labels of a list of related records', async () => {
      expect.assertions(2);

      expect((await labels(Client, 'friends:name')).sort())
        .toStrictEqual([[], ['Carol'], ['Dave']]);
      expect(JSON.stringify(await labels(Client, 'friends'))).not.toContain(BOB);
    });

    it('leaves hidden keys out of the labels of an embedded object', async () => {
      expect.assertions(2);

      expect(await labels(Order, 'buyer:meta'))
        .toStrictEqual([{ owner: null, note: 'n', pals: [CAROL] }]);
      expect(JSON.stringify(await labels(Client, 'meta'))).not.toContain(BOB);
    });

    it('leaves hidden keys out of the labels of a list a related record holds', async () => {
      expect.assertions(1);

      expect(await labels(Order, 'buyer:friends')).toStrictEqual([[CAROL]]);
    });
  });

  describe('when grouping a pie chart by a value lists lead to', () => {
    const slices = async (model, groupByFieldName) => json((await new PieStatGetter(
      model, { timezone, groupByFieldName, aggregator: 'Count' }, null, user,
    ).perform()).value);

    it.each([
      ['buyer:meta.owner', [{ key: null, value: 1 }]],
      ['buyer:lines.owner', [{ key: [CAROL], value: 1 }]],
      ['buyer:events.owner', [{ key: [], value: 1 }]],
    ])('leaves hidden keys out of %s', async (field, expected) => {
      expect.assertions(1);

      expect(await slices(Order, field)).toStrictEqual(expected);
    });

    it('leaves hidden keys out of the objects and lists the records of a list hold', async () => {
      expect.assertions(4);
      await Client.updateOne({ _id: CAROL }, { 'meta.owner': BOB, friends: [BOB, DAVE] });

      const [{ key: objects }] = await slices(Shop, 'clients:meta');
      expect(objects).toHaveLength(3);
      expect(objects).toStrictEqual(expect.arrayContaining([
        { owner: null, note: 'n', pals: [CAROL] }, { pals: [] }, { owner: null, pals: [DAVE] },
      ]));
      const [{ key }] = await slices(Shop, 'clients:friends');
      expect(key.map(String).sort()).toStrictEqual(['', CAROL, DAVE]);
      expect(JSON.stringify(await slices(Shop, 'clients:lines'))).not.toContain(BOB);
    });

    it('groups in one slice the labels left the same', async () => {
      expect.assertions(1);
      await Client.updateOne({ _id: DAVE }, { friends: [CAROL] });

      const sameLabel = (await slices(Client, 'friends:name'))
        .filter(({ key }) => key[0] === 'Carol');

      expect(sameLabel).toStrictEqual([{ key: ['Carol'], value: 2 }]);
    });
  });

  it('reads a reference declared with a model as one declared with its name', async () => {
    expect.assertions(2);
    const byModel = { type: 'ObjectId', ref: Client };
    const Note = mongoose.model('HrNote', new mongoose.Schema({
      author: byModel, readers: [byModel],
    }), 'hr_notes');

    const { fields } = await getSchema(Note, { Mongoose: mongoose, connections: { mongoose } });
    const referenceIn = (name) => fields.find(({ field }) => field === name).reference;

    expect([referenceIn('author'), referenceIn('readers')])
      .toStrictEqual(['HrClient._id', 'HrClient._id']);
    expect(['author', 'readers'].map((name) => referencesOf(Note.schema.path(name))))
      .toStrictEqual([['HrClient._id'], ['HrClient._id']]);
  });

  describe('when saving a record served without its hidden keys', () => {
    const save = (changes) => new ResourceUpdater(
      Client, { timezone, recordId: ALICE }, changes, user,
    ).perform();
    const stored = async () => json(await Client.findById(ALICE).lean());

    it('keeps the hidden keys of the embedded objects and lists sent back', async () => {
      expect.assertions(3);
      const before = await stored();
      const served = json(await getAlice());
      const changes = {
        meta: { ...served.meta, note: 'edited' },
        sub: { note: 'edited' },
        lines: served.lines.map((line) => ({ ...line, quantity: 9 })),
        steps: served.steps,
        byRole: served.byRole,
        tree: served.tree,
        codes: served.codes,
      };

      const answer = await save(changes);

      expect(await stored()).toStrictEqual({
        ...before,
        meta: { ...before.meta, note: 'edited' },
        sub: { ...before.sub, note: 'edited' },
        lines: before.lines.map((line) => ({ ...line, quantity: 9 })),
      });
      expect(json(answer.meta)).toStrictEqual({ owner: null, note: 'edited', pals: [CAROL] });
      expect(JSON.stringify(answer)).not.toContain(BOB);
    });

    it('follows the elements of a list that moved or were removed', async () => {
      expect.assertions(2);
      const served = json(await getAlice());

      await save({ lines: [{ quantity: 5 }, served.lines[0]], steps: [served.steps[0]] });

      const { lines, steps } = await stored();
      expect(lines.map(({ owner, quantity }) => [owner, quantity]))
        .toStrictEqual([[undefined, 5], [BOB, 1]]);
      expect(steps).toStrictEqual([{ owner: BOB, label: 'a' }]);
    });

    it('keeps the hidden keys of the lists and objects not sent back', async () => {
      expect.assertions(2);

      await save({ meta: { note: 'edited' } });

      expect((await stored()).meta).toStrictEqual({ note: 'edited', owner: BOB, pals: [BOB] });

      await save({ meta: { note: 'n', pals: null } });

      expect((await stored()).meta).toStrictEqual({ note: 'n', owner: BOB, pals: [BOB] });
    });

    it.each([
      ['edited in place', ([first, second]) => [{ ...first, label: 'edited' }, second],
        [['edited', BOB], ['b', CAROL]]],
      ['a hidden one removed', ([, second]) => [second], [['b', CAROL]]],
      ['a visible one removed beside an added one', ([first]) => [{ label: 'new' }, first],
        [['new', undefined], ['a', BOB]]],
      ['edited in every field', ([first, second]) => [
        { ...first, label: 'edited', quantity: 9 }, second,
      ], [['edited', BOB], ['b', CAROL]]],
    ])('follows elements that have no id: %s', async (_change, change, expected) => {
      expect.assertions(1);
      await Client.updateOne({ _id: ALICE }, {
        steps: [
          { label: 'a', quantity: 1, owner: BOB }, { label: 'b', quantity: 2, owner: CAROL },
        ],
      });

      await save({ steps: change(json(await getAlice()).steps) });

      expect((await stored()).steps.map(({ label, owner }) => [label, owner]))
        .toStrictEqual(expected);
    });

    it.each([
      ['edited beside an added one', ([first, second]) => [
        { ...first, label: 'edited' }, second, { label: 'new' },
      ]],
      ['removed beside an added one', ([, second]) => [second, { label: 'new', owner: null }]],
    ])('refuses a save that does not tell which element is which: %s', async (_change, change) => {
      expect.assertions(2);
      const steps = [{ label: 'a', quantity: 1, owner: BOB }, { label: 'b', quantity: 2, owner: CAROL }];
      await Client.updateOne({ _id: ALICE }, { steps });

      await expect(save({ steps: change(json(await getAlice()).steps) }))
        .rejects.toMatchObject({ status: 400 });

      expect((await stored()).steps).toStrictEqual(steps);
    });

    it('answers in time when every element of a long list without ids is edited', async () => {
      expect.assertions(1);
      const steps = Array.from({ length: 2000 }, (_value, index) => ({ label: `l${index}`, owner: BOB }));
      await Client.updateOne({ _id: ALICE }, { steps });

      await expect(save({
        steps: steps.map((_step, index) => ({ label: `e${index}`, owner: null })),
      })).rejects.toMatchObject({ status: 400 });
    }, 5000);

    it('follows elements sent back without their id', async () => {
      expect.assertions(1);
      const [first, second] = json(await getAlice()).lines.map(({ _id, ...line }) => line);

      await save({ lines: [second, first] });

      expect((await stored()).lines.map(({ owner, quantity }) => [owner, quantity]))
        .toStrictEqual([[CAROL, 2], [BOB, 1]]);
    });

    it('stores a key once when the scope can no longer be checked', async () => {
      expect.assertions(1);
      const { meta } = json(await getAlice());
      Interface.scopeManager.scopeAppliesToRelatedRecords.mockRejectedValue(new Error('no rendering'));

      await save({ meta });

      expect((await stored()).meta).toStrictEqual({ owner: BOB, note: 'n', pals: [BOB, CAROL] });
    });

    it('empties a visible key sent empty beside a hidden one', async () => {
      expect.assertions(1);
      await Client.updateOne({ _id: ALICE }, { 'meta.owner': DAVE });

      await save({ meta: { owner: null, note: 'n', pals: [] } });

      expect((await stored()).meta).toStrictEqual({ owner: null, note: 'n', pals: [BOB] });
    });

    it('answers a refused value without the keys put back beside it', async () => {
      expect.assertions(3);
      const { meta, lines } = json(await getAlice());

      const refusedList = await save({ friends: ['zz'] }).catch((error) => error);
      const refusedLine = await save({ lines: [{ ...lines[0], quantity: 'zz' }] })
        .catch((error) => error);
      const refusedAlone = await save({ meta: { ...meta, owner: 'zz' } }).catch((error) => error);

      expect([refusedList.name, refusedList.message])
        .toStrictEqual(['CastError', 'The value of "friends" is not valid.']);
      expect([refusedLine.name, refusedLine.message])
        .toStrictEqual(['CastError', 'The value of "lines" is not valid.']);
      expect(refusedAlone.message).toContain('zz');
    });

    it('saves a list whole on a collection with a flattened field', async () => {
      expect.assertions(1);
      const ref = { type: 'ObjectId', ref: 'HrClient' };
      const Flat = mongoose.model('HrFlat', new mongoose.Schema({
        details: { pals: [ref], note: String }, lines: [{ owner: ref, quantity: Number }],
      }), 'hr_flat');
      const options = { Mongoose: mongoose, connections: { mongoose } };
      const schema = await getSchema(Flat, options);
      Interface.Schemas.schemas.HrFlat = schema;
      new Flattener(schema, ['details'], Flat, options).flattenFields();
      await Flat.deleteMany({});
      const { _id } = await Flat.create({
        details: { pals: [BOB, CAROL] },
        lines: [
          { _id: LINE_1, owner: BOB, quantity: 1 }, { _id: LINE_2, owner: CAROL, quantity: 2 },
        ],
      });

      await new ResourceUpdater(Flat, { timezone, recordId: String(_id) }, {
        lines: [
          { quantity: 7 },
          { _id: LINE_1, owner: null, quantity: 1 },
          { _id: LINE_2, owner: CAROL, quantity: 2 },
        ],
      }, user).perform();

      const { lines } = json(await Flat.findById(_id).lean());
      expect(lines.map((line) => [line.owner, line.quantity]))
        .toStrictEqual([[undefined, 7], [BOB, 1], [CAROL, 2]]);
    });

    it('filters a flattened list as any other', async () => {
      expect.assertions(2);
      const Flat = mongoose.model('HrFlat');
      const count = (value) => new ResourcesGetter(Flat, null, {
        timezone,
        filters: JSON.stringify({ field: 'details@@@pals', operator: 'not_equal', value }),
      }, user).count();

      expect(await count(BOB)).toBe(1);
      expect(await count(CAROL)).toBe(0);
    });

    it('saves the keys the user sets and removes', async () => {
      expect.assertions(1);

      await save({ meta: { owner: DAVE, note: 'n', pals: [DAVE] } });

      expect((await stored()).meta).toStrictEqual({ owner: DAVE, note: 'n', pals: [BOB, DAVE] });
    });

    it('empties a visible key sent empty', async () => {
      expect.assertions(1);
      withoutRelatedScopes();

      await save({ meta: { owner: null, note: 'n', pals: [] } });

      expect((await stored()).meta).toStrictEqual({ owner: null, note: 'n', pals: [] });
    });

    it('still empties a flattened reference sent empty', async () => {
      expect.assertions(1);

      await new ResourceUpdater(
        Order, { timezone, recordId: ORDER }, { details: { payer: null } }, user,
      ).perform();

      expect(json((await Order.findById(ORDER).lean()).details))
        .toStrictEqual({ payer: null, note: 'n' });
    });
  });
});
