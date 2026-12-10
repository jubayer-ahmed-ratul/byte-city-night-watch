const mongoose = require('mongoose');

const CACHE_KEY = '__nightWatchMongooseCache';

if (!globalThis[CACHE_KEY]) {
  globalThis[CACHE_KEY] = { conn: null, promise: null };
}

const cache = globalThis[CACHE_KEY];

/**
 * Connect to MongoDB using a globalThis cache so warm serverless invocations
 * reuse the existing Mongoose connection without exhausting connection pools.
 */
async function connectDB() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is missing');
  }

  if (cache.conn && mongoose.connection.readyState === 1) {
    return cache.conn;
  }

  if (!cache.promise) {
    cache.promise = mongoose
      .connect(uri, {
        bufferCommands: false,
        maxPoolSize: 10,
      })
      .then((mongooseInstance) => mongooseInstance)
      .catch((err) => {
        cache.promise = null;
        throw err;
      });
  }

  cache.conn = await cache.promise;
  return cache.conn;
}

module.exports = { connectDB };
