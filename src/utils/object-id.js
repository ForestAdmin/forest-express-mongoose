// The customer's mongoose is not ours, so an ObjectId is recognised by its BSON type.
function isObjectId(value) {
  return ['ObjectId', 'ObjectID'].includes(value?._bsontype);
}

module.exports = { isObjectId };
