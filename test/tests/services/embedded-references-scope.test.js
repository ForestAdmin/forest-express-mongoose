import mongoose from 'mongoose';
import Interface from 'forest-express';
import moment from 'moment-timezone';
import mongooseConnect from '../../utils/mongoose-connect';
import getSchema from '../../../src/adapters/mongoose';
import Flattener from '../../../src/services/flattener';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import ResourceUpdater from '../../../src/services/resource-updater';
import EmbeddedDocumentUpdater from '../../../src/services/embedded-document-updater';
import HasManyGetter from '../../../src/services/has-many-getter';
import PieStatGetter from '../../../src/services/pie-stat-getter';
import LineStatGetter from '../../../src/services/line-stat-getter';
import ValueStatGetter from '../../../src/services/value-stat-getter';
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
    const note = new Schema({
      on: String, about: String, words: String, body: { text: String },
    }, { _id: false, discriminatorKey: 'kind' });
    const event = new Schema({ label: String, by: ref }, { discriminatorKey: 'kind', _id: false });
    const clientSchema = new Schema({
      name: String,
      country: String,
      seen: Date,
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
      sub: new Schema({
        extra: { owner: ref, code },
        pals: { type: [ref], default: undefined },
        qty: Number,
        data: Schema.Types.Mixed,
        rows: { type: [new Schema({ owner: ref, label: String })], default: undefined },
      }, withoutId),
      events: [event],
      lost: [{ type: Schema.Types.ObjectId, ref: 'ErMissing' }],
      pals: { type: [ref], default: undefined },
      halls: { type: Map, of: { type: Map, of: ref } },
      desks: {
        type: Map,
        of: {
          type: Map,
          of: new Schema({ owner: ref, label: String, meta: { owner: ref } }, withoutId),
        },
      },
      years: { type: Map, of: new Schema({ roles: { type: Map, of: ref } }, withoutId) },
      matrix: {
        type: [[new Schema({ owner: ref, label: String }, withoutId)]], default: undefined,
      },
      spots: { type: Map, of: event },
      grid: [[ref]],
      aliases: [{ type: String, ref: 'ErClient' }],
      groups: [new Schema({
        label: String,
        pals: [ref],
        rows: { type: [new Schema({ owner: ref, label: String }, withoutId)], default: undefined },
      }, withoutId)],
      teams: { type: Map, of: [ref] },
      notes: [note],
      seats: [new Schema({
        role: String,
        tags: [String],
        extra: { note: String },
        settings: Object,
        qty: Number,
        num: { type: Number, ref: 'ErNumber' },
        on: Boolean,
        at: Date,
        days: [Date],
        by: { owner: ref },
        client: { _id: ref, name: String },
        code: { type: String, ref: () => 'ErCode' },
      }, withoutId)],
      members: [new Schema({ _id: ref, role: String })],
      seatings: [new Schema({ _id: ref, owner: ref })],
    });
    clientSchema.pre('findOne', function leaveOut() { if (isLeftOutByHook) this.where({ name: 'nobody' }); });
    clientSchema.pre('findOneAndUpdate', () => { if (hookError) throw hookError; });
    Client = mongoose.model('ErClient', clientSchema, 'er_clients');
    Object.entries({
      Linked: {
        on: { type: String, ref: 'ErClient' }, about: ref, words: { type: [code], default: undefined }, body: { owner: ref },
      },
      Labelled: { on: { type: String, ref: 'ErTag' }, body: { owner: String } },
      Bare: {},
    }).forEach(([kind, fields]) => Client.schema.path('notes').discriminator(kind, new Schema(fields, withoutId)));
    const events = Client.schema.path('events');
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
    }).forEach(([kind, fields]) => events.discriminator(kind, new Schema(fields, withoutId)));
    mongoose.model('ErCode', new Schema({ _id: String, open: Boolean }), 'er_codes');
    mongoose.model('ErTag', new Schema({ _id: String }), 'er_tags');
    mongoose.model('ErNumber', new Schema({ _id: Number, open: Boolean }), 'er_numbers');
    mongoose.model('ErMaker', new Schema({
      open: Boolean, boss: ref, meta: { boss: ref, owner: ref },
    }), 'er_makers');
    mongoose.model('ErRank', new Schema({ _id: Number }), 'er_ranks');
    mongoose.model('ErDay', new Schema({ _id: Date, open: Boolean }), 'er_days');
    mongoose.model('ErPair', new Schema({ _id: Schema.Types.Mixed, open: Boolean }), 'er_pairs');
    Order = mongoose.model('ErOrder', new Schema({
      buyer: ref, amount: Schema.Types.Decimal128,
    }), 'er_orders');
    mongoose.model('ErSeat', new Schema({ _id: { client: ref, rank: Number, code } }), 'er_seats');
    Flat = mongoose.model('ErFlat', new Schema({
      details: {
        owner: ref, pals: [ref], note: String, bosses: { type: Map, of: Schema.Types.ObjectId, ref: 'ErClient' },
      },
      info: new Schema({ text: String }, { discriminatorKey: 'kind' }),
      other: {
        owner: ref,
        note: String,
        deep: { owner: ref, note: String },
        roles: { type: Map, of: ref },
      },
      made: Date,
      maker: 'ObjectId',
    }), 'er_flats');
    Flat.schema.path('info').discriminator('Linked', new Schema({ on: ref }, withoutId));
    Flat.schema.path('info').discriminator('Bare', new Schema({}, withoutId));
    Base = mongoose.model('ErBase', new Schema({
      labels: [String], word: String, words: String, any: String, tag: 'ObjectId', title: String, meta: { owner: 'ObjectId', note: String }, made: ref,
    }), 'er_bases');
    Base.discriminator('ErCar', new Schema({
      labels: [code],
      word: code,
      words: [code],
      any: { type: Schema.Types.Mixed, ref: 'ErCode' },
      tag: ref,
      title: ref,
      meta: { owner: ref, note: String },
      made: { type: 'ObjectId', ref: 'ErMaker' },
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
      ErMaker: open,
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
    const REFUSED = 'You can still edit one row at a time from the list.';
    const saveRow = (list, recordIndex, row) => new EmbeddedDocumentUpdater(
      Client, { timezone, recordId: ALICE, recordIndex }, list, row, user,
    ).perform();
    const [partP, partQ, partR] = [
      { _id: 'p', owner: BOB }, { _id: 'q', owner: EVE }, { _id: 'r', owner: CAROL }];
    const asServed = (rows) => rows
      .map((row) => ({ ...row, ...([BOB, EVE].includes(row.owner) && { owner: null }) }));

    it.each([
      ['left as they are', [partP, partQ, partR], [BOB, EVE, CAROL]],
      ['all moved', [partR, partQ, partP], [CAROL, EVE, BOB]],
      ['a hidden one removed', [partQ, partR], [EVE, CAROL]],
      ['one removed and one added', [partQ, { owner: DAVE }, partR], [EVE, DAVE, CAROL]],
      ['one removed, one added and the others moved', [{}, partR, partP], [undefined, CAROL, BOB]],
      ['a copy of one added', [partP, partQ, partR, partP], [BOB, EVE, CAROL, null]],
      ['one given another key', [{ ...partP, owner: DAVE }, partQ], [DAVE, EVE]],
      ['all removed', [], []],
    ])('follows elements by their ids: %s', async (_name, sent, expected) => {
      expect.assertions(1);
      await setAlice({ parts: [partP, partQ, partR] });

      await save({ parts: asServed(sent) });

      expect((await storedAt('parts')).map(({ owner }) => owner)).toStrictEqual(expected);
    });

    it('saves every element edited at once when their ids come back', async () => {
      expect.assertions(1);
      const lines = [[LINE, BOB], [DAVE, EVE], [CAROL, CAROL]]
        .map(([_id, owner]) => ({ _id, owner, quantity: 1 }));
      await setAlice({ lines });

      await save({ lines: asServed(lines).map((line) => ({ ...line, quantity: 7 })) });

      expect((await storedAt('lines')).map(({ owner, quantity }) => [owner, quantity]))
        .toStrictEqual([[BOB, 7], [EVE, 7], [CAROL, 7]]);
    });

    it.each([
      ['with an id sent back without any', [partP, partQ], [{ owner: null }, { owner: DAVE }]],
      ['replaced by one without an id', [partP], [{ owner: null, note: 'n' }]],
      ['without an id beside one that has', [{ owner: BOB }, partQ], [{ owner: DAVE }, { _id: 'q', owner: null }]],
      ['sharing its id with another', [{ _id: 'p', owner: BOB }, { _id: 'p', owner: EVE }], [{ _id: 'p', owner: null }]],
    ])('refuses to lose the hidden key of an element %s', async (_name, parts, sent) => {
      expect.assertions(2);
      await setAlice({ parts });

      await expect(save({ parts: sent })).rejects.toMatchObject({
        status: 400, message: expect.stringContaining(REFUSED),
      });
      expect((await storedAt('parts')).map(({ owner }) => owner))
        .toStrictEqual(parts.map(({ owner }) => owner));
    });

    it.each([
      ['another key left empty', [{ _id: BOB, owner: EVE }], [{ _id: BOB, owner: null }]],
      ['one of two alike left without it', [{ _id: BOB, role: 'a' }, { _id: BOB, role: 'b' }], [{ _id: BOB, role: 'a' }, { role: 'b' }]],
    ])('refuses to lose a hidden key where an id is one: %s', async (_name, stored, sent) => {
      expect.assertions(1);
      const name = stored[0].owner ? 'seatings' : 'members';
      await setAlice({ [name]: stored });

      await expect(save({ [name]: sent })).rejects.toMatchObject({ status: 400 });
    });

    it.each([
      ['edited', [{ label: 'x', owner: null }, { label: 'b', owner: CAROL }, { label: 'c' }]],
      ['added', [{ label: 'a', owner: null }, { label: 'b', owner: CAROL }, { label: 'c' }, { label: 'n' }]],
      ['a hidden one removed', [{ label: 'b', owner: CAROL }, { label: 'c' }]],
      ['a visible one removed', [{ label: 'a', owner: null }, { label: 'c' }]],
      ['moved', [{ label: 'b', owner: CAROL }, { label: 'a', owner: null }, { label: 'c' }]],
      ['all removed', []],
      ['emptied', null],
    ])('refuses the save of a list holding a hidden key when no element has an id: %s', async (_name, sent) => {
      expect.assertions(2);
      const steps = [{ label: 'a', owner: BOB }, { label: 'b', owner: CAROL }, { label: 'c' }];
      await setAlice({ steps });

      await expect(save({ steps: sent })).rejects.toMatchObject({
        status: 400, message: expect.stringContaining(REFUSED),
      });
      expect(await storedAt('steps')).toStrictEqual(steps);
    });

    it('saves such a list left as it was served, whatever is sent for its empty fields', async () => {
      expect.assertions(2);
      const lines = [{ _id: LINE, quantity: 1, members: [{ owner: BOB }, { owner: CAROL }] }];
      const steps = [{ label: 'a', owner: BOB }, { label: 'a', owner: EVE }, { label: 'b' }];
      await setAlice({ lines, steps });

      await save({
        lines: [{ _id: LINE, quantity: 5, members: [{ owner: null }, { owner: CAROL }] }],
        steps: [{ label: 'a' }, { label: 'a', owner: null, group: null }, { owner: null, label: 'b' }],
      });

      expect((await storedAt('lines'))[0]).toMatchObject({ quantity: 5, members: lines[0].members });
      expect((await storedAt('steps')).map(({ owner = null }) => owner)).toStrictEqual([BOB, EVE, null]);
    });

    it('refuses such elements exchanged that only the id of what they hold tells apart', async () => {
      expect.assertions(2);
      const seats = [CAROL, DAVE].map((client, index) => ({
        role: 'a', client: { _id: client }, by: { owner: [BOB, EVE][index] },
      }));
      await setAlice({ seats });
      const [one, other] = seats.map(({ by, ...seat }) => ({ ...seat, by: { owner: null } }));

      await expect(save({ seats: [other, one] })).rejects.toMatchObject({ status: 400 });
      await save({ seats: [one, other] });

      expect((await storedAt('seats')).map(({ by }) => by.owner)).toStrictEqual([BOB, EVE]);
    });

    it.each([
      ['emptied', []], ['cleared', null], ['one element removed', [{ owner: null }]],
    ])('refuses such a list %s when nothing of its elements is served', async (_name, sent) => {
      expect.assertions(2);
      const steps = [{ owner: BOB }, { owner: EVE }];
      await setAlice({ steps });

      expect(await refusal({ steps: sent })).toContain(REFUSED);
      expect(await storedAt('steps')).toStrictEqual(steps);
    });

    it('keeps the keys of an unchanged list sent without its undeclared fields', async () => {
      expect.assertions(3);
      await setAlice({ steps: [{ label: 'a', owner: BOB }, { label: 'a', owner: EVE }] });
      await Client.collection.updateOne({ name: 'Alice' }, { $set: { 'steps.0.old': 'x' } });

      expect(await refusal({ steps: [{ label: 'a', owner: null }, { owner: null }] }))
        .toContain(REFUSED);
      expect(await refusal({ steps: [{ label: 'a', old: 'y' }, { label: 'a' }] }))
        .toContain(REFUSED);

      await save({ steps: [{ label: 'a', owner: null }, { label: 'a', owner: null }] });

      expect((await storedAt('steps')).map(({ owner }) => owner)).toStrictEqual([BOB, EVE]);
    });

    it('keeps the undeclared fields of an unchanged list sent without them', async () => {
      expect.assertions(2);
      const rows = [{ kind: 'Tied', tie: BOB, label: 'a' }, { kind: 'Noted', tie: 'text', label: 'z' }];
      await setAlice({ events: rows });
      const before = await storedAt('events');

      await save({ events: [{ kind: 'Tied', label: 'a' }, { kind: 'Noted', label: 'z' }] });

      expect(before[1]).toMatchObject({ tie: 'text' });
      expect(await storedAt('events')).toStrictEqual(before);
    });

    it('answers alike whatever key is sent beside a value not valid any more', async () => {
      expect.assertions(3);
      const sub = { extra: { code: 'abc' }, qty: 'old' };
      await Client.collection.updateOne({ name: 'Alice' }, { $set: { sub } });

      const [one, other] = [
        await refusal({ sub: { extra: { code: 'abc' }, qty: 'old' } }),
        await refusal({ sub: { extra: { code: 'nope' }, qty: 'old' } }),
      ];

      expect(one).toContain('is not valid');
      expect(one).toStrictEqual(other);
      expect(await storedAt('sub')).toStrictEqual(sub);
    });

    it('saves a value of any type as sent beside a hidden key', async () => {
      expect.assertions(1);
      await setAlice({ sub: { extra: { owner: BOB }, data: [1, 2] } });

      await save({ sub: { extra: { owner: null }, data: { a: 1 } } });

      expect(await storedAt('sub')).toStrictEqual({ extra: { owner: BOB }, data: { a: 1 } });
    });

    it('empties the rows of an object sent back as null', async () => {
      expect.assertions(1);
      const rows = [{ _id: BOB, owner: BOB, label: 'a' }, { _id: CAROL, owner: CAROL, label: 'b' }];
      await setAlice({ sub: { extra: { owner: BOB }, qty: 1, rows } });

      await save({ sub: null });

      expect(await storedAt('sub')).toStrictEqual({ extra: { owner: BOB } });
    });

    it('empties what is shown of a flattened object sent back as null', async () => {
      expect.assertions(1);
      const { _id } = await Flat.create({
        details: { owner: BOB, pals: [BOB, CAROL], note: 'n' },
        info: {
          _id: CAROL, kind: 'Linked', on: BOB, text: 't',
        },
      });
      const sent = { details: null, info: null };

      await new ResourceUpdater(Flat, { timezone, recordId: String(_id) }, sent, user).perform();

      expect(json(await Flat.findById(_id).select('-_id -__v').lean())).toStrictEqual({
        details: { owner: BOB, pals: [BOB], note: null },
        info: {
          _id: CAROL, kind: 'Linked', on: BOB, text: null,
        },
      });
    });

    it.each([
      ['sent back as null', { other: null }, { owner: BOB, deep: { owner: BOB }, roles: { boss: BOB } }],
      ['holding one sent back as null', { other: { owner: null, note: 'z', deep: null } },
        {
          owner: BOB, note: 'z', deep: { owner: BOB }, roles: { boss: BOB, peer: CAROL },
        }],
    ])('empties what is shown of an object %s, beside a flattened one', async (_name, sent, expected) => {
      expect.assertions(1);
      const held = { owner: BOB, note: 'n' };
      const { _id } = await Flat.create({
        other: { ...held, deep: held, roles: { boss: BOB, peer: CAROL } },
      });

      await new ResourceUpdater(Flat, { timezone, recordId: String(_id) }, sent, user).perform();

      expect(json(await Flat.findById(_id).lean()).other).toStrictEqual(expected);
    });

    it('saves a date and an id beside a flattened object', async () => {
      expect.assertions(1);
      const { _id } = await Flat.create({ details: { note: 'n' } });
      const sent = { made: new Date(0), maker: new mongoose.Types.ObjectId(CAROL) };

      await new ResourceUpdater(Flat, { timezone, recordId: String(_id) }, sent, user).perform();

      expect(json(await Flat.findById(_id).lean()))
        .toMatchObject({ made: '1970-01-01T00:00:00.000Z', maker: CAROL });
    });

    it('removes an entry of a map held under a number', async () => {
      expect.assertions(1);
      await setAlice({ years: { 2024: { roles: { boss: BOB, peer: CAROL, other: DAVE } } } });

      await save({ years: { 2024: { roles: { other: DAVE } } } });

      expect(await storedAt('years')).toStrictEqual({ 2024: { roles: { boss: BOB, other: DAVE } } });
    });

    it('saves a plain field of every row by its path', async () => {
      expect.assertions(1);
      await setAlice({ lines: [{ _id: LINE, owner: BOB, quantity: 1 }] });

      await save({ 'lines.$[].quantity': 5 });

      expect(await storedAt('lines')).toMatchObject([{ owner: BOB, quantity: 5 }]);
    });

    it.each([
      ['a key', 'halls', { a: { x: BOB } }, { 'halls.a.x': null }, { a: { x: BOB } }],
      ['a key of an object', 'desks', { a: { x: { owner: BOB } } }, { 'desks.a.x.owner': null }, { a: { x: { owner: BOB } } }],
      ['a whole object', 'desks', { a: { x: { owner: BOB, label: 'a' } } }, { 'desks.a.x': { label: 'z' } }, { a: { x: { owner: BOB, label: 'z' } } }],
      ['a nested object', 'desks', { a: { x: { meta: { owner: BOB } } } }, { 'desks.a.x.meta': {} }, { a: { x: { meta: { owner: BOB } } } }],
      ['a plain field', 'desks', { a: { x: { owner: BOB, label: 'a' } } }, { 'desks.a.x.label': 'z' }, { a: { x: { owner: BOB, label: 'z' } } }],
    ])('keeps the hidden keys of a map of maps when saving %s by its path', async (_name, field, stored, sent, expected) => {
      expect.assertions(1);
      await setAlice({ [field]: stored });

      await save(sent);

      expect(await storedAt(field)).toStrictEqual(expected);
    });

    it('saves a plain field of every row of a list of lists by its path', async () => {
      expect.assertions(2);
      await setAlice({ matrix: [[{ owner: BOB, label: 'a' }]] });

      await save({ 'matrix.$[].$[].label': 'z' });

      expect(await storedAt('matrix')).toStrictEqual([[{ owner: BOB, label: 'z' }]]);
      expect(await refusal({ 'matrix.$[].$[].owner': null })).toContain(REFUSED);
    });

    it('keeps the hidden keys of a list of lists saved by its places', async () => {
      expect.assertions(4);
      await setAlice({ matrix: [[{ owner: BOB, label: 'a' }]], grid: [[BOB]] });

      await save({ 'matrix.0.0.owner': null, 'matrix.0.0.label': 'b' });

      expect(await storedAt('matrix')).toStrictEqual([[{ owner: BOB, label: 'b' }]]);
      await expect(saveRow('grid', '0', { 0: null })).rejects.toMatchObject({ status: 400 });
      await expect(saveRow('matrix', '0', { 0: { label: 'c' } })).rejects.toMatchObject({ status: 400 });
      expect(await storedAt('grid')).toStrictEqual([[BOB]]);
    });

    it('keeps the hidden keys of a map held under a number, saved by its path', async () => {
      expect.assertions(1);
      await setAlice({ years: { 2024: { roles: { boss: BOB } } } });

      await save({ 'years.2024.roles': null });

      expect(await storedAt('years')).toStrictEqual({ 2024: { roles: { boss: BOB } } });
    });

    it('keeps the hidden keys of an object sent back as null', async () => {
      expect.assertions(2);
      await setAlice({ seats: [{ role: 'a', by: { owner: BOB } }], sub: { extra: { owner: EVE } } });

      await save({ seats: [{ role: 'a', by: null }], sub: null });

      expect((await storedAt('seats'))[0].by.owner).toBe(BOB);
      expect((await storedAt('sub')).extra.owner).toBe(EVE);
    });

    it.each([
      ['a subdocument', (key) => ({ sub: { pals: [key], qty: 'zz' } })],
      ['a list of a subdocument', (key) => ({ sub: { pals: [key, 'zz'] } })],
      ['a list of a subdocument sent by its path', (key) => ({ 'sub.pals': [key, 'zz'] })],
      ['a subdocument beside a field of the same name', (key) => ({ pals: [CAROL], sub: { pals: [key, 'zz'] } })],
      ['a map of lists', (key) => ({ teams: { red: [key, 'zz'] } })],
    ])('refuses a value alike whichever key is sent in %s', async (_name, sent) => {
      expect.assertions(2);
      await setAlice({ sub: { pals: [BOB] }, teams: { red: [BOB] } });

      const answer = await refusal(sent(BOB));

      expect(answer).toMatch(/The value of ".*" is not valid\.$/);
      expect(await refusal(sent(EVE))).toBe(answer);
    });

    it.each([
      ['a place', { 'friends.0': DAVE }], ['a place, emptied', { 'friends.0': null }],
      ['every place', { 'friends.$[]': DAVE }], ['every row', { 'steps.$[]': { label: 'x' } }],
      ['a single value for rows', { steps: { label: 'x' } }],
    ])('refuses to save over the hidden keys of a list by %s', async (_name, sent) => {
      expect.assertions(3);
      await setAlice({ friends: [BOB, CAROL], steps: [{ owner: BOB }, { owner: EVE }] });

      expect(await refusal(sent)).toContain(REFUSED);
      expect(await storedAt('friends')).toStrictEqual([BOB, CAROL]);
      expect((await storedAt('steps')).map(({ owner }) => owner)).toStrictEqual([BOB, EVE]);
    });

    it('keeps the hidden keys of a list saved as a single value', async () => {
      expect.assertions(2);
      await setAlice({ friends: [BOB, CAROL], teams: { red: [BOB, CAROL] } });

      await save({ friends: DAVE, teams: { red: DAVE } });

      expect(await storedAt('friends')).toStrictEqual([BOB, DAVE]);
      expect(await storedAt('teams')).toStrictEqual({ red: [BOB, DAVE] });
    });

    it('keeps the hidden key named by its path in a row', async () => {
      expect.assertions(1);
      await setAlice({ lines: [{ extra: { owner: BOB, code: 'x' } }] });

      await saveRow('lines', '0', { 'extra.owner': null, 'extra.code': 'y' });

      expect((await storedAt('lines'))[0].extra).toStrictEqual({ owner: BOB, code: 'y' });
    });

    it('keeps the hidden key and the kind of an object of a map not sent back', async () => {
      expect.assertions(1);
      await setAlice({ spots: { desk: { kind: 'Owned', label: 'a', target: BOB }, door: { kind: 'Owned', label: 'b', target: CAROL } } });

      await save({ spots: {} });

      expect(await storedAt('spots')).toStrictEqual({ desk: { kind: 'Owned', target: BOB } });
    });

    it('reads a scope at save time in the timezone of the user', async () => {
      expect.assertions(2);
      const params = { timezone: 'Pacific/Kiritimati', recordId: ALICE };
      const now = moment.tz(moment().format('YYYY-MM-DD'), params.timezone).hour(12);
      scopes.ErClient = { field: 'seen', operator: 'today', value: null };
      await Client.updateOne({ _id: BOB }, { seen: now.clone().startOf('day').add(1, 'minute') });
      await Client.updateOne({ _id: EVE }, { seen: now.clone().endOf('day').subtract(1, 'minute') });
      const lines = [{ _id: ALICE, owner: BOB }, { _id: CAROL, owner: EVE }];
      const cleared = lines.map((line) => ({ ...line, owner: null }));
      const owners = async () => (await storedAt('lines')).map(({ owner }) => owner);

      await setAlice({ lines, seen: now });
      await new ResourceUpdater(Client, params, { lines: cleared }, user).perform();

      expect(await owners()).toStrictEqual([null, null]);

      await setAlice({ lines, seen: now });
      await new EmbeddedDocumentUpdater(Client, { ...params, recordIndex: '0' }, 'lines', { owner: null }, user).perform();
      await new EmbeddedDocumentUpdater(Client, { ...params, recordIndex: '1' }, 'lines', { owner: null }, user).perform();

      expect(await owners()).toStrictEqual([null, null]);
    });

    it('explains the refusal of a unique index along a list without its hidden key', async () => {
      expect.assertions(2);
      await setAlice({ lines: [{ owner: BOB }] });
      await Client.updateOne({ _id: CAROL }, { lines: [{ owner: BOB }] });
      await Client.collection.createIndex({ 'lines.owner': 1, name: 1 }, { name: 'er_unique', unique: true });

      const answer = await refusal({ name: 'Carol' });
      await Client.collection.dropIndex('er_unique');

      expect(answer).toContain('is not valid');
      expect(answer).not.toContain(BOB);
    });

    it('refuses such a list alike whichever key is sent', async () => {
      expect.assertions(2);
      await setAlice({ steps: [{ label: 'a', owner: BOB }] });

      expect(await refusal({ steps: [{ label: 'x', owner: BOB }] })).toContain(REFUSED);
      expect(await refusal({ steps: [{ label: 'x', owner: EVE }] })).toContain(REFUSED);
    });

    it('saves any change of such a list when it holds no hidden key', async () => {
      expect.assertions(1);
      await setAlice({ steps: [{ label: 'a', owner: CAROL }, { label: 'b' }] });

      await save({ steps: [{ label: 'n' }, { label: 'x', owner: CAROL }] });

      expect(await storedAt('steps')).toStrictEqual([{ label: 'n' }, { label: 'x', owner: CAROL }]);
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
      ['a date', [new Date(0), new Date(1)]],
      ['a number and the text of it', [1, '1']],
    ])('follows the elements whose id is %s', async (_name, [first, second]) => {
      expect.assertions(1);
      await setAlice({ parts: [{ _id: first, owner: BOB }, { _id: second, owner: EVE }] });

      await save(json({ parts: [{ _id: second, owner: null }, { _id: first, owner: null }] }));

      expect((await storedAt('parts')).map(({ owner }) => owner)).toStrictEqual([EVE, BOB]);
    });

    it.each([
      ['an empty list', [], { boss: BOB }],
      ['a list of its entries', [['peer', DAVE]], { boss: BOB, peer: DAVE }],
    ])('keeps the hidden key of a map sent as %s', async (_name, roles, expected) => {
      expect.assertions(1);
      await setAlice({ roles: { boss: BOB, peer: CAROL } });

      await save({ roles });

      expect(await storedAt('roles')).toStrictEqual(expected);
    });

    it('removes an entry left out of a map, and one that holds a visible key alone', async () => {
      expect.assertions(2);
      await setAlice({
        roles: { boss: CAROL, peer: DAVE },
        spots: { desk: { kind: 'Owned', target: CAROL }, door: { kind: 'Owned', target: DAVE } },
      });

      await save({ roles: { peer: DAVE }, spots: { door: { kind: 'Owned', target: DAVE } } });

      expect(await storedAt('roles')).toStrictEqual({ peer: DAVE });
      expect(await storedAt('spots')).toStrictEqual({ door: { kind: 'Owned', target: DAVE } });
    });

    it('follows an element whose id, a number, is sent back as a text', async () => {
      expect.assertions(1);
      await setAlice({ parts: [{ _id: 7, owner: BOB }, { _id: 8, owner: EVE }] });

      await save({ parts: [{ _id: '8' }, { _id: '7' }] });

      expect((await storedAt('parts')).map(({ owner }) => owner)).toStrictEqual([EVE, BOB]);
    });

    it.each([
      ['a list', (row) => ({ events: [row] }), (row) => saveRow('events', '0', row), ({ events }) => events[0]],
      ['a map', (row) => ({ spots: { desk: row } }), (row) => save({ spots: { desk: row } }), ({ spots }) => spots.desk],
    ])('refuses another kind for an object of %s holding a hidden key', async (_name, holding, saveIt, read) => {
      expect.assertions(3);
      await setAlice(holding({ kind: 'Owned', label: 'a', target: BOB }));

      await saveIt({ kind: 'Owned', label: 'b', target: null });

      expect(read(json(await Client.findById(ALICE).lean())))
        .toStrictEqual({ kind: 'Owned', label: 'b', target: BOB });

      await expect(saveIt({ kind: 'Tagged', label: 'c' })).rejects.toMatchObject({
        status: 400, message: expect.stringContaining('you changed "kind"'),
      });
      expect(read(json(await Client.findById(ALICE).lean())))
        .toStrictEqual({ kind: 'Owned', label: 'b', target: BOB });
    });

    it('gives another kind to an object holding a visible key', async () => {
      expect.assertions(1);
      await setAlice({ events: [{ kind: 'Owned', label: 'a', target: CAROL }] });

      await saveRow('events', '0', { kind: 'Tagged', label: 'b', target: null });

      expect(await storedAt('events')).toStrictEqual([{ kind: 'Tagged', label: 'b', target: null }]);
    });

    it('refuses the kind of an object saved by itself when it holds a hidden key', async () => {
      expect.assertions(2);
      const flat = await Flat.create({ info: { kind: 'Linked', text: 'a', on: BOB } });
      const saveFlat = (values) => new ResourceUpdater(
        Flat, { timezone, recordId: String(flat._id) }, values, user,
      ).perform();

      await expect(saveFlat({ 'info.kind': 'Bare' })).rejects.toMatchObject({ status: 400 });
      expect(json(await Flat.findById(flat._id).lean()).info).toMatchObject({ kind: 'Linked', text: 'a', on: BOB });
    });

    it('saves the kind of an object by itself when it holds a visible key', async () => {
      expect.assertions(1);
      const flat = await Flat.create({ info: { kind: 'Linked', text: 'a', on: CAROL } });

      await new ResourceUpdater(
        Flat, { timezone, recordId: String(flat._id) }, { 'info.kind': 'Bare' }, user,
      ).perform();

      expect(json(await Flat.findById(flat._id).lean()).info).toMatchObject({ kind: 'Bare', text: 'a' });
    });

    it('changes the kind of an object for custom code that sends its hidden key back', async () => {
      expect.assertions(2);
      await setAlice({ spots: { desk: { kind: 'Owned', target: BOB } } });
      const saveAll = (values) => new ResourceUpdater(
        Client, { timezone, recordId: ALICE }, values, user, { redactRelatedRecords: false },
      ).perform();

      await expect(saveAll({ spots: { desk: { kind: 'Given' } } })).rejects.toMatchObject({ status: 400 });

      await saveAll({ spots: { desk: { kind: 'Given', target: BOB } } });

      expect(await storedAt('spots')).toStrictEqual({ desk: { kind: 'Given', target: BOB } });
    });

    it('keeps the hidden key of an object of no kind sent back with an empty one', async () => {
      expect.assertions(1);
      await setAlice({ events: [{ label: 'a', by: BOB }] });

      await saveRow('events', '0', { label: 'edited', kind: null, by: null });

      expect((await storedAt('events'))[0]).toMatchObject({ label: 'edited', by: BOB });
    });

    it('does not write a hidden key in the refusal of an element of a list', async () => {
      expect.assertions(2);
      await setAlice({ lines: [{ extra: { owner: BOB }, members: [{ owner: BOB }] }] });
      const update = (line) => new EmbeddedDocumentUpdater(
        Client, { timezone, recordId: ALICE, recordIndex: '0' }, 'lines', line, user,
      ).perform().catch(({ name, message }) => `${name}: ${message}`);

      expect(await update({ extra: { owner: null, code: { a: 1 } } }))
        .toBe('CastError: The value of "extra.code" is not valid.');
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
        events: [{ kind: 'Owned', target: null }, { kind: 'Scored', score: null }, { kind: 'Tagged', target: 'x' }],
      });

      expect(await storedAt('events')).toStrictEqual(events);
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

    it('explains the refusal of another field of an element alike whichever key is sent', async () => {
      expect.assertions(2);
      await setAlice({ groups: [{ pals: [BOB], label: 'a' }] });
      const refusalOf = (key) => saveRow('groups', '0', { pals: [key], label: { a: 1 } })
        .catch(({ message }) => message);

      expect(await refusalOf(BOB)).toBe('The value of "label" is not valid.');
      expect(await refusalOf(EVE)).toBe('The value of "label" is not valid.');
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
      ['one without a hidden key removed', [{ ...b, label: 'x' }, a, d], [{ ...b, label: 'x' }, a, d]],
      ['reordered', [d, c, b, a], [d, c, b, a]],
      ['one added', [{ label: 'new' }, ...steps], [{ label: 'new' }, ...steps]],
    ])('saves a list without ids %s', async (_name, sent, expected) => {
      expect.assertions(1);
      await setAlice({ steps });

      await saveAsCustom({ steps: sent });

      expect(await storedAt('steps')).toStrictEqual(expected);
    });

    it('tells a hidden key from another field of the same value', async () => {
      expect.assertions(2);
      await setAlice({ seats: [{ num: 1, qty: 1 }] });

      await saveAsCustom({ seats: [{ num: 1, qty: 3 }] });

      expect((await storedAt('seats'))[0]).toMatchObject({ num: 1, qty: 3 });
      await expect(saveAsCustom({ seats: [{ num: null, qty: 1 }] })).rejects.toThrow('hold data you cannot see');
    });

    it('reads the key of a record sent in place of it', async () => {
      expect.assertions(1);
      await setAlice({ steps: [{ owner: BOB, label: 'a' }] });

      await saveAsCustom({ steps: [{ owner: { _id: BOB, name: 'Bob' }, label: 'x' }] });

      expect(await storedAt('steps')).toStrictEqual([{ owner: BOB, label: 'x' }]);
    });

    it('names the value refused beside a list sent as documents', async () => {
      expect.assertions(2);
      await setAlice({ lines: [{ _id: BOB, owner: BOB, quantity: 1 }] });
      const { lines } = await Client.findById(ALICE);

      const error = await saveAsCustom({ age: 5, lines }).catch((cause) => cause);

      expect(error.name).toBe('ValidationError');
      expect(error.message).toContain('age');
    });

    it('puts no key of one row in the list of another moved in its place', async () => {
      expect.assertions(1);
      await setAlice({ groups: [{ pals: [BOB] }, { pals: [CAROL] }] });

      await saveAsCustom({ groups: [{ pals: [CAROL, DAVE] }, { pals: [BOB, DAVE] }] });

      expect(await storedAt('groups')).toStrictEqual([{ pals: [CAROL, DAVE] }, { pals: [BOB, DAVE] }]);
    });

    it('saves the elements whose ids are hidden keys when each came back', async () => {
      expect.assertions(1);
      await setAlice({ members: [{ _id: BOB, role: 'a' }, { _id: EVE, role: 'b' }, { _id: CAROL, role: 'c' }] });
      const sent = [{ _id: EVE, role: 'x' }, { _id: BOB, role: 'a' }, { role: 'new' }];

      await saveAsCustom({ members: sent });

      expect((await storedAt('members')).map(({ role }) => role)).toStrictEqual(['x', 'a', 'new']);
    });

    it.each([
      ['an object', 'sub.extra', { extra: { owner: BOB, code: 'a' } }, { owner: null, code: 'b' }, { extra: { owner: BOB, code: 'b' } }],
      ['a key', 'sub.extra.owner', { extra: { owner: BOB, code: 'a' } }, null, { extra: { owner: BOB, code: 'a' } }],
    ])('keeps the hidden key of %s named by its path', async (_name, name, sub, sent, expected) => {
      expect.assertions(2);
      await setAlice({ sub });
      await save({ [name]: sent });

      expect(await storedAt('sub')).toStrictEqual(expected);

      await setAlice({ sub });
      await saveAsCustom({ [name]: sent });

      expect(await storedAt('sub')).toStrictEqual(expected);
    });

    it('keeps the hidden keys of a list named by its path', async () => {
      expect.assertions(1);
      await setAlice({ groups: [{ pals: [BOB, CAROL] }] });

      await saveAsCustom({ 'groups.0.pals': [BOB, DAVE] });
      await save({ 'groups.0.pals': [CAROL] });

      expect(await storedAt('groups')).toStrictEqual([{ pals: [BOB, CAROL] }]);
    });

    it('saves a list of lists unchanged', async () => {
      expect.assertions(1);
      const grid = [[BOB, CAROL], [EVE], [CAROL]];
      await setAlice({ grid });

      await saveAsCustom({ grid });

      expect(await storedAt('grid')).toStrictEqual(grid);
    });

    it.each([
      ['a key left empty', steps, [{ ...a, owner: null }, b, c, d]],
      ['a key left empty where another row holds it', [a, { ...a, label: 'x' }], [{ ...a, owner: null }, { ...a, label: 'x' }]],
      ['a hidden key removed', steps, [b, c, d]],
      ['every row removed', steps, []],
    ])('refuses a list with %s', async (_name, stored, sent) => {
      expect.assertions(2);
      await setAlice({ steps: stored });

      await expect(saveAsCustom({ steps: sent })).rejects.toMatchObject({ status: 400 });
      expect(await storedAt('steps')).toStrictEqual(stored);
    });

    it('drops the visible key it leaves out of an object', async () => {
      expect.assertions(1);
      await setAlice({ sub: { extra: { owner: CAROL }, qty: 1 } });

      await saveAsCustom({ sub: { qty: 2 } });

      expect(await storedAt('sub')).toStrictEqual({ qty: 2 });
    });

    it('saves one place of a list of keys', async () => {
      expect.assertions(1);
      await setAlice({ friends: [BOB, CAROL] });

      await saveAsCustom({ 'friends.1': DAVE });

      expect(await storedAt('friends')).toStrictEqual([BOB, DAVE]);
    });

    it('refuses to empty a hidden key in one of two edited lists', async () => {
      expect.assertions(2);
      const groups = [{ pals: [BOB, CAROL] }, { pals: [EVE] }];
      await setAlice({ groups });

      await expect(saveAsCustom({ groups: [{ pals: [CAROL] }, { pals: [EVE, DAVE] }] }))
        .rejects.toMatchObject({ status: 400 });
      expect(await storedAt('groups')).toStrictEqual(groups);
    });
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

    it('hides a key of another collection that a kind declares in place of that of the base', async () => {
      expect.assertions(5);
      await mongoose.model('ErMaker').create([{ _id: EVE, open: false }, { _id: DAVE, open: true }]);
      const cars = mongoose.model('ErCar');
      const served = async () => json((await new ResourcesGetter(
        Base, null, { timezone, page: { number: 1, size: 15 } }, user,
      ).perform())[0][0]);

      await cars.updateOne({ _id: LINE }, { made: EVE });

      expect(await countCars('made', 'equal', EVE)).toBe(0);
      expect(await countCars('made', 'present', null)).toBe(0);
      expect((await served()).made ?? null).toBeNull();

      await cars.updateOne({ _id: LINE }, { made: DAVE });

      expect(await countCars('made', 'equal', DAVE)).toBe(1);

      scopes = { ErMaker: scopes.ErMaker };
      await cars.updateOne({ _id: LINE }, { made: EVE });

      expect(await countCars('made', 'equal', EVE)).toBe(0);
    });

    it('hides the keys held by a related record of the collection that a kind declares', async () => {
      expect.assertions(2);
      scopes = { ErMaker: scopes.ErMaker, ErClient: scopes.ErClient };
      Base.schema.path('made').options.ref = 'ErTag';
      await mongoose.model('ErMaker').create({
        _id: DAVE, open: true, boss: BOB, meta: { boss: BOB },
      });
      await mongoose.model('ErCar').updateOne({ _id: LINE }, { made: DAVE });
      const car = await mongoose.model('ErCar').findById(LINE).populate('made');

      const [copy] = await redactCopies(Base, [car], user, { timezone });

      expect(json(copy.made)).toMatchObject({ _id: DAVE, open: true });
      expect(JSON.stringify(copy)).not.toContain(BOB);
    });

    it('hides them too when that collection is not one of the project', async () => {
      expect.assertions(1);
      const { ErMaker: schema, ...others } = Interface.Schemas.schemas;
      Interface.Schemas.schemas = others;
      scopes = { ErClient: scopes.ErClient };
      Base.schema.path('made').options.ref = 'ErClient';
      await mongoose.model('ErMaker').create({ _id: DAVE, open: true, meta: { owner: BOB } });
      await mongoose.model('ErCar').updateOne({ _id: LINE }, { made: DAVE });
      const car = await mongoose.model('ErCar').findById(LINE).populate('made');

      const [copy] = await redactCopies(Base, [car], user, { timezone });
      Interface.Schemas.schemas.ErMaker = schema;

      expect(JSON.stringify(copy)).not.toContain(BOB);
    });

    it('serves the plain value that a record of no kind holds there', async () => {
      expect.assertions(1);
      const [{ _id }] = await Base.create([{ word: 'plain', tag: CAROL }]);
      const served = await new ResourceGetter(Base, { recordId: _id, timezone }, user).perform();

      expect(json(served)).toMatchObject({ word: 'plain', tag: CAROL });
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

    it.each(['words', 'any'])('does not search on the texts a kind holds as keys in %s', async (field) => {
      expect.assertions(3);
      await mongoose.model('ErCar').updateOne({ _id: LINE }, { word: 'xyz', [field]: 'abc' });

      expect(await read({ search: 'ab' })).toBe(0);
      expect(await read({ search: 'xy' })).toBe(0);

      scopes = {};

      expect(await read({ search: 'ab' })).toBe(1);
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

    it.each(['equal', 'starts_with'])('matches no row by a hidden key that a map holds as a text, on %s', async (operator) => {
      expect.assertions(2);
      await Client.collection.updateOne({ name: 'Alice' }, {
        $set: { spots: { desk: { kind: 'Owned', target: BOB } } },
      });

      expect(await count('spots:desk.target', operator, BOB)).toBe(0);
      expect(await count('spots:desk.target', operator, EVE)).toBe(0);
    });

    it.each(['blank', 'equal'])('finds the rows without a list of keys, on %s', async (operator) => {
      expect.assertions(1);
      await Client.updateMany({ name: { $in: ['Alice', 'Dave'] } }, { $unset: { friends: 1 } });
      await Client.updateOne({ _id: CAROL }, { friends: [DAVE] });

      expect(await count('friends', operator, null)).toBe(2);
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

    it('does not search on the keys that a kind of object lists in place of a text', async () => {
      expect.assertions(2);
      const found = (search) => new ResourcesGetter(Client, null, {
        timezone, search, searchExtended: '1',
      }, user).count();
      await setAlice({ notes: [{ kind: 'Linked', words: ['abc'] }] });

      expect(await found('ab')).toBe(0);

      scopes = {};

      expect(await found('ab')).toBe(1);
    });

    it('keeps every client in scope when filtering out a key no list of lists holds', async () => {
      expect.assertions(1);
      await setAlice({ matrix: [[{ owner: CAROL }]] });

      expect(await count('matrix:owner', 'not_equal', DAVE)).toBe(3);
    });

    it('finds a record whose id is an object holding a key', async () => {
      expect.assertions(1);
      const Seat = mongoose.model('ErSeat');
      const recordId = { rank: 1, code: 'abc' };
      await Seat.create({ _id: recordId });

      const found = await new ResourceGetter(Seat, { recordId, timezone }, user).perform();

      expect(json(found)._id).toStrictEqual(recordId);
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

  describe('when a hidden record is shown between the reading and the save', () => {
    const show = () => Client.updateOne({ _id: BOB }, { country: 'FR' });

    it.each([
      ['an object', 'sub', { extra: { owner: BOB }, qty: 1 }, { extra: {}, qty: 2 }, { extra: { owner: BOB }, qty: 2 }],
      ['a map', 'spots', { desk: { kind: 'Owned', target: BOB } }, { desk: { kind: 'Owned', label: 'b' } }, { desk: { kind: 'Owned', target: BOB, label: 'b' } }],
      ['a list with ids', 'parts', [{ _id: 'p', owner: BOB }, { _id: 'q', owner: CAROL }], [{ _id: 'q', owner: DAVE }, { _id: 'p' }], [{ _id: 'q', owner: DAVE }, { _id: 'p', owner: BOB }]],
    ])('keeps the key left out of %s and empties one sent empty', async (_name, field, stored, sent, expected) => {
      expect.assertions(2);
      await setAlice({ [field]: stored });
      await show();

      await save({ [field]: sent });

      expect(await storedAt(field)).toStrictEqual(expected);

      await save({ [field]: JSON.parse(JSON.stringify(expected).replaceAll(JSON.stringify(BOB), 'null')) });

      expect(JSON.stringify(await storedAt(field))).not.toContain(BOB);
    });

    it('keeps the key left out of an element saved by itself', async () => {
      expect.assertions(1);
      await setAlice({ lines: [{ _id: LINE, extra: { owner: BOB }, quantity: 1 }] });
      await show();

      await new EmbeddedDocumentUpdater(
        Client, { timezone, recordId: ALICE, recordIndex: '0' }, 'lines', { extra: {}, quantity: 2 }, user,
      ).perform();

      expect((await storedAt('lines'))[0]).toMatchObject({ extra: { owner: BOB }, quantity: 2 });
    });

    it('keeps the key of an object left out whole', async () => {
      expect.assertions(1);
      await setAlice({ sub: { extra: { owner: BOB }, qty: 1 } });
      await show();

      await save({ sub: { qty: 2 } });

      expect(await storedAt('sub')).toStrictEqual({ extra: { owner: BOB }, qty: 2 });
    });

    it.each([
      ['a key replaced beside a row that has none', 'groups', [{ pals: [], rows: [{ owner: CAROL, label: 'a' }, { label: 'b' }] }], [{ pals: [], rows: [{ owner: DAVE, label: 'a' }, { label: 'b' }] }]],
      ['a row removed beside one that has none', 'groups', [{ pals: [], rows: [{ owner: CAROL, label: 'a' }, { label: 'b' }] }], [{ pals: [], rows: [{ label: 'b' }] }]],
      ['a whole row removed', 'groups', [{ pals: [], rows: [{ owner: CAROL }] }, { pals: [], rows: [{ label: 'b' }] }], [{ pals: [], rows: [{ label: 'b' }] }]],
      ['another kind given', 'events', [{ kind: 'Owned', label: 'x', target: CAROL }], [{ kind: 'Noted', label: 'x' }]],
      ['a row edited beside a key replaced', 'steps', [{ label: 'a', owner: CAROL }, { label: 'b' }], [{ label: 'a', owner: DAVE }, { label: 'z' }]],
      ['a row removed and another edited', 'steps', [{ label: 'a', owner: CAROL }, { label: 'b' }], [{ label: 'z' }]],
    ])('saves %s for a user who was served each key', async (_name, field, stored, sent) => {
      expect.assertions(1);
      await setAlice({ [field]: stored });

      await save({ [field]: sent });

      expect(await storedAt(field)).toStrictEqual(sent);
    });

    it('saves the rows without ids of a user who was served each key', async () => {
      expect.assertions(2);
      await setAlice({ steps: [{ label: 'a', owner: CAROL }, { label: 'b' }] });

      await save({ steps: [{ label: 'z', owner: CAROL }, { label: 'b' }, { label: 'n' }] });

      expect((await storedAt('steps')).map(({ owner }) => owner)).toStrictEqual([CAROL, undefined, undefined]);

      await save({ steps: [{ label: 'b' }, { label: 'n' }] });

      expect((await storedAt('steps')).map(({ label }) => label)).toStrictEqual(['b', 'n']);
    });
  });

  describe('when sorting', () => {
    const namesSortedBy = async (sort) => {
      const [records] = await new ResourcesGetter(
        Client, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform();
      return records.map(({ name }) => name);
    };

    it.each([['details@@@owner', [CAROL, DAVE]], ['-details@@@owner', [DAVE, CAROL]]])('sorts on a flattened relation: %s', async (sort, expected) => {
      expect.assertions(1);
      await Flat.create([{ details: { owner: sort[0] === '-' ? CAROL : DAVE } },
        { details: { owner: sort[0] === '-' ? DAVE : CAROL } }]);

      const [records] = await new ResourcesGetter(
        Flat, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform();

      expect(records.map(({ details }) => String(details.owner._id ?? details.owner)))
        .toStrictEqual(expected);
    });

    it.each(['roles', 'roles.boss'])('leaves out a sort on a map of keys: %s', async (field) => {
      expect.assertions(1);
      await Client.updateOne({ _id: ALICE }, { roles: { boss: EVE } });
      await Client.updateOne({ _id: CAROL }, { roles: { boss: BOB } });

      expect(await namesSortedBy(field)).toStrictEqual(await namesSortedBy(`-${field}`));
    });

    it('leaves out a sort on a flattened map of keys', async () => {
      expect.assertions(1);
      await Flat.create([BOB, EVE].map((boss) => ({ details: { bosses: { boss } } })));
      const sorted = async (sort) => json((await new ResourcesGetter(
        Flat, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform())[0].map(({ _id }) => _id));

      expect(await sorted('details@@@bosses')).toStrictEqual(await sorted('-details@@@bosses'));
    });

    it('leaves out a sort on a key, or on what holds one, of a collection with a scope', async () => {
      expect.assertions(6);
      const unsorted = await namesSortedBy();
      await Client.updateOne({ _id: CAROL }, { 'meta.owner': BOB, 'sub.extra.owner': BOB });

      expect(await namesSortedBy('-meta')).toStrictEqual(unsorted);
      expect(await namesSortedBy('-sub')).toStrictEqual(unsorted);
      expect(await namesSortedBy('-meta.owner')).toStrictEqual(unsorted);

      const { options } = Client.schema.path('friends');
      options.ref = 'ErClient';
      await Client.updateOne({ _id: CAROL }, { friends: [BOB] });

      expect(await namesSortedBy('-friends')).toStrictEqual(unsorted);

      delete options.ref;

      scopes = { ErClient: null };
      jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords').mockResolvedValue(false);

      expect((await namesSortedBy('-meta'))[0]).toBe('Carol');
      expect((await namesSortedBy('-sub'))[0]).toBe('Carol');
    });

    it('sorts on a relation itself, as without a scope', async () => {
      expect.assertions(3);
      await Order.create([{ buyer: CAROL }, { buyer: ALICE }, { buyer: DAVE }]);
      const buyersSortedBy = async (sort) => (await new ResourcesGetter(
        Order, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform())[0].map(({ buyer }) => String(buyer?._id ?? buyer));
      const sorted = await buyersSortedBy('buyer.name');

      expect(sorted).toStrictEqual([ALICE, CAROL, DAVE]);
      expect(await buyersSortedBy('-buyer.name')).toStrictEqual([...sorted].reverse());
      expect(await buyersSortedBy('-buyer')).toStrictEqual([...sorted].reverse());
    });

    it('sorts on the other fields, and leaves out a sort on such an object in a relation', async () => {
      expect.assertions(3);
      await setAlice({ friends: [CAROL, DAVE] });
      await Client.updateOne({ _id: DAVE }, { sub: { extra: { owner: BOB } } });
      const related = async (sort) => (await new HasManyGetter(Client, Client, null, {
        recordId: ALICE, associationName: 'friends', timezone, sort,
      }, user).perform())[0].map(({ name }) => name);

      expect((await namesSortedBy('-name'))[0]).toBe('Dave');
      expect(await related('-name')).toStrictEqual(['Dave', 'Carol']);
      expect(await related('-sub')).toStrictEqual(await related());
    });
  });

  describe('when a chart is computed from keys', () => {
    const refused = { status: 400, message: expect.stringContaining('This chart cannot be shown') };
    const chart = (Getter, params) => new Getter(
      Client, {
        timezone, aggregator: 'Sum', timeRange: 'Year', ...params,
      }, { Mongoose: mongoose, connections: { mongoose } }, user,
    ).perform();

    it.each([
      ['a pie', PieStatGetter, { groupByFieldName: 'name', aggregateFieldName: 'numbers' }],
      ['a value', ValueStatGetter, { aggregateFieldName: 'numbers' }],
      ['a line', LineStatGetter, { groupByFieldName: 'seen', aggregateFieldName: 'numbers' }],
      ['a line of days', LineStatGetter, { groupByFieldName: 'days' }],
      ['a pie named through a variable', PieStatGetter, { groupByFieldName: 'name', aggregateFieldName: '$ROOT.numbers' }],
      ['a value named through a variable', ValueStatGetter, { aggregateFieldName: '$CURRENT.numbers' }],
      ['a line named through a variable', LineStatGetter, { groupByFieldName: 'seen', aggregateFieldName: '$ROOT.numbers' }],
    ])('refuses %s adding up or grouping by those of a collection with a scope', async (_name, Getter, params) => {
      expect.assertions(1);
      await expect(chart(Getter, params)).rejects.toMatchObject(refused);
    });

    it('adds up a field named through a variable when no key is hidden there', async () => {
      expect.assertions(2);
      await setAlice({ age: 30 });
      const params = { aggregateFieldName: '$ROOT.age' };

      expect((await chart(ValueStatGetter, params)).value.countCurrent).toBe(30);
      expect((await chart(ValueStatGetter, { aggregateFieldName: '$CURRENT.age' })).value.countCurrent).toBe(30);
    });

    it('refuses a pie of a part of keys, or adding up the keys of related records', async () => {
      expect.assertions(3);
      await Order.create({ buyer: ALICE });
      await setAlice({ pairs: [{ a: 1 }] });

      await expect(slices('buyer:pairs.a')).rejects.toMatchObject(refused);

      delete scopes.ErClient;

      await expect(slices('buyer:name', { aggregator: 'Sum', aggregateFieldName: 'buyer.numbers' }))
        .rejects.toMatchObject(refused);
      expect(await slices('buyer:name', { aggregator: 'Sum', aggregateFieldName: 'buyer.age' })).toHaveLength(1);
    });

    it('adds up plain values, and keys no scope applies to', async () => {
      expect.assertions(2);
      await setAlice({ age: 30, seen: new Date(0) });

      expect((await chart(ValueStatGetter, { aggregateFieldName: 'age' })).value.countCurrent).toBe(30);

      jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords').mockResolvedValue(false);

      expect(await chart(ValueStatGetter, { aggregateFieldName: 'numbers' })).toBeDefined();
    });
  });

  it('serves the related records of a relation without the hidden keys of their maps', async () => {
    expect.assertions(1);
    await setAlice({ roles: { boss: BOB, peer: CAROL } });
    await Client.updateOne({ _id: DAVE }, { friends: [ALICE] });

    const [[alice]] = await new HasManyGetter(
      Client, Client, null, { recordId: DAVE, associationName: 'friends', timezone }, user,
    ).perform();

    expect(json(alice.roles)).toStrictEqual({ peer: expect.objectContaining({ name: 'Carol' }) });
  });

  describe('when a kind declares as keys the list others hold as texts', () => {
    it.each([
      ['texts', { labels: ['plain', 'text'] }, ['plain', 'text']],
      ['keys', { __t: 'ErCar', labels: ['abc', 'xyz'] }, ['xyz']],
    ])('serves %s', async (_name, record, expected) => {
      expect.assertions(1);
      const { insertedId } = await Base.collection.insertOne(record);

      const [rows] = await new ResourcesGetter(
        Base, null, { timezone, page: { number: 1, size: 15 } }, user,
      ).perform();

      const served = json(rows).find(({ _id }) => _id === String(insertedId));

      expect(served.labels).toStrictEqual(expected);
    });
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
  });

  it.each([
    ['an object read without its kind', { events: [{ target: BOB }] }, { events: [{}] }],
    ['a map declaring the reference itself', { roles: { boss: BOB, peer: CAROL } },
      { roles: { peer: CAROL } }],
    ['a list of lists', { grid: [[BOB, CAROL], [BOB]] }, { grid: [[CAROL], []] }],
    ['a map of lists', { teams: { red: [BOB, CAROL] } }, { teams: { red: [CAROL] } }],
    ['an object of an unknown kind, where it leaves the visible one', { events: [{ kind: 'Removed', target: BOB }, { kind: 'Removed', target: CAROL }] },
      { events: [{ kind: 'Removed' }, { kind: 'Removed', target: CAROL }] }],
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

    expect(json(served.events)).toStrictEqual([{ kind: 'Removed' }]);
  });

  it('leaves out a hidden key of an object whose kind is no longer declared', async () => {
    expect.assertions(1);
    await Client.collection.updateOne({ name: 'Alice' }, {
      $set: { events: [{ kind: 'Removed', target: new mongoose.Types.ObjectId(BOB) }] },
    });

    const [[alice]] = await new ResourcesGetter(Client, null, {
      timezone, fields: { ErClient: '_id,name,events' }, page: { number: 1, size: 15 }, sort: 'name',
    }, user).perform();

    expect(json(alice.events)).toStrictEqual([{ kind: 'Removed' }]);
  });
});
