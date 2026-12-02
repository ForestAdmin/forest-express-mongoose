// The customer's mongoose is not ours, so an ObjectId is recognised by its BSON type. A JSON
// object can carry that type too, but never a method.
function isObjectId(value) {
  return ['ObjectId', 'ObjectID'].includes(value?._bsontype)
    && typeof value.toHexString === 'function';
}

module.exports = { isObjectId };
