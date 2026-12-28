import mongoose from 'mongoose';
import Interface from 'forest-express';
import mongooseConnect from '../../utils/mongoose-connect';
import getSchema from '../../../src/adapters/mongoose';
import Flattener from '../../../src/services/flattener';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceUpdater from '../../../src/services/resource-updater';
import EmbeddedDocumentUpdater from '../../../src/services/embedded-document-updater';
import HasManyGetter from '../../../src/services/has-many-getter';
import PieStatGetter from '../../../src/services/pie-stat-getter';
import { redactCopies } from '../../../src/services/related-record-scopes';

const user = { renderingId: 1, id: 7 };
const timezone = 'Europe/Paris';
const [ALICE, BOB, CAROL, DAVE, EVE, LINE] = [1, 2, 3, 4, 5, 6]
  .map((digit) => `61224d776a326fb40f00000${digit}`);
const json = (value) => JSON.parse(JSON.stringify(value));

// Bob, Eve, the code `abc` and the number 1 are out of scope. Tags have no scope.
describe('service > scope of the references held by nested objects and several kinds of objects', () => {
  let Client;
  let Order;
  let Flat;
  let Base;
  let scopes;
  let hookError;
  let isLeftOutByHook;

  // eslint-disable-next-line jest/no-hooks
  beforeAll(async () => {
    await mongooseConnect();
    const { Schema } = mongoose;
    const ref = { type: 'ObjectId', ref: 'ErClient' };
    const code = { type: String, ref: 'ErCode' };
    const withoutId = { _id: false };
    const note = new Schema({ on: String, about: String, body: { text: String } }, { _id: false, discriminatorKey: 'kind' });
    const event = new Schema({ label: String, by: ref }, { discriminatorKey: 'kind', _id: false });
    const clientSchema = new Schema({
      name: String,
      country: String,
      age: { type: Number, min: 18 },
      friends: [ref],
      numbers: [{ type: Number, ref: 'ErNumber' }],
      pairs: [{ type: Schema.Types.Mixed, ref: 'ErPair' }],
      days: [{ type: Date, ref: 'ErDay' }],
      roles: { type: Map, of: Schema.Types.ObjectId, ref: 'ErClient' },
      parts: [new Schema({ _id: Schema.Types.Mixed, owner: ref })],
      meta: { owner: ref, note: { type: String, required: true } },
      steps: [new Schema({
        owner: ref, label: String, group: String, rank: Number,
      }, withoutId)],
      lines: [{
        owner: ref,
        quantity: Number,
        day: { type: Date, ref: 'ErDay' },
        extra: { owner: ref, code },
        members: [new Schema({ owner: ref }, withoutId)],
      }],
      sub: new Schema({ extra: { owner: ref, code } }, withoutId),
      events: [event],
      lost: [{ type: Schema.Types.ObjectId, ref: 'ErMissing' }],
      spots: { type: Map, of: event },
      grid: [[ref]],
      aliases: [{ type: String, ref: 'ErClient' }],
      groups: [new Schema({ pals: [ref] }, withoutId)],
      teams: { type: Map, of: [ref] },
      notes: [note],
      marks: [new Schema({ text: String }, { _id: false, discriminatorKey: 'kind' })],
      seats: [new Schema({
        role: String,
        tags: [String],
        extra: { note: String },
        settings: Object,
        qty: Number,
        on: Boolean,
        at: Date,
        days: [Date],
        by: { owner: ref },
        client: { _id: ref, name: String },
        code: { type: String, ref: () => 'ErCode' },
      }, withoutId)],
      members: [new Schema({ _id: ref, role: String })],
    });
    clientSchema.pre('findOne', function leaveOut() { if (isLeftOutByHook) this.where({ name: 'nobody' }); });
    clientSchema.pre('findOneAndUpdate', () => { if (hookError) throw hookError; });
    Client = mongoose.model('ErClient', clientSchema, 'er_clients');
    Object.entries({
      Linked: { on: { type: String, ref: 'ErClient' }, about: ref, body: { owner: ref } },
      Labelled: { on: { type: String, ref: 'ErTag' }, body: { owner: String } },
      Bare: {},
    }).forEach(([kind, fields]) => Client.schema.path('notes').discriminator(kind, new Schema(fields, withoutId)));
    ['Bare', 'Other'].forEach((kind) => (
      Client.schema.path('marks').discriminator(kind, new Schema({}, withoutId))));
    const events = Client.schema.path('events');
    const [part, samePart, otherPart] = [ref, ref, String].map((owner) => (
      new Schema({ inner: new Schema({ owner }, withoutId) }, withoutId)));
    Object.entries({
      Tagged: { target: { type: String, ref: 'ErTag' } },
      Scored: { score: { type: Number, ref: 'ErNumber' }, mix: { type: Number, ref: 'ErNumber' } },
      Named: { mix: { type: String, ref: 'ErTag' }, any: { type: String, ref: 'ErTag' } },
      Sorted: { set: [{ type: String, ref: 'ErTag' }] },
      Rated: { set: [{ type: Number, ref: 'ErNumber' }] },
      Loose: { any: { type: Schema.Types.Mixed, ref: 'ErPair' } },
      Owned: { target: ref, extra: { code } },
      Ranked: { score: { type: Number, ref: 'ErRank' } },
      Lost: {
        place: { type: 'ObjectId', ref: 'ErMissing' },
        gone: { type: String, ref: 'ErMissing' },
      },
      Kept: { gone: { type: String, ref: 'ErTag' } },
      Found: { place: ref },
      Given: { target: ref, inner: new Schema({ owner: ref, text: String }, withoutId) },
      Lent: { target: ref, inner: new Schema({ owner: String, text: ref }, withoutId) },
      Tied: { tie: ref },
      Noted: { tie: String },
      Dated: { tie: Date },
      Checked: { tie: Boolean },
      Packed: { pack: new Schema({ first: part, second: part }, withoutId) },
      Repacked: { pack: new Schema({ first: samePart, second: otherPart }, withoutId) },
    }).forEach(([kind, fields]) => events.discriminator(kind, new Schema(fields, withoutId)));
    mongoose.model('ErCode', new Schema({ _id: String, open: Boolean }), 'er_codes');
    mongoose.model('ErTag', new Schema({ _id: String }), 'er_tags');
    mongoose.model('ErNumber', new Schema({ _id: Number, open: Boolean }), 'er_numbers');
    mongoose.model('ErRank', new Schema({ _id: Number }), 'er_ranks');
    mongoose.model('ErDay', new Schema({ _id: Date, open: Boolean }), 'er_days');
    mongoose.model('ErPair', new Schema({ _id: Schema.Types.Mixed, open: Boolean }), 'er_pairs');
    Order = mongoose.model('ErOrder', new Schema({
      buyer: ref, amount: Schema.Types.Decimal128,
    }), 'er_orders');
    mongoose.model('ErSeat', new Schema({ _id: { client: ref, rank: Number } }), 'er_seats');
    Flat = mongoose.model('ErFlat', new Schema({
      details: { pals: [ref], note: String },
      info: new Schema({ text: String }, { _id: false, discriminatorKey: 'kind' }),
    }), 'er_flats');
    Flat.schema.path('info').discriminator('Linked', new Schema({ on: ref }, withoutId));
    Flat.schema.path('info').discriminator('Bare', new Schema({}, withoutId));
    Base = mongoose.model('ErBase', new Schema({
      word: String, tag: 'ObjectId', title: String, meta: { owner: 'ObjectId', note: String },
    }), 'er_bases');
    Base.discriminator('ErCar', new Schema({
      word: code, tag: ref, title: ref, meta: { owner: ref, note: String },
    }));

    const options = { Mongoose: mongoose, connections: { mongoose } };
    const schemas = await Promise.all(Object.values(mongoose.models)
      .map((model) => getSchema(model, options)));
    Interface.Schemas = { schemas: Object.fromEntries(schemas.map((one) => [one.name, one])) };
    new Flattener(Interface.Schemas.schemas.ErFlat, ['details', 'info'], Flat, options).flattenFields();
  });

  // eslint-disable-next-line jest/no-hooks
  afterAll(() => mongoose.connection.close());

  // eslint-disable-next-line jest/no-hooks
  beforeEach(async () => {
    hookError = null;
    isLeftOutByHook = false;
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
    await Client.create([
      {
        _id: ALICE, name: 'Alice', country: 'FR', meta: { note: 'n' },
      },
      {
        _id: BOB, name: 'Bob', country: 'DE', meta: { note: 'n' },
      },
      {
        _id: CAROL, name: 'Carol', country: 'FR', meta: { note: 'n' },
      },
      {
        _id: DAVE, name: 'Dave', country: 'FR', meta: { note: 'n' },
      },
      {
        _id: EVE, name: 'Eve', country: 'DE', meta: { note: 'n' },
      },
    ]);
    await mongoose.model('ErCode').create([{ _id: 'abc', open: false }, { _id: 'xyz', open: true }]);
    await mongoose.model('ErNumber').create([{ _id: 1, open: false }, { _id: 2, open: true }]);
    await mongoose.model('ErRank').create([{ _id: 1 }, { _id: 3 }]);
    await mongoose.model('ErPair').create([
      { _id: { a: 1 }, open: false }, { _id: { a: 2 }, open: true },
    ]);

    const open = { field: 'open', operator: 'equal', value: true };
    scopes = {
      ErClient: { field: 'country', operator: 'equal', value: 'FR' },
      ErCode: open,
      ErNumber: open,
      ErPair: open,
      ErDay: open,
    };
    jest.spyOn(Interface.scopeManager, 'getScopeForUser')
      .mockImplementation(async (_user, name) => scopes[name] ?? null);
    jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords')
      .mockImplementation(async (_user, name) => name in scopes);
  });

  const setAlice = (values) => Client.updateOne({ _id: ALICE }, values);
  const save = (values) => new ResourceUpdater(
    Client, { timezone, recordId: ALICE }, values, user,
  ).perform();
  const refusal = async (values) => {
    const { name, message } = await save(values).catch((error) => error);
    return `${name}: ${message}`;
  };
  const storedAt = async (name) => json((await Client.findById(ALICE).lean())[name]);
  const count = (field, operator, value) => new ResourcesGetter(Client, null, {
    timezone, filters: JSON.stringify({ field, operator, value }),
  }, user).count();
  const slices = async (groupByFieldName, values = { aggregator: 'Count' }) => json((
    await new PieStatGetter(Order, { timezone, groupByFieldName, ...values }, null, user).perform()
  ).value);

  describe('when saving', () => {
    const TOO_MANY = 'Your changes to "steps" were not saved, because there are too many at once '
      + 'or someone else changed the list. Reload the page, then make one change at a time: edit, '
      + 'add or remove a row, and save before the next change.';
    const ALIKE = 'The row was not removed from "steps", because another row looks the same to you and '
      + 'they may differ in data you cannot see. Reload the page, edit the row you want to remove so '
      + 'that it is different, save, then remove it. Or ask someone with more access to remove it.';
    // The label and the owner of the steps once saved, or why the save is refused.
    const savedSteps = async (steps) => {
      const before = await storedAt('steps');
      const error = await save({ steps }).then(() => null, (refused) => refused);
      const after = await storedAt('steps');
      if (!error) return after.map(({ label, owner }) => [label, owner]);
      return error.status === 400 && JSON.stringify(after) === JSON.stringify(before)
        ? error.message : error;
    };

    // Stored as they are, without what mongoose adds or converts.
    const savedRaw = async (name, stored, change) => {
      const oid = (id) => new mongoose.Types.ObjectId(id);
      await Client.collection.updateOne({ _id: oid(ALICE) }, {
        $set: {
          [name]: stored.map((row) => ({
            ...row,
            ...(row._id && { _id: oid(row._id) }),
            ...(row.client && { client: { _id: oid(row.client) } }),
            ...(row.by && { by: { owner: oid(row.by) } }),
          })),
        },
      });
      const [served] = json(await redactCopies(
        Client, [await Client.findById(ALICE).lean()], user, { timezone },
      ));
      const error = await save({ [name]: change(served[name]) })
        .then(() => null, (refused) => refused);
      return error ? error.message.split(',')[0]
        : (await storedAt(name)).map(({
          role, client, by, _id,
        }) => [role, client?._id ?? by?.owner ?? _id ?? null]);
    };
    const withTags = (rows) => rows.map((row) => ({ tags: [], ...row }));
    const known = (rows) => rows.map(({ legacy, by, ...row }) => row);

    it.each([
      ['a visible one alike but for its key removed',
        [{ role: 'r', client: CAROL }, { role: 'r', client: BOB }],
        ([, second]) => [second], [['r', BOB]]],
      ['a visible one alike but for its key added',
        [{ role: 'r', client: BOB }],
        (rows) => [{ role: 'r', client: { _id: CAROL } }, ...rows], [['r', CAROL], ['r', BOB]]],
      ['one of two alike holding other keys removed',
        [{ role: 'r', client: BOB }, { role: 'r', client: EVE }],
        ([, second]) => [second], 'The row was not removed from "seats"'],
      ['one edited, a missing list sent empty',
        [{ role: 'a', client: BOB }, { role: 'b', client: EVE }],
        ([first, second]) => withTags([{ ...first, role: 'z' }, second]), [['z', BOB], ['b', EVE]]],
      ['one removed, a missing list sent empty',
        [{ role: 'a', client: BOB }, { role: 'b', client: EVE, tags: [] }],
        ([, second]) => withTags([second]), [['b', EVE]]],
      ['one added, a missing list sent empty',
        [{ role: 'a', client: BOB }, { role: 'b', client: EVE }],
        (rows) => withTags([...rows, { role: 'n' }]), [['a', BOB], ['b', EVE], ['n', null]]],
      ['one alike but for a field the interface does not know removed',
        [{ role: 'a', legacy: 1, client: BOB }, { role: 'a', client: EVE }],
        ([first]) => known([first]), 'The row was not removed from "seats"'],
      ['another removed beside two alike but for such a field',
        [{ role: 'a', legacy: 1, client: BOB }, { role: 'a', client: EVE }, { role: 'b' }],
        (rows) => known(rows.slice(0, 2)), [['a', BOB], ['a', EVE]]],
      ['one alike removed, the field holding the key not sent back',
        [{ role: 'a', by: BOB }, { role: 'a', by: EVE }],
        ([, second]) => known([second]), 'The row was not removed from "seats"'],
      ['one alike removed, the other holding no key',
        [{ role: 'a', by: BOB }, { role: 'a' }],
        ([, second]) => [second], 'The row was not removed from "seats"'],
      ['one unlike removed, the field holding the key not sent back',
        [{ role: 'a', by: BOB }, { role: 'b', by: EVE }],
        ([, second]) => known([second]), [['b', EVE]]],
      ['one unlike by a value of any kind removed',
        [{ role: 'a', settings: { x: 1 }, client: BOB }, { role: 'a', client: EVE }],
        ([, second]) => [second], [['a', EVE]]],
      ['one edited, such a field having the name of a known one',
        [
          {
            role: 'a', note: 'x', extra: { note: 'n' }, client: BOB,
          },
          {
            role: 'b', note: 'y', extra: { note: 'n' }, client: EVE,
          },
        ],
        ([{ note: _x, ...first }, { note: _y, ...second }]) => [{ ...first, role: 'z' }, second],
        [['z', BOB], ['b', EVE]]],
      ['one edited, another holding a number where a text is declared',
        [{ role: 75001, client: BOB }, { role: 'b', client: EVE }],
        ([first, second]) => [{ ...first, role: '75001' }, { ...second, role: 'z' }],
        [['75001', BOB], ['z', EVE]]],
      ['one removed, the others holding a text where a number is declared',
        [{ role: 'a', qty: '12.50', client: BOB }, { role: 'b', qty: '12 kg', client: EVE }, { role: 'c' }],
        ([first, second]) => [{ ...first, qty: 12.5 }, { ...second, qty: 12 }],
        [['a', BOB], ['b', EVE]]],
      ['one removed, the others holding a text that is no number',
        [{ role: 'a', qty: 'n.a.', client: BOB }, { role: 'b', client: EVE }, { role: 'c' }],
        ([{ qty, ...first }, second]) => [{ ...first, qty: null }, second],
        [['a', BOB], ['b', EVE]]],
      ['one removed, the others holding a text where a boolean is declared',
        [{ role: 'a', on: 'true', client: BOB }, { role: 'b', on: 'no', client: EVE }, { role: 'c' }],
        ([first, second]) => [{ ...first, on: true }, { ...second, on: false }],
        [['a', BOB], ['b', EVE]]],
      ['one removed, the others holding a text where a date is declared',
        [{ role: 'a', at: '2026-01-05', client: BOB }, { role: 'b', days: ['2026-01-05'], client: EVE }, { role: 'c' }],
        ([first, second]) => [
          { ...first, at: '2026-01-05T00:00:00.000Z' }, { ...second, days: ['2026-01-05T00:00:00.000Z'] },
        ], [['a', BOB], ['b', EVE]]],
      ['one removed, the others holding a date',
        [{ role: 'a', at: new Date(1), client: BOB }, { role: 'a', at: new Date(2), client: EVE }, { role: 'c' }],
        ([, second]) => [second, { role: 'c' }], [['a', EVE], ['c', null]]],
    ])('follows elements as the interface sends them back: %s', async (_name, stored, change, expected) => {
      expect.assertions(1);

      expect(await savedRaw('seats', stored, change)).toStrictEqual(expected);
    });

    it.each([
      ['a visible one alike added', [{ role: 'r', _id: BOB }],
        (rows) => [{ role: 'r', _id: CAROL }, ...rows], [['r', CAROL], ['r', BOB]]],
      ['a visible one alike removed', [{ role: 'r', _id: CAROL }, { role: 'r', _id: BOB }],
        ([, second]) => [second], 'The row was not removed from "members"'],
      ['one of two hidden ones removed', [{ role: 'r', _id: EVE }, { role: 's', _id: BOB }],
        ([, second]) => [second], [['s', BOB]]],
    ])('follows elements whose id is the reference: %s', async (_name, stored, change, expected) => {
      expect.assertions(1);

      expect(await savedRaw('members', stored, change)).toStrictEqual(expected);
    });

    it.each([
      ['left as they are', (rows) => rows, [BOB, EVE]],
      ['one removed, which nothing tells from the other', ([, second]) => [second], 400],
    ])('follows elements stored with the same id: %s', async (_name, change, expected) => {
      expect.assertions(1);
      const parts = [{ _id: 'p', owner: BOB }, { _id: 'p', owner: EVE }];
      await setAlice({ parts });

      const error = await save({ parts: change(parts.map((part) => ({ ...part, owner: null }))) })
        .then(() => null, ({ status }) => status);

      expect(error ?? (await storedAt('parts')).map(({ owner }) => owner))
        .toStrictEqual(expected);
    });

    it('follows elements moved, the values of which only their types tell apart', async () => {
      expect.assertions(1);

      expect(await savedRaw('seats', [
        { role: 'a', settings: { x: 1 }, client: BOB }, { role: 'a', settings: { x: '1' }, client: EVE },
      ], ([first, second]) => [second, first])).toStrictEqual([['a', EVE], ['a', BOB]]);
    });

    // Mongoose itself is slow to save such a name: a refused save does not reach it.
    it('refuses in time a save where a field of an element has a long name', async () => {
      expect.assertions(1);
      const settings = { ['x'.repeat(36000)]: Object.fromEntries(Array.from({ length: 6000 }, (_value, index) => [`k${index}`, 1])) };

      expect(await savedRaw(
        'seats',
        [{ role: 'a', client: BOB }, { role: 'b', client: EVE }],
        ([first, second]) => [{ ...first, settings }, second, { role: 'n' }],
      )).toBe('Your changes to "seats" were not saved');
    }, 5000);

    it('leaves a flattened list that is not sent as stored', async () => {
      expect.assertions(1);
      const { _id } = await Flat.create({ details: { pals: [BOB, CAROL], note: 'n' } });

      await new ResourceUpdater(
        Flat, { timezone, recordId: String(_id) }, { details: { note: 'edited' } }, user,
      ).perform();

      expect(json((await Flat.findById(_id).lean()).details))
        .toStrictEqual({ pals: [BOB, CAROL], note: 'edited' });
    });

    it.each([
      ['a visible one removed before an edited one',
        [{ label: 'a', owner: CAROL }, { label: 'b', owner: BOB }],
        [{ label: 'edited', owner: null }], TOO_MANY],
      ['one added before an edited one',
        [{ label: 'b', owner: BOB }],
        [{ label: 'new' }, { label: 'edited', owner: null }], TOO_MANY],
      ['one removed before another with the same text',
        [{ label: 'a', owner: BOB }, { label: 'a' }], [{ label: 'a' }], ALIKE],
      ['one removed before an edited one that nothing tells from it',
        [{ label: 'a', owner: EVE }, { label: 'b', owner: BOB }],
        [{ label: 'edited', owner: null }], TOO_MANY],
    ])('follows elements holding a single text: %s', async (_name, steps, sent, expected) => {
      expect.assertions(1);
      await setAlice({ steps });

      expect(await savedSteps(sent)).toStrictEqual(expected);
    });

    it.each([
      ['one removed, one alike added after the others',
        [['x', 'a', 1, EVE], ['x', 'b', 1, BOB]], [['x', 'b', 1, null], ['x', 'new', 1, null]],
        TOO_MANY],
      ['one removed, another alike edited',
        [['x', 'a', 1, EVE], ['x', 'b', 1, BOB]], [['x', 'edited', 1, null]], TOO_MANY],
      ['the last one removed, one without the reference added',
        [['x', 'b', 1, BOB], ['x', 'a', 1, EVE]], [['x', 'b', 1, null], ['x', 'new', 1]],
        [['b', BOB], ['new', EVE]]],
      ['each edited, one taking a value of the next',
        [['x', 'a', 1, EVE], ['x', 'b', 2, BOB]], [['x', 'a2', 2, null], ['x', 'b2', 3, null]],
        TOO_MANY],
      ['one removed, another edited in a single field',
        [['x', 'a', 1, EVE], ['y', 'b', 2, BOB]], [['y', 'edited', 2, null]], TOO_MANY],
      ['one removed, another edited, a third added',
        [['x', 'a', 1, EVE], ['y', 'b', 2, BOB]], [['y', 'b', 3, null], ['z', 'new', 9, null]],
        TOO_MANY],
      ['a hidden one removed, a visible one emptied, a third added',
        [['x', 'a', 1, EVE], ['y', 'v', 2, CAROL]], [['y', 'v', 2, null], ['y', 'new', 5, null]],
        TOO_MANY],
      ['one moved and edited, its neighbour unchanged',
        [['x', 'a', 1, EVE], ['y', 'b', 2, BOB]], [['y', 'b', 3, null], ['x', 'a', 1, null]],
        TOO_MANY],
      ['two moved and edited',
        [['x', 'a', 1, EVE], ['y', 'b', 2, BOB]], [['y', 'b', 3, null], ['x', 'a', 4, null]],
        TOO_MANY],
      ['one edited to read as the next',
        [['x', 'a', 1, EVE], ['x', 'b', 1, BOB]], [['x', 'b', 1, null], ['x', 'b', 1, null]],
        [['b', EVE], ['b', BOB]]],
      ['two removed, one with a single value of the first added',
        [['x', 'a', 1, EVE], ['y', 'b', 2, BOB]], [['x', 'new', 9, null]], TOO_MANY],
      ['one replaced by two, the first sharing a single value',
        [['x', 'a', 1, EVE]], [['x', 'new', 9, null], ['k', 'new2', 8, null]],
        TOO_MANY],
      ['the first removed, the others alike',
        [['x', 'a', 1, EVE], ['x', 'v', 1, BOB], ['x', 'v', 1, EVE]],
        [['x', 'v', 1, null], ['x', 'v', 1, null]], [['v', BOB], ['v', EVE]]],
      ['one added before others alike',
        [['x', 'v', 1, BOB], ['x', 'v', 1, EVE]],
        [['y', 'new', 9, null], ['x', 'v', 1, null], ['x', 'v', 1, null]],
        [['new', null], ['v', BOB], ['v', EVE]]],
      ['one removed, one alike left further on, the last edited',
        [['x', 'v', 1, BOB], ['x', 'a', 1, BOB], ['x', 'v', 1, EVE], ['x', 'z', 1, BOB]],
        [['x', 'a', 1, null], ['x', 'v', 1, null], ['x', 'z', 2, null]],
        TOO_MANY],
      ['one added between two and others alike',
        [['x', 'a', 1, BOB], ['x', 'v', 1, BOB], ['x', 'v', 1, EVE]],
        [['x', 'a', 1, null], ['y', 'new', 9, null], ['x', 'v', 1, null], ['x', 'v', 1, null]],
        [['a', BOB], ['new', null], ['v', BOB], ['v', EVE]]],
      ['one removed, one alike left further on',
        [['x', 'v', 1, BOB], ['x', 'a', 2, BOB], ['x', 'v', 1, EVE]],
        [['x', 'a', 2, null], ['x', 'v', 1, null]], [['a', BOB], ['v', EVE]]],
      ['one removed and one added, two alike apart',
        [['x', 'v', 1, BOB], ['x', 'a', 2, BOB], ['x', 'v', 1, EVE]],
        [['x', 'a', 2, null], ['x', 'v', 1, null], ['y', 'new', 9, null]],
        TOO_MANY],
      ['one of two alike in a row removed',
        [['x', 'v', 1, BOB], ['x', 'v', 1, EVE], ['x', 'a', 2, BOB]],
        [['x', 'v', 1, null], ['x', 'a', 2, null]], ALIKE],
      ['one of two alike holding the same key removed',
        [['x', 'v', 1, BOB], ['x', 'v', 1, BOB], ['x', 'a', 2, EVE]],
        [['x', 'v', 1, null], ['x', 'a', 2, null]], [['v', BOB], ['a', EVE]]],
      ['one moved past others alike holding the same key',
        [['x', 'v', 1, BOB], ['x', 'v', 1, BOB], ['x', 'a', 2, EVE]],
        [['x', 'v', 1, null], ['x', 'a', 2, null], ['x', 'v', 1, null]],
        [['v', BOB], ['a', EVE], ['v', BOB]]],
      ['one moved past others alike holding another key',
        [['x', 'v', 1, BOB], ['x', 'a', 2, BOB], ['x', 'v', 1, EVE], ['x', 'b', 3, EVE]],
        [['x', 'a', 2, null], ['x', 'v', 1, null], ['x', 'b', 3, null], ['x', 'v', 1, null]],
        [['a', BOB], ['v', BOB], ['b', EVE], ['v', EVE]]],
      ['one repeated',
        [['x', 'v', 1, BOB], ['x', 'a', 2, EVE]],
        [['x', 'v', 1, null], ['x', 'v', 1, null], ['x', 'a', 2, null]],
        [['v', BOB], ['v', null], ['a', EVE]]],
      ['one of two alike removed, the other repeated',
        [['x', 'v', 1, BOB], ['x', 'a', 2, BOB], ['x', 'v', 1, EVE]],
        [['x', 'a', 2, null], ['x', 'v', 1, null], ['x', 'v', 1, null]],
        [['a', BOB], ['v', BOB], ['v', EVE]]],
      ['one of two alike removed, another edited to read as it',
        [['x', 'v', 1, BOB], ['x', 'v', 1, BOB], ['x', 'a', 2, EVE], ['y', 'b', 3, EVE], ['x', 'c', 4, EVE]],
        [['x', 'v', 1, null], ['x', 'a', 2, null], ['x', 'v', 1, null], ['x', 'c', 4, null]],
        [['v', BOB], ['a', EVE], ['v', BOB], ['c', EVE]]],
      ['one added, the next edited to read as the last',
        [['y', 'a', 1, EVE], ['x', 'v', 2, BOB]],
        [['z', 'n', 3, null], ['x', 'v', 2, null], ['x', 'v', 2, null]],
        TOO_MANY],
      ['one removed, the next emptied and given a value of it',
        [['x', 'a', 1, EVE], ['y', 'v', 2, CAROL]], [['x', 'v', 3, null]], TOO_MANY],
    ])('puts a hidden key back where the request tells whose it is, else refuses the save: %s', async (_name, before, sent, expected) => {
      expect.assertions(1);
      const elements = (rows) => json(rows
        .map(([group, label, rank, owner]) => ({
          group, label, rank, owner,
        })));
      await setAlice({ steps: elements(before) });

      expect(await savedSteps(elements(sent))).toStrictEqual(expected);
    });

    it.each([
      ['a date', [new Date(0), new Date(1)]],
      ['a number and the text of it', [1, '1']],
    ])('follows the elements whose id is %s', async (_name, [first, second]) => {
      expect.assertions(1);
      await setAlice({ parts: [{ _id: first, owner: BOB }, { _id: second, owner: EVE }] });

      await save(json({ parts: [{ _id: second, owner: null }, { _id: first, owner: null }] }));

      expect((await storedAt('parts')).map(({ owner }) => owner)).toStrictEqual([EVE, BOB]);
    });

    it.each([
      ['a list', (element) => ({ events: [element] }), ({ events }) => events[0]],
      ['a map', (element) => ({ spots: { desk: element } }), ({ spots }) => spots.desk],
    ])('puts no hidden key back in an object of %s given another kind', async (_name, holding, read) => {
      expect.assertions(2);
      await setAlice(holding({ kind: 'Owned', label: 'a', target: BOB }));

      await save(holding({ kind: 'Owned', label: 'b', target: null }));

      expect(read(json(await Client.findById(ALICE).lean())))
        .toStrictEqual({ kind: 'Owned', label: 'b', target: BOB });

      await save(holding({ kind: 'Tagged', label: 'b', target: null }));

      expect(read(json(await Client.findById(ALICE).lean())))
        .toStrictEqual({ kind: 'Tagged', label: 'b', target: null });
    });

    it.each([
      ['given another kind', { kind: 'Owned', target: BOB }, { kind: 'Tagged', target: 't' }],
      ['whose kind is sent empty', {}, { kind: null, label: 'edited' }],
    ])('keeps the hidden key every kind has in an object %s', async (_name, stored, sent) => {
      expect.assertions(1);
      await setAlice({ events: [{ ...stored, label: 'a', by: BOB }] });

      await save({ events: [{ label: 'a', ...sent, by: null }] });

      expect((await storedAt('events'))[0]).toMatchObject({ ...sent, by: BOB });
    });

    it('does not write a hidden key in the refusal of an element of a list', async () => {
      expect.assertions(2);
      await setAlice({ lines: [{ extra: { owner: BOB }, members: [{ owner: BOB }] }] });
      const update = (line) => new EmbeddedDocumentUpdater(
        Client, { timezone, recordId: ALICE, recordIndex: '0' }, 'lines', line, user,
      ).perform().catch(({ name, message }) => `${name}: ${message}`);

      expect(await update({ members: [{ owner: null }, 'zz'] }))
        .toBe('CastError: The value of "members" is not valid.');
      expect(await update({ quantity: 'many' })).toContain('many');
    });

    it('does not write the hidden key of the record in the refusal of an element', async () => {
      expect.assertions(2);
      await setAlice({ friends: [BOB], lines: [{ quantity: 1 }] });
      const refused = Object.assign(new Error(`dup key: { friends: ObjectId('${BOB}') }`), {
        code: 11000, keyPattern: { friends: 1, 'lines.quantity': 1 },
      });
      hookError = refused;

      const { message } = await new EmbeddedDocumentUpdater(
        Client, { timezone, recordId: ALICE, recordIndex: '0' }, 'lines', { friends: 'f', quantity: 2 }, user,
      ).perform().catch((error) => error);
      hookError = null;

      expect(message).not.toContain(BOB);
      expect(message).toBe('The value of "friends, lines.quantity" is not valid.');
    });

    it('keeps the hidden keys of a list of several kinds of objects', async () => {
      expect.assertions(1);
      const events = [{ kind: 'Owned', target: BOB }, { kind: 'Scored', score: 1 }, { kind: 'Tagged', target: 'x' }];
      await setAlice({ events });

      await save({
        events: [{ kind: 'Owned', target: null }, { kind: 'Scored', score: null }, { kind: 'Tagged', target: 'y' }],
      });

      expect(await storedAt('events')).toStrictEqual([...events.slice(0, 2), { kind: 'Tagged', target: 'y' }]);
    });

    it.each([
      ['Owned', { target: BOB }, 'Given', { target: BOB }],
      ['Owned', { target: BOB }, 'Tagged', { target: null }],
      ['Given', { target: BOB, inner: { owner: BOB } }, 'Lent', { target: BOB, inner: { owner: null } }],
    ])('keeps the hidden keys two kinds of objects declare alike: %s given %j to %s', async (from, held, to, expected) => {
      expect.assertions(1);
      await setAlice({ events: [{ kind: from, ...held }] });
      const [served] = json(await redactCopies(Client, [{ events: await storedAt('events') }], user, { timezone }));

      await save({ events: [{ ...served.events[0], kind: to }] });

      expect(await storedAt('events')).toStrictEqual([{ kind: to, ...expected }]);
    });

    it('puts no hidden key of an object of an unknown kind back under a text', async () => {
      expect.assertions(1);
      await Client.collection.updateOne({ name: 'Alice' }, {
        $set: { notes: [{ kind: 'Removed', on: BOB, body: { text: 'a' } }] },
      });

      await save({ notes: [{ kind: 'Bare', on: null, body: { text: 'a' } }] });

      expect(await storedAt('notes')).toStrictEqual([{ kind: 'Bare', on: null, body: { text: 'a' } }]);
    });

    it.each([
      ['a list', (key) => ({ friends: [key, 'zz'] })],
      ['a list beside another field', (key) => ({ friends: [key, 'zz'], meta: { owner: null, note: 'n' } })],
      ['a list, twice', (key) => ({ friends: ['zz', key, key] })],
    ])('explains a refused save alike whichever key is sent: %s', async (_name, values) => {
      expect.assertions(2);
      await setAlice({ friends: [BOB], meta: { owner: BOB, note: 'n' } });

      expect(await refusal(values(BOB))).toBe('CastError: The value of "friends" is not valid.');
      expect(await refusal(values(EVE))).toBe('CastError: The value of "friends" is not valid.');
    });

    it('explains the refusal of a unique index alike whichever key is sent in a list', async () => {
      expect.assertions(1);
      await setAlice({ friends: [BOB] });
      await Client.updateOne({ _id: CAROL }, { friends: [BOB, EVE] });
      await Client.collection.createIndex({ friends: 1, name: 1 }, { name: 'er_unique', unique: true });

      const refusals = [
        await refusal({ friends: [BOB], name: 'Carol' }), await refusal({ friends: [EVE], name: 'Carol' }),
      ];
      await Client.collection.dropIndex('er_unique');

      expect(refusals).toStrictEqual(Array(2).fill('MongoServerError: The value of "friends, name" is not valid.'));
    });

    it('explains the refusal of an element alike whichever key is sent', async () => {
      expect.assertions(2);
      await setAlice({ groups: [{ pals: [BOB] }] });
      const refusalOf = (key) => new EmbeddedDocumentUpdater(
        Client, { timezone, recordId: ALICE, recordIndex: '0' }, 'groups', { pals: [key, 'zz'] }, user,
      ).perform().catch(({ message }) => message);

      expect(await refusalOf(BOB)).toBe('The value of "pals" is not valid.');
      expect(await refusalOf(EVE)).toBe('The value of "pals" is not valid.');
    });

    it('follows the elements moved that differ by the type of a value alone', async () => {
      expect.assertions(1);
      await setAlice({ seats: [{ settings: { on: true }, by: { owner: BOB } }, { settings: { on: 'true' }, by: { owner: EVE } }] });

      await save({ seats: [{ settings: { on: 'true' }, by: { owner: null } }, { settings: { on: true }, by: { owner: null } }] });

      expect((await storedAt('seats')).map(({ by }) => by.owner)).toStrictEqual([EVE, BOB]);
    });

    it('keeps the hidden keys of a record a hook of the project leaves out', async () => {
      expect.assertions(1);
      await setAlice({ meta: { owner: BOB, note: 'n' } });
      isLeftOutByHook = true;

      await save({ meta: { owner: null, note: 'edited' } });
      isLeftOutByHook = false;

      expect(await storedAt('meta')).toStrictEqual({ owner: BOB, note: 'edited' });
    });

    it.each([
      [EVE, 'Error: The value of "meta.owner, name" is not valid.'],
      [CAROL, expect.stringContaining('E11000 duplicate key error')],
    ])('explains the refusal of a unique index on a key not sent: %s', async (owner, expected) => {
      expect.assertions(2);
      await Client.updateMany({ name: { $in: ['Alice', 'Carol'] } }, { 'meta.owner': owner });
      await Client.collection.createIndex(
        { 'meta.owner': 1, name: 1 },
        { name: 'er_unique', unique: true, partialFilterExpression: { 'meta.owner': { $exists: true } } },
      );

      const error = await save({ name: 'Carol' }).catch((refused) => refused);
      await Client.collection.dropIndex('er_unique');

      expect(`Error: ${error.message}`).toStrictEqual(expected);
      expect(error.code).toBe(11000);
    });

    it('keeps the hidden key of the one element saved', async () => {
      expect.assertions(1);
      await setAlice({
        lines: [{ _id: LINE, owner: BOB, quantity: 1 }, { owner: CAROL, quantity: 2 }],
      });
      const saveLine = (recordIndex, line) => new EmbeddedDocumentUpdater(
        Client, { timezone, recordId: ALICE, recordIndex }, 'lines', line, user,
      ).perform();

      await saveLine('0', { owner: null, quantity: 5 });
      await saveLine('1', { owner: null, quantity: 6 });

      expect((await storedAt('lines')).map(({ owner, quantity }) => [owner, quantity]))
        .toStrictEqual([[BOB, 5], [null, 6]]);
    });

    it('follows the elements of a long list one of which is removed', async () => {
      expect.assertions(1);
      const steps = Array.from({ length: 1000 }, (_value, index) => ({
        label: `l${index}`,
        group: `g${Math.floor(index / 20)}`,
        rank: index % 300,
        owner: index % 2 ? BOB : EVE,
      }));
      await setAlice({ steps });

      await save({
        steps: steps.slice(1).map((step) => ({ ...step, owner: null })),
      });

      expect((await storedAt('steps')).map(({ owner }) => owner))
        .toStrictEqual(steps.slice(1).map(({ owner }) => owner));
    });

    it('keeps the hidden key on the first of two elements sent with the same id', async () => {
      expect.assertions(1);
      await setAlice({ lines: [{ _id: LINE, owner: BOB, quantity: 1 }] });

      await save({
        lines: [{ _id: LINE, owner: null, quantity: 1 }, { _id: LINE, owner: null, quantity: 5 }],
      });

      expect((await storedAt('lines')).map(({ owner }) => owner)).toStrictEqual([BOB, null]);
    });

    it('follows the elements without ids of a list where others have one', async () => {
      expect.assertions(1);
      await Client.collection.updateOne({ _id: new mongoose.Types.ObjectId(ALICE) }, {
        $set: {
          parts: [{ owner: new mongoose.Types.ObjectId(BOB) },
            { _id: 'p', owner: new mongoose.Types.ObjectId(EVE) }],
        },
      });

      await save({ parts: [{ owner: null }, { _id: 'p', owner: null }] });

      expect((await storedAt('parts')).map(({ owner }) => owner)).toStrictEqual([BOB, EVE]);
    });

    it.each([
      ['edited', { quantity: 9 }], ['given another field', { quantity: 1, note: 'n' }],
    ])('keeps the hidden key of the only element, sent without its id: %s', async (_name, sent) => {
      expect.assertions(1);
      await Client.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(ALICE) },
        {
          $set: {
            lines: [{
              _id: new mongoose.Types.ObjectId(LINE),
              quantity: 1,
              owner: new mongoose.Types.ObjectId(BOB),
            }],
          },
        },
      );

      await save({ lines: [{ ...sent, owner: null }] });

      expect((await storedAt('lines'))[0].owner).toBe(BOB);
    });

    it.each([
      ['one edited to read as the next', 'x/B y/E y/E', 'x x y', [BOB, EVE, EVE]],
      ['one edited to read as another', 'x/B y/B x/E', 'y y x', [BOB, BOB, EVE]],
    ])('leaves each hidden key at its place when a single element changed: %s', async (_name, before, sent, owners) => {
      expect.assertions(1);
      const steps = before.split(' ').map((step) => step.split('/'))
        .map(([label, owner]) => ({ label, owner: { B: BOB, E: EVE }[owner] }));
      await setAlice({ steps });

      await save({ steps: sent.split(' ').map((label) => ({ label, owner: null })) });

      expect((await storedAt('steps')).map(({ owner }) => owner)).toStrictEqual(owners);
    });

    it('follows elements sent without their ids nor the fields the schema does not declare', async () => {
      expect.assertions(1);
      const lines = [[1, BOB], [2, EVE], [3, BOB]].map(([quantity, owner], index) => ({
        _id: new mongoose.Types.ObjectId(`${ALICE.slice(0, -1)}${index}`), quantity, note: `n${index}`, owner: new mongoose.Types.ObjectId(owner),
      }));
      await Client.collection
        .updateOne({ _id: new mongoose.Types.ObjectId(ALICE) }, { $set: { lines } });

      await save({ lines: [2, 3].map((quantity) => ({ quantity, owner: null })) });

      expect((await storedAt('lines')).map(({ owner }) => owner)).toStrictEqual([EVE, BOB]);
    });

    it('follows elements whose ids are objects', async () => {
      expect.assertions(1);
      const [first, second] = [ALICE, CAROL].map((id) => ({ a: new mongoose.Types.ObjectId(id) }));
      await setAlice({ parts: [{ _id: first, owner: BOB }, { _id: second, owner: EVE }] });

      await save({
        parts: [{ _id: { a: CAROL }, owner: null }, { _id: { a: ALICE }, owner: null }],
      });

      expect((await storedAt('parts')).map(({ owner }) => owner)).toStrictEqual([EVE, BOB]);
    });

    it('keeps the hidden keys of a map declaring the reference itself', async () => {
      expect.assertions(1);
      await setAlice({ roles: { boss: BOB, peer: CAROL } });

      await save({ roles: { boss: null, peer: DAVE } });

      expect(await storedAt('roles')).toStrictEqual({ boss: BOB, peer: DAVE });
    });

    it('keeps the hidden keys of a list of keys that are objects', async () => {
      expect.assertions(1);
      await setAlice({ pairs: [{ a: 1 }, { a: 2 }] });

      await save({ pairs: [{ a: 2 }] });

      expect(await storedAt('pairs')).toStrictEqual([{ a: 1 }, { a: 2 }]);
    });

    it('answers a refused value without what was put back beside it', async () => {
      expect.assertions(2);
      await setAlice({
        lines: [{
          _id: LINE, quantity: 1, day: new Date(1e12), members: [{ owner: BOB }],
        }],
      });
      const expected = 'CastError: The value of "lines" is not valid.';

      expect(await refusal({ lines: [{ _id: LINE, quantity: 'zz' }] })).toBe(expected);
      expect(await refusal({
        lines: [{
          _id: LINE, quantity: 'zz', day: null, members: [{ owner: null }],
        }],
      })).toBe(expected);
    });

    it('explains the refusal of a value sent beside a list holding a hidden key', async () => {
      expect.assertions(1);
      await setAlice({ numbers: [1, 2] });

      expect(await refusal({ numbers: [2], age: 10 }))
        .toContain('Path `age` (10) is less than minimum allowed value (18)');
    });
  });

  it('keeps the error a hook throws and the reason of a missing field', async () => {
    expect.assertions(2);
    await setAlice({ friends: [BOB, CAROL], 'meta.owner': BOB });

    expect(await refusal({ meta: { owner: null } })).toContain('Path `meta.note` is required');

    hookError = new Error('Locked by accounting');

    expect(await refusal({ friends: [CAROL] })).toBe('Error: Locked by accounting');
  });

  describe('when custom code saves what it read as stored', () => {
    const saveAsCustom = (values) => new ResourceUpdater(
      Client, { timezone, recordId: ALICE }, values, user, { redactRelatedRecords: false },
    ).perform();
    const steps = [{ label: 'a', owner: BOB }, { label: 'b', owner: EVE }, { label: 'c', owner: CAROL }, { label: 'd' }];
    const [a, b, c, d] = steps;

    it.each([
      ['unchanged', steps, steps],
      ['all edited', steps.map((step) => ({ ...step, group: 'x' })), steps.map((step) => ({ ...step, group: 'x' }))],
      ['one removed and another edited', [{ ...b, label: 'x' }, c, d], [{ ...b, label: 'x' }, c, d]],
      ['reordered', [d, c, b, a], [d, c, b, a]],
      ['one added', [{ label: 'new' }, ...steps], [{ label: 'new' }, ...steps]],
      ['one key left empty', [{ ...a, owner: null }, b, c, d], steps],
      ['one key left empty in an edited row', [{ label: 'x', owner: null }, b, c, d], [{ ...a, label: 'x' }, b, c, d]],
      ['the first removed and another added at the end', [b, c, d, { label: 'new' }], [b, c, d, { label: 'new' }]],
      ['one added first and the last removed', [{ label: 'new' }, a, b, c], [{ label: 'new' }, a, b, c]],
      ['two moved and edited, a key left empty', [{ ...b, label: 'x' }, { label: 'y', owner: null }, c, d], [{ ...b, label: 'x' }, { label: 'y', owner: null }, c, d]],
      ['one edited beside one whose key is left empty', [{ label: 'x' }, { label: 'a' }, c, d, b], [{ label: 'x' }, a, c, d, b]],
    ])('saves a list without ids %s', async (_name, sent, expected) => {
      expect.assertions(1);
      await setAlice({ steps });

      await saveAsCustom({ steps: sent });

      expect(await storedAt('steps')).toStrictEqual(expected);
    });

    it('puts no key of one row in the list of another moved in its place', async () => {
      expect.assertions(1);
      await setAlice({ groups: [{ pals: [BOB] }, { pals: [CAROL] }] });

      await saveAsCustom({ groups: [{ pals: [CAROL, DAVE] }, { pals: [BOB, DAVE] }] });

      expect(await storedAt('groups')).toStrictEqual([{ pals: [CAROL, DAVE] }, { pals: [BOB, DAVE] }]);
    });

    it('keeps a key left empty in a row stored with an id and sent without', async () => {
      expect.assertions(1);
      await setAlice({
        lines: [
          { owner: EVE, quantity: 1 },
          { owner: BOB, quantity: 2 },
          { owner: CAROL, quantity: 3 },
        ],
      });

      await saveAsCustom({ lines: [{ owner: EVE, quantity: 1 }, { owner: null, quantity: 2 }] });

      expect(await storedAt('lines')).toMatchObject([{ owner: EVE, quantity: 1 }, { owner: BOB, quantity: 2 }]);
    });

    it('saves a list of lists unchanged', async () => {
      expect.assertions(1);
      const grid = [[BOB, CAROL], [EVE], [CAROL]];
      await setAlice({ grid });

      await saveAsCustom({ grid });

      expect(await storedAt('grid')).toStrictEqual(grid);
    });

    it('keeps the keys of two rows that look alike with their row', async () => {
      expect.assertions(1);
      await setAlice({ steps: [{ label: 'a', owner: BOB }, { label: 'a', owner: EVE }, { label: 'a' }] });

      await saveAsCustom({ steps: [{ label: 'a' }, { label: 'a', owner: EVE }] });

      expect(await storedAt('steps')).toStrictEqual([{ label: 'a' }, { label: 'a', owner: EVE }]);
    });

    it('gives a key back to one row only', async () => {
      expect.assertions(1);
      await setAlice({ steps });

      await saveAsCustom({ steps: [{ label: 'a' }, { label: 'a' }, b, c, d] });

      expect(await storedAt('steps')).toStrictEqual([a, { label: 'a' }, b, c, d]);
    });

    it('still refuses an unclear save of what the interface sent', async () => {
      expect.assertions(2);
      await setAlice({ steps });

      await expect(saveAsCustom({ steps: [{ label: 'x', owner: null }, { label: 'y', owner: null }, c, d] }))
        .rejects.toThrow('too many at once');
      expect(await storedAt('steps')).toStrictEqual(steps);
    });
  });

  describe('when an object is given another kind alone', () => {
    const saveNote = (values) => new EmbeddedDocumentUpdater(
      Client, { recordId: ALICE, recordIndex: '0', timezone }, 'notes', values, user,
    ).perform();

    it.each([
      ['from its own page', () => saveNote({ kind: 'Bare' })],
      ['from the record', () => save({ 'notes.0.kind': 'Bare' })],
    ])('drops what only its former kind declares when saved %s', async (_name, change) => {
      expect.assertions(1);
      await setAlice({ notes: [{ kind: 'Linked', on: BOB, about: BOB }, { kind: 'Linked', on: EVE }] });

      await change();

      expect((await Client.collection.findOne({ name: 'Alice' })).notes)
        .toStrictEqual([{ kind: 'Bare', on: null, about: null }, { kind: 'Linked', on: EVE }]);
    });

    it('drops it from a flattened object', async () => {
      expect.assertions(1);
      await Flat.create({ _id: LINE, info: { kind: 'Linked', on: BOB, text: 't' } });

      await new ResourceUpdater(Flat, { timezone, recordId: LINE }, { info: { kind: 'Bare' } }, user).perform();

      expect((await Flat.collection.findOne({})).info).toStrictEqual({ kind: 'Bare', text: 't' });
    });

    it('saves the other changes sent with it', async () => {
      expect.assertions(1);
      await setAlice({
        events: [{
          kind: 'Owned', label: 'a', target: BOB, by: EVE,
        }],
      });

      await save({ 'events.0.kind': 'Tied', 'events.0.label': 'b', name: 'Alicia' });

      expect(await storedAt('events')).toStrictEqual([{ kind: 'Tied', label: 'b', by: EVE }]);
    });

    it('drops a key that one of several alike places of the other kind reads as a text', async () => {
      expect.assertions(1);
      const pack = { first: { inner: { owner: CAROL } }, second: { inner: { owner: BOB } } };
      await setAlice({ events: [{ kind: 'Packed', pack }] });

      await save({ events: [{ kind: 'Repacked' }] });

      expect(await storedAt('events')).toStrictEqual([{ kind: 'Repacked' }]);
    });
  });

  it.each([
    ['a user', undefined, { 'notes.0.kind': 'Bare' }],
    ['a reference beneath', user, { 'marks.0.kind': 'Bare' }],
  ])('reads nothing more to change a kind without %s', async (_name, by, values) => {
    expect.assertions(1);
    await setAlice({ notes: [{ kind: 'Linked' }], marks: [{ kind: 'Other' }] });
    jest.spyOn(ResourceUpdater.prototype, '_isAllowed').mockResolvedValueOnce(true);
    const aggregate = jest.spyOn(Client, 'aggregate').mockClear();

    await new ResourceUpdater(Client, { timezone, recordId: ALICE }, values, by).perform();

    expect(aggregate).not.toHaveBeenCalled();
  });

  it('answers without its values an error of the database', async () => {
    expect.assertions(4);
    const logger = jest.spyOn(Interface.logger, 'error').mockImplementation(() => {});
    await setAlice({ lines: [{ owner: BOB }] });

    expect(await refusal({ 'lines.quantity': 5 })).toBe('MongoServerError: The changes could not be saved.');
    expect(logger.mock.calls).toStrictEqual([[expect.stringContaining('Cannot create field')]]);

    await setAlice({ lines: [{ owner: CAROL }] });

    expect(await refusal({ 'lines.quantity': 5 })).toContain('Cannot create field');

    hookError = Object.assign(new Error('down'), { name: 'MongoNetworkError' });

    expect(await refusal({ 'lines.quantity': 5 })).toBe('MongoNetworkError: down');
  });

  it('names no field when a duplicate key error names none', async () => {
    expect.assertions(1);
    await setAlice({ 'meta.owner': BOB });
    hookError = Object.assign(new Error('dup key: { x }'), { name: 'MongoServerError', code: 11000 });

    expect(await refusal({ name: 'Bob' })).toBe('MongoServerError: A value is not valid.');
  });

  it('saves an element as sent, and throws the error as it is, without a user', async () => {
    expect.assertions(2);
    await setAlice({ lines: [{ owner: BOB, quantity: 1 }] });
    const update = (line) => new EmbeddedDocumentUpdater(
      Client, { recordId: ALICE, recordIndex: '0' }, 'lines', line,
    ).perform();

    await update({ owner: null, quantity: 2 });

    expect(await storedAt('lines')).toMatchObject([{ owner: null, quantity: 2 }]);
    await expect(update({ quantity: 'many' })).rejects.toThrow('Cast to Number failed for value "many"');
  });

  describe('when a kind of the records declares references of its own', () => {
    const read = (params) => new ResourcesGetter(Base, null, { timezone, ...params }, user).count();
    const countCars = (field, operator, value) => read({
      filters: JSON.stringify({ field, operator, value }),
    });

    // eslint-disable-next-line jest/no-hooks
    beforeEach(() => mongoose.model('ErCar').create({
      _id: LINE, word: 'abc', tag: BOB, meta: { owner: BOB, note: 'n' },
    }));

    it('keeps the keys of an object saved from the base collection', async () => {
      expect.assertions(1);

      await new ResourceUpdater(Base, { timezone, recordId: LINE }, { word: null, tag: null, meta: { owner: null, note: 'z' } }, user).perform();

      expect(json(await Base.findById(LINE).lean())).toMatchObject({ word: 'abc', tag: BOB, meta: { owner: BOB, note: 'z' } });
    });

    it('filters on the keys the user may see and on plain values', async () => {
      expect.assertions(7);
      expect(await countCars('meta:owner', 'equal', BOB)).toBe(0);
      expect(await countCars('tag', 'equal', BOB)).toBe(0);
      expect(await countCars('word', 'equal', 'abc')).toBe(0);
      expect(await countCars('word', 'contains', 'ab')).toBe(0);

      await Base.create({ word: 'plain', tag: DAVE });

      expect(await countCars('word', 'equal', 'plain')).toBe(1);
      expect(await countCars('tag', 'equal', DAVE)).toBe(1);

      scopes = {};

      expect(await countCars('tag', 'equal', BOB)).toBe(1);
    });

    it('groups by the plain values that other kinds hold there', async () => {
      expect.assertions(1);
      await Base.create([{ word: 'plain' }, { word: 'plain' }]);
      const { value } = await new PieStatGetter(
        Base, { timezone, groupByFieldName: 'word', aggregator: 'Count' }, null, user,
      ).perform();

      expect(json(value)).toStrictEqual([{ key: 'plain', value: 2 }, { key: null, value: 1 }]);
    });

    it('searches the texts of a field that a kind stores as another type', async () => {
      expect.assertions(1);
      await Base.create({ title: 'plain' });

      expect(await read({ search: 'plain' })).toBe(1);
    });

    it('does not search on them', async () => {
      expect.assertions(3);
      expect(await read({ search: 'abc' })).toBe(0);
      expect(await read({ search: BOB, searchExtended: '1' })).toBe(0);

      scopes = {};

      expect(await read({ search: BOB })).toBe(1);
    });
  });

  describe('when filtering', () => {
    it('reads the elements of one kind beside those of another', async () => {
      expect.assertions(3);
      await setAlice({ events: [{ kind: 'Owned', target: CAROL }, { kind: 'Scored', score: 2 }] });

      expect(await count('events:target', 'equal', CAROL)).toBe(1);
      expect(await count('events:target', 'present', null)).toBe(1);

      await setAlice({ events: [{ kind: 'Tagged', target: 'x' }, { kind: 'Owned', target: null }] });

      expect(await count('events:target', 'equal', 'x')).toBe(1);
    });

    it('reads a text key at a path that may hold a number, with and without scopes', async () => {
      expect.assertions(4);
      await setAlice({ events: [{ kind: 'Named', mix: 'abc' }] });

      expect(await count('events:mix', 'equal', 'abc')).toBe(1);
      expect(await count('events:mix', 'contains', 'ab')).toBe(1);

      scopes = {};

      expect(await count('events:mix', 'equal', 'abc')).toBe(1);
      expect(await count('events:mix', 'contains', 'ab')).toBe(1);
    });

    it('matches no row by a key whose record no longer exists in a collection with a scope', async () => {
      expect.assertions(2);
      await setAlice({ events: [{ kind: 'Owned', target: LINE }] });

      expect(await count('events:target', 'equal', LINE)).toBe(0);

      scopes.ErMissing = scopes.ErClient;
      await setAlice({ events: [{ kind: 'Lost', place: LINE }] });

      expect(await count('events:place', 'equal', LINE)).toBe(0);
    });

    it.each([
      [[{ a: 1 }], [{ a: 1 }], 0],
      [[{ a: 1 }, { a: 2 }], [{ a: 1 }], 0],
      [[{ a: 1 }, { a: 2 }], [{ a: 2 }], 1],
      [[{ a: 2 }], [{ a: 2 }], 1],
    ])('compares the list of object keys %j with %j', async (pairs, value, expected) => {
      expect.assertions(1);
      await setAlice({ pairs });

      expect(await count('pairs', 'equal', value)).toBe(expected);
    });

    it('hides the key of a kind that accepts any type', async () => {
      expect.assertions(2);
      await mongoose.model('ErPair').create({ _id: 'hid', open: false });
      await setAlice({ events: [{ kind: 'Loose', any: 'hid' }] });

      expect(await count('events:any', 'equal', 'hid')).toBe(0);
      expect(await count('events:any', 'present', null)).toBe(0);
    });

    it('compares an object with the kind that accepts one at a path several kinds share', async () => {
      expect.assertions(4);
      await setAlice({ events: [{ kind: 'Loose', any: { a: 2 } }] });

      expect(await count('events:any', 'equal', { a: 2 })).toBe(1);
      expect(await count('events:any', 'equal', { a: 1 })).toBe(0);
      expect(await count('events:any', 'equal', { valueOf: 1 })).toBe(0);
      expect(await count('events:mix', 'equal', { a: 2 })).toBe(0);
    });

    it('reads keys separated by commas at a path several kinds share', async () => {
      expect.assertions(1);
      await setAlice({ events: [{ kind: 'Named', mix: 'abc' }] });

      expect(await count('events:mix', 'in', 'other, abc')).toBe(1);
    });

    it.each([['Noted', 'red'], ['Dated', new Date(0)], ['Checked', true]])(
      'answers alike for two hidden keys at a path that holds plain values in other kinds: %s',
      async (kind, tie) => {
        expect.assertions(1);
        const answers = [];
        const values = [ALICE, BOB, EVE].flatMap((key) => [key, [key], [key, 'red'], [ALICE, key]]);
        // eslint-disable-next-line no-restricted-syntax
        for (const held of [BOB, EVE]) {
          // eslint-disable-next-line no-await-in-loop
          await setAlice({ events: [{ kind: 'Tied', tie: held }] });
          // eslint-disable-next-line no-await-in-loop
          await Client.updateOne({ _id: CAROL }, { events: [{ kind: 'Tied', tie: held }, { kind, tie }] });
          // eslint-disable-next-line no-await-in-loop
          answers.push(await Promise.all(['equal', 'not_equal', 'not', 'in', 'not_in']
            .flatMap((operator) => values.map((value) => count('events:tie', operator, value)))));
        }
        expect(answers[0]).toStrictEqual(answers[1]);
      },
    );

    it('finds the plain values some kinds hold where others hold a key', async () => {
      expect.assertions(3);
      await setAlice({ events: [{ kind: 'Tied', tie: BOB }, { kind: 'Noted', tie: 'red' }] });
      expect(await count('events:tie', 'equal', 'red')).toBe(1);
      expect(await count('events:tie', 'contains', 're')).toBe(1);
      expect(await count('events:tie', 'equal', BOB)).toBe(0);
    });

    it('reads no empty date or boolean in a key', async () => {
      expect.assertions(1);
      scopes = {};
      await setAlice({ events: [{ kind: 'Dated', tie: new Date(0) }] });
      await Client.updateOne({ _id: CAROL }, { events: [{ kind: 'Tied', tie: DAVE }] });
      expect(await count('events:tie', 'equal', DAVE)).toBe(1);
    });

    it('compares a whole list of texts naming records by their ObjectId', async () => {
      expect.assertions(5);
      await setAlice({ aliases: [CAROL, BOB] });

      expect(await count('aliases', 'equal', CAROL)).toBe(1);
      expect(await count('aliases', 'equal', [CAROL])).toBe(1);
      expect(await count('aliases', 'equal', [CAROL, BOB])).toBe(0);
      expect(await count('aliases', 'not_equal', [CAROL])).toBe(2);
      expect(await count('aliases', 'equal', BOB)).toBe(0);
    });

    it('searches the texts of a list, not the keys that may be hidden', async () => {
      expect.assertions(5);
      const found = (search) => new ResourcesGetter(Client, null, {
        timezone, search, searchExtended: '1',
      }, user).count();
      await setAlice({ notes: [{ kind: 'Linked', on: BOB }, { about: 'red' }], seats: [{ role: 'chair', code: 'abc' }] });

      expect(await found('chair')).toBe(1);
      expect(await found('red')).toBe(1);
      expect(await found('abc')).toBe(0);
      expect(await found(BOB.slice(0, 23))).toBe(0);

      scopes = {};

      expect(await found(BOB.slice(0, 23))).toBe(1);
    });

    it('compares a whole list at a path several kinds share', async () => {
      expect.assertions(3);
      scopes = {};
      await setAlice({ events: [{ kind: 'Sorted', set: ['abc', 'def'] }] });

      expect(await count('events:set', 'equal', ['abc', 'def'])).toBe(1);
      expect(await count('events:set', 'equal', ['abc'])).toBe(0);
      expect(await count('events:set', 'not_equal', ['abc'])).toBe(5);
    });

    it('matches no row by a key of a collection with a scope that is not loaded', async () => {
      expect.assertions(2);
      scopes.ErMissing = scopes.ErClient;
      await setAlice({ lost: [LINE] });

      expect(await count('lost', 'equal', LINE)).toBe(0);
      expect(await count('lost', 'present', null)).toBe(0);
    });

    it('compares a list of dates', async () => {
      expect.assertions(1);
      const day = new Date(1e12);
      await mongoose.model('ErDay').create({ _id: day, open: true });
      await setAlice({ days: [day] });

      expect(await count('days', 'equal', [day.toISOString()])).toBe(1);
    });

    it.each([['lines:extra'], ['sub:extra'], ['events:extra']])('matches no row by the whole of %s', async (field) => {
      expect.assertions(2);
      await Client.collection.updateOne({ name: 'Alice' }, {
        $set: {
          lines: [{ extra: { code: 'abc' } }],
          sub: { extra: { code: 'abc' } },
          events: [{ kind: 'Owned', extra: { code: 'abc' } }],
        },
      });

      expect(await count(field, 'equal', { code: 'abc' })).toBe(0);

      scopes = {};

      expect(await count(field, 'equal', { code: 'abc' })).toBe(1);
    });

    it('matches a key several collections may hold unless one of them hides it', async () => {
      expect.assertions(3);
      await setAlice({ events: [{ kind: 'Scored', score: 1 }] });

      expect(await count('events:score', 'equal', 1)).toBe(0);

      await setAlice({ events: [{ kind: 'Ranked', score: 3 }] });

      expect(await count('events:score', 'equal', 3)).toBe(1);
      expect(await count('events:score', 'present', null)).toBe(1);
    });

    it.each([
      ['Tagged', 'deleted', 1],
      ['Owned', CAROL, 1],
      ['Owned', BOB, 0],
    ])('reads the keys of each kind at a path they share: %s %s', async (kind, target, expected) => {
      expect.assertions(2);
      await setAlice({ events: [{ kind, target }] });

      expect(await count('events:target', 'equal', target)).toBe(expected);
      expect(await count('events:target', 'present', null)).toBe(expected);
    });

    it('compares a list of several kinds of objects with an empty one only', async () => {
      expect.assertions(3);
      await Client.updateMany({ _id: { $ne: ALICE } }, { events: [] });
      await setAlice({ events: [{ kind: 'Owned', target: BOB }] });

      expect(await count('events', 'equal', [{ kind: 'Owned', target: BOB }])).toBe(0);
      expect(await count('events', 'not_equal', [{ kind: 'Owned', target: BOB }])).toBe(0);
      // Carol and Dave.
      expect(await count('events', 'equal', [])).toBe(2);
    });

    it('answers on a path one kind of which refers to a collection not loaded', async () => {
      expect.assertions(1);
      await setAlice({ events: [{ kind: 'Found', place: CAROL }] });

      expect(await count('events:place', 'equal', CAROL)).toBe(1);
    });

    it.each([
      [[BOB], [], 1, 0],
      [[CAROL], [], 0, 1],
      [[BOB, CAROL], [CAROL], 1, 0],
      [[CAROL, DAVE], [CAROL], 0, 1],
    ])('compares the list %j with %j as the user sees it', async (friends, value, equal, different) => {
      expect.assertions(2);
      await Client.updateMany({ _id: { $ne: ALICE } }, { friends: null });
      await setAlice({ friends });

      expect(await count('friends', 'equal', value)).toBe(equal);
      // Carol and Dave have no list.
      expect(await count('friends', 'not_equal', value)).toBe(different + 2);
    });

    it.each(['not', 'not_equal', 'not_contains'])(
      'leaves out of %s a row holding only hidden keys, as a single reference to a hidden record',
      async (operator) => {
        expect.assertions(1);
        await Client.updateMany({ _id: { $ne: ALICE } }, { friends: null });
        await setAlice({ friends: [BOB] });

        // Carol and Dave have no list.
        expect(await count('friends', operator, DAVE)).toBe(2);
      },
    );

    it('leaves out the rows with no list when asked for those that have one', async () => {
      expect.assertions(1);
      await Client.updateMany({ _id: { $ne: ALICE } }, { friends: null });
      await setAlice({ friends: [CAROL] });

      expect(await count('friends', 'not_equal', null)).toBe(1);
    });
  });

  describe('when grouping a pie chart', () => {
    // eslint-disable-next-line jest/no-hooks
    beforeEach(() => Order.create({ buyer: ALICE, amount: '1.5' }));

    it('keeps the slices of a record id holding a reference apart', async () => {
      expect.assertions(1);
      const Seat = mongoose.model('ErSeat');
      await Seat.create([{ _id: { client: BOB, rank: 1 } }, { _id: { client: EVE, rank: 1 } }]);

      const { value } = await new PieStatGetter(
        Seat, { timezone, groupByFieldName: '_id', aggregator: 'Count' }, null, user,
      ).perform();

      expect(json(value).map(({ key }) => key.client).sort()).toStrictEqual([BOB, EVE]);
    });

    it.each([
      ['buyer:lines.extra', [{ owner: null, code: null }]],
      ['buyer:lines.extra.owner', []],
      ['buyer:sub.extra', { owner: null }],
      ['buyer:sub.extra.owner', null],
      ['buyer:events.target', [CAROL]],
    ])('leaves hidden keys out of %s', async (field, key) => {
      expect.assertions(1);
      await setAlice({
        lines: [{ extra: { owner: BOB, code: 'abc' } }],
        sub: { extra: { owner: BOB } },
        events: [{ kind: 'Owned', target: BOB }, { kind: 'Owned', target: CAROL }],
      });

      expect(await slices(field)).toStrictEqual([{ key, value: 1 }]);
    });

    it('groups by a field of a list of related records without a scope', async () => {
      expect.assertions(1);
      scopes = {};
      await setAlice({ friends: [BOB, CAROL] });

      expect(await slices('buyer:friends')).toStrictEqual([{ key: [BOB, CAROL], value: 1 }]);
    });

    it('groups by a field of each related record of a list without a scope', async () => {
      expect.assertions(1);
      scopes = {};
      await Client.deleteMany({ _id: { $nin: [ALICE, BOB] } });
      await setAlice({ friends: [BOB] });
      const { value } = await new PieStatGetter(Client, {
        timezone, groupByFieldName: 'friends:name', aggregator: 'Count',
      }, null, user).perform();

      expect(json(value)).toContainEqual({ key: ['Bob'], value: 1 });
    });

    it('adds the decimals of the slices left with the same label', async () => {
      expect.assertions(1);
      await Order.create({ buyer: CAROL, amount: '2.5' });
      await setAlice({ friends: [BOB, DAVE] });
      await Client.updateOne({ _id: CAROL }, { friends: [DAVE] });

      expect(await slices('buyer:friends', { aggregator: 'Sum', aggregateFieldName: 'amount' }))
        .toStrictEqual([{ key: [DAVE], value: 4 }]);
    });
  });

  it('serves the related records of a relation without the hidden keys of their maps', async () => {
    expect.assertions(1);
    await setAlice({ roles: { boss: BOB, peer: CAROL } });
    await Client.updateOne({ _id: DAVE }, { friends: [ALICE] });

    const [[alice]] = await new HasManyGetter(
      Client, Client, null, { recordId: DAVE, associationName: 'friends', timezone }, user,
    ).perform();

    expect(json(alice.roles)).toStrictEqual({ boss: null, peer: expect.objectContaining({ name: 'Carol' }) });
  });

  describe('when a kind declares as a key what others hold as a text', () => {
    it.each([
      ['hidden', { kind: 'Linked', on: BOB }, BOB, 0],
      ['visible', { kind: 'Linked', on: CAROL }, CAROL, 1],
      ['of another collection', { kind: 'Labelled', on: 'x' }, 'x', 1],
      ['plain', { on: 'text' }, 'text', 1],
    ])('matches it as it is served: %s', async (_name, note, value, expected) => {
      expect.assertions(4);
      await setAlice({ notes: [note] });

      expect(await count('notes:on', 'equal', value)).toBe(expected);
      expect(await count('notes:on', 'in', [value])).toBe(expected);
      expect(await count('notes:on', 'starts_with', value.slice(0, 3))).toBe(expected);
      expect(await count('notes:on', 'present', null)).toBe(expected);
    });

    it('does not put a hidden key back under a text of the kind it is given', async () => {
      expect.assertions(1);
      await setAlice({ notes: [{ kind: 'Linked', body: { text: 'a', owner: BOB } }] });

      await save({ notes: [{ kind: 'Labelled', body: { text: 'b', owner: null } }] });

      expect(await storedAt('notes')).toStrictEqual([{ kind: 'Labelled', body: { text: 'b', owner: null } }]);
    });
  });

  it.each([
    ['an object read without its kind', { events: [{ target: BOB }] }, { events: [{ target: null }] }],
    ['a map declaring the reference itself', { roles: { boss: BOB, peer: CAROL } },
      { roles: { boss: null, peer: CAROL } }],
    ['a list of lists', { grid: [[BOB, CAROL], [BOB]] }, { grid: [[CAROL], []] }],
    ['a map of lists', { teams: { red: [BOB, CAROL] } }, { teams: { red: [CAROL] } }],
    ['an object of an unknown kind, where it leaves the visible one', { events: [{ kind: 'Removed', target: BOB }, { kind: 'Removed', target: CAROL }] },
      { events: [{ kind: 'Removed', target: null }, { kind: 'Removed', target: CAROL }] }],
    ['an object of an unknown kind, where it leaves what no collection with a scope holds',
      { events: [{ kind: 'Removed', any: 'x' }] }, { events: [{ kind: 'Removed', any: 'x' }] }],
  ])('leaves out the hidden keys of %s', async (_name, held, expected) => {
    expect.assertions(1);

    const [served] = await redactCopies(Client, [{ _id: ALICE, ...held }], user, { timezone });

    expect(json(served)).toStrictEqual({ _id: ALICE, ...expected });
  });

  it('leaves out a key that may be one of a collection with a scope that is not loaded', async () => {
    expect.assertions(1);
    scopes.ErMissing = scopes.ErClient;
    const record = { _id: ALICE, events: [{ kind: 'Removed', gone: 'x' }] };

    const [served] = await redactCopies(Client, [record], user, { timezone });

    expect(json(served.events)).toStrictEqual([{ kind: 'Removed', gone: null }]);
  });

  it('leaves out a hidden key of an object whose kind is no longer declared', async () => {
    expect.assertions(1);
    await Client.collection.updateOne({ name: 'Alice' }, {
      $set: { events: [{ kind: 'Removed', target: new mongoose.Types.ObjectId(BOB) }] },
    });

    const [[alice]] = await new ResourcesGetter(Client, null, {
      timezone, fields: { ErClient: '_id,name,events' }, page: { number: 1, size: 15 }, sort: 'name',
    }, user).perform();

    expect(json(alice.events)).toStrictEqual([{ kind: 'Removed', target: null }]);
  });
});
