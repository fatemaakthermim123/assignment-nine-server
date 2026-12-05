

import express from 'express';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import 'dotenv/config';
import Stripe from 'stripe';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const app = express();
const port = process.env.PORT || 5000;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

app.use(cors());

const encodedUser = encodeURIComponent(process.env.DB_USER || '');
const encodedPassword = encodeURIComponent(process.env.DB_PASSWORD || '');
const mongoUri =
  process.env.MONGODB_URI ||
  `mongodb://${encodedUser}:${encodedPassword}@ac-5kw2r72-shard-00-00.jcqlfsz.mongodb.net:27017,ac-5kw2r72-shard-00-01.jcqlfsz.mongodb.net:27017,ac-5kw2r72-shard-00-02.jcqlfsz.mongodb.net:27017/?ssl=true&replicaSet=atlas-rkhmko-shard-0&authSource=admin`;

const globalForMongo = globalThis;

function getMongoClient() {
  if (!globalForMongo._expressMongoClient) {
    globalForMongo._expressMongoClient = new MongoClient(mongoUri, {
      maxPoolSize: 10,
      minPoolSize: 1,
      serverSelectionTimeoutMS: 15000,
      socketTimeoutMS: 45000,
      connectTimeoutMS: 15000,
    });
  }
  return globalForMongo._expressMongoClient;
}

export async function connectToMongoDB() {
  const client = getMongoClient();

  if (!globalForMongo._expressMongoConnectPromise) {
    globalForMongo._expressMongoConnectPromise = client
      .connect()
      .then(() => {
        console.log('You successfully connected to MongoDB!');
        return client;
      })
      .catch((err) => {
        globalForMongo._expressMongoConnectPromise = null;
        console.error('MongoDB connection error:', err);
        throw err;
      });
  }

  return globalForMongo._expressMongoConnectPromise;
}

const client = getMongoClient();
const database = client.db('wedplan');
const users = database.collection('user');
const services = database.collection('services');
const bookings = database.collection('bookings');
const transactionsCollection = database.collection('transactions');

// প্রতিটি রিকোয়েস্টের আগে কানেকশন নিশ্চিত করা
app.use(async (req, res, next) => {
  try {
    await connectToMongoDB();
    next();
  } catch (error) {
    res.status(503).send({ message: 'Database connection unavailable' });
  }
});

// Stripe webhook: এই রুট অবশ্যই express.json()-এর আগে থাকতে হবে, কারণ সাইন যাচাইয়ের জন্য raw body লাগে
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch (error) {
    console.error('Webhook signature verification failed:', error.message);
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

      if (session.payment_status === 'paid' && session.metadata?.vendorId) {
        // একই ইভেন্ট দুইবার এলে দ্বিতীয়বার কিছু হবে না
        const exists = await transactionsCollection.findOne({ stripeSessionId: session.id });

        if (!exists) {
          await transactionsCollection.insertOne({
            vendorId: session.metadata.vendorId,
            plan: 'premium',
            amount: session.amount_total / 100,
            currency: session.currency,
            stripeSessionId: session.id,
            stripeSubscriptionId: session.subscription || null,
            status: 'paid',
            createdAt: new Date(),
          });

          // Premium ৩০ দিনের জন্য
          const expiresAt = new Date();
          expiresAt.setDate(expiresAt.getDate() + 30);

          await users.updateOne(
            { _id: new ObjectId(session.metadata.vendorId) },
            { $set: { subscriptionPlan: 'premium', subscriptionExpiresAt: expiresAt } },
          );
        }
      }
    }

    res.send({ received: true });
  } catch (error) {
    console.error('Webhook handling failed:', error.message);
    res.status(500).send({ message: 'Webhook handling failed' });
  }
});

app.use(express.json());

// সার্চে ঢোকানো বিশেষ চিহ্নকে সাধারণ অক্ষর বানায়
const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// সার্ভিসের সাথে ভেন্ডরের নাম ও ছবি জুড়ে দেওয়ার ধাপ (Browse ও Details দুই জায়গায় লাগে)
const vendorStages = [
  {
    $lookup: {
      from: 'user',
      localField: 'vendorEmail',
      foreignField: 'email',
      as: 'vendor',
    },
  },
  {
    $addFields: {
      vendorName: { $arrayElemAt: ['$vendor.name', 0] },
      vendorImage: { $arrayElemAt: ['$vendor.image', 0] },
    },
  },
  { $project: { vendor: 0 } },
];

// ভেন্ডরের Premium এখনো চালু আছে কি না: প্ল্যান premium আর মেয়াদ শেষ হয়নি
const isPremiumActive = (user) =>
  user.subscriptionPlan === 'premium' &&
  Boolean(user.subscriptionExpiresAt) &&
  new Date(user.subscriptionExpiresAt) > new Date();


// ---------- middleware ----------

// Better Auth-এর পাবলিক চাবি, যা দিয়ে টোকেনের সাইন যাচাই হয়
const JWKS = createRemoteJWKSet(
  new URL(`${process.env.CLIENT_URL}/api/auth/jwks`),
);

// JWT যাচাই: সাইন ঠিক থাকলে টোকেন থেকে শুধু id নিয়ে ডাটাবেজ থেকে ইউজার আনা হয়
const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.split(' ')[1];

    if (!token || token === 'undefined') {
      return res.status(401).send({ message: 'Unauthorized' });
    }

    const { payload } = await jwtVerify(token, JWKS);

    const userId = payload.sub ?? payload.id;
    if (!userId || !ObjectId.isValid(userId)) {
      return res.status(401).send({ message: 'Unauthorized' });
    }

    // role আর banned টোকেন থেকে নয়, ডাটাবেজ থেকে নেওয়া হয়
    const user = await users.findOne({ _id: new ObjectId(userId) });
    if (!user) {
      return res.status(401).send({ message: 'Unauthorized' });
    }

    // ব্লক করা ইউজার কোনো প্রাইভেট API ব্যবহার করতে পারবে না
    if (user.banned) {
      return res.status(403).send({ message: 'Your account is blocked' });
    }

    req.user = user;
    next();
  } catch (error) {
    console.error('JWT verify failed:', error.message);
    res.status(401).send({ message: 'Unauthorized' });
  }
};

// নিচের তিনটা সবসময় verifyToken-এর পরে বসাতে হবে
const verifyAdmin = (req, res, next) => {
  if (req.user.role !== 'admin') {
    return res.status(403).send({ message: 'Forbidden' });
  }
  next();
};

const verifyVendor = (req, res, next) => {
  if (req.user.role !== 'vendor') {
    return res.status(403).send({ message: 'Forbidden' });
  }
  next();
};

const verifyCustomer = (req, res, next) => {
  // role না থাকলে customer ধরা হয়
  const role = req.user.role || 'customer';
  if (role !== 'customer') {
    return res.status(403).send({ message: 'Forbidden' });
  }
  next();
};

// সার্ভিসের ডাটা সার্ভারে যাচাই: ঠিক থাকলে null, ভুল থাকলে মেসেজ
const getServiceError = (data, needImages) => {
  const { serviceName, category, description, price, location, images } = data;

  if (!serviceName || !String(serviceName).trim()) return 'Service name is required';
  if (!category || !String(category).trim()) return 'Category is required';
  if (!description || !String(description).trim()) return 'Description is required';
  if (!location || !String(location).trim()) return 'Location is required';
  if (!Number.isFinite(Number(price)) || Number(price) <= 0) {
    return 'Price must be a number greater than 0';
  }
  if (needImages && (!Array.isArray(images) || images.length === 0)) {
    return 'At least one image is required';
  }
  return null;
};


app.get('/', (req, res) => {
  res.send('Hello World!');
});


// users related apis: শুধু অ্যাডমিন
app.get('/users', verifyToken, verifyAdmin, async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result);
});


// services related apis

// ভেন্ডরের নিজের সার্ভিস: ইমেইল টোকেন থেকে নেওয়া হয়, কোয়েরি থেকে নয়
app.get('/services', verifyToken, verifyVendor, async (req, res) => {
  try {
    const query = { vendorEmail: req.user.email };
    const result = await services.find(query).sort({ createdAt: -1 }).toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not load services' });
  }
});

// অ্যাডমিনের জন্য সব ভেন্ডরের সব সার্ভিস
app.get('/admin/services', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const result = await services.find({}).sort({ createdAt: -1 }).toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not load services' });
  }
});

// অ্যাডমিন সার্ভিস approve বা reject করবে (published সার্ভিসও বদলানো যাবে)
app.patch('/admin/services/:id/status', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { status } = req.body;

    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid service' });
    }
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).send({ message: 'Status must be approved or rejected' });
    }

    const result = await services.updateOne(
      { _id: new ObjectId(req.params.id) },
      { $set: { status } },
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({ message: 'Service not found' });
    }
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not update service status' });
  }
});

// অ্যাডমিন যেকোনো সার্ভিস ডিলিট করতে পারবে
app.delete('/admin/services/:id', verifyToken, verifyAdmin, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid service' });
    }

    const result = await services.deleteOne({ _id: new ObjectId(req.params.id) });

    if (result.deletedCount === 0) {
      return res.status(404).send({ message: 'Service not found' });
    }
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not delete service' });
  }
});

// পাবলিক Browse Services: শুধু approved সার্ভিস, সার্চ ও ফিল্টার সহ
// ?search=...&category=...&location=...&sort=price-asc|price-desc
app.get('/browse-services', async (req, res) => {
  try {
    const query = { status: 'approved' };

    if (req.query.category) {
      query.category = String(req.query.category);
    }
    if (req.query.location) {
      query.location = { $regex: escapeRegex(req.query.location), $options: 'i' };
    }
    if (req.query.search) {
      const text = escapeRegex(req.query.search);
      query.$or = [
        { serviceName: { $regex: text, $options: 'i' } },
        { category: { $regex: text, $options: 'i' } },
      ];
    }

    let sortBy = { createdAt: -1 };
    if (req.query.sort === 'price-asc') sortBy = { price: 1 };
    if (req.query.sort === 'price-desc') sortBy = { price: -1 };

    const result = await services
      .aggregate([{ $match: query }, { $sort: sortBy }, ...vendorStages])
      .toArray();

    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not load services' });
  }
});

// Service Details প্রাইভেট: লগইন করা যে কেউ দেখতে পারবে
app.get('/browse-services/:id', verifyToken, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(404).send({ message: 'Service not found' });
    }

    const result = await services
      .aggregate([
        { $match: { _id: new ObjectId(req.params.id), status: 'approved' } },
        ...vendorStages,
      ])
      .toArray();

    if (result.length === 0) {
      return res.status(404).send({ message: 'Service not found' });
    }
    res.send(result[0]);
  } catch (error) {
    res.status(500).send({ message: 'Could not load service' });
  }
});

// সার্ভিস যোগ: শুধু ভেন্ডর
app.post('/services', verifyToken, verifyVendor, async (req, res) => {
  try {
    const { serviceName, category, description, price, location, images } = req.body;

    const errorMessage = getServiceError(req.body, true);
    if (errorMessage) {
      return res.status(400).send({ message: errorMessage });
    }

    // ফ্রি ভেন্ডর সর্বোচ্চ ৩টা সক্রিয় সার্ভিস রাখতে পারবে, premium চালু থাকলে সীমা নেই
    if (!isPremiumActive(req.user)) {
      const count = await services.countDocuments({
        vendorEmail: req.user.email,
        status: { $in: ['pending', 'approved'] },
      });
      if (count >= 3) {
        // 402 (Payment Required), যাতে /unauthorized-এর সাথে না মেশে
        return res.status(402).send({
          message: 'Free plan allows maximum 3 services. Upgrade to Premium to add more.',
        });
      }
    }

    const service = {
      serviceName: String(serviceName).trim(),
      category: String(category).trim(),
      description: String(description).trim(),
      price: Number(price),
      location: String(location).trim(),
      images: images.map(String),
      vendorEmail: req.user.email,
      status: 'pending',
      createdAt: new Date(),
    };
    const result = await services.insertOne(service);
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not add service' });
  }
});

// সার্ভিস এডিট: শুধু ওই সার্ভিসের মালিক ভেন্ডর
app.patch('/services/:id', verifyToken, verifyVendor, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid service' });
    }

    const errorMessage = getServiceError(req.body, false);
    if (errorMessage) {
      return res.status(400).send({ message: errorMessage });
    }

    const query = { _id: new ObjectId(req.params.id) };
    const service = await services.findOne(query);
    if (!service) {
      return res.status(404).send({ message: 'Service not found' });
    }
    // মালিকানা যাচাই
    if (service.vendorEmail !== req.user.email) {
      return res.status(403).send({ message: 'You can only edit your own services' });
    }

    const { serviceName, category, description, price, location } = req.body;
    const result = await services.updateOne(query, {
      $set: {
        serviceName: String(serviceName).trim(),
        category: String(category).trim(),
        description: String(description).trim(),
        price: Number(price),
        location: String(location).trim(),
      },
    });
    res.send(result);
  } catch (error) {
    res.status(400).send({ message: 'Could not update service' });
  }
});

// সার্ভিস ডিলিট: শুধু ওই সার্ভিসের মালিক ভেন্ডর
app.delete('/services/:id', verifyToken, verifyVendor, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid service' });
    }

    const query = { _id: new ObjectId(req.params.id) };
    const service = await services.findOne(query);
    if (!service) {
      return res.status(404).send({ message: 'Service not found' });
    }
    // মালিকানা যাচাই
    if (service.vendorEmail !== req.user.email) {
      return res.status(403).send({ message: 'You can only delete your own services' });
    }

    const result = await services.deleteOne(query);
    res.send(result);
  } catch (error) {
    res.status(400).send({ message: 'Could not delete service' });
  }
});


// bookings related apis

// বুকিং রিকোয়েস্ট জমা: শুধু কাস্টমার, কাস্টমার চেনা হয় টোকেন থেকে
app.post('/bookings', verifyToken, verifyCustomer, async (req, res) => {
  try {
    const { serviceId, eventDate, eventLocation, message } = req.body;
    const customer = req.user;

    if (!ObjectId.isValid(serviceId)) {
      return res.status(400).send({ message: 'Invalid service' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(eventDate))) {
      return res.status(400).send({ message: 'Please choose a valid event date' });
    }
    if (String(eventDate) < new Date().toISOString().split('T')[0]) {
      return res.status(400).send({ message: 'Event date cannot be in the past' });
    }
    if (!eventLocation || !String(eventLocation).trim()) {
      return res.status(400).send({ message: 'Event location is required' });
    }

    // সার্ভিস: শুধু approved সার্ভিস বুক করা যায়
    const service = await services.findOne({
      _id: new ObjectId(serviceId),
      status: 'approved',
    });
    if (!service) {
      return res.status(404).send({ message: 'Service not found or not available' });
    }

    // একই সার্ভিসে একই তারিখে সক্রিয় রিকোয়েস্ট থাকলে আর নেওয়া হবে না
    const duplicate = await bookings.findOne({
      serviceId: service._id,
      customerEmail: customer.email,
      eventDate: String(eventDate),
      status: { $in: ['pending', 'accepted'] },
    });
    if (duplicate) {
      return res.status(409).send({
        message: 'You already have an active request for this service on that date',
      });
    }

    const vendor = await users.findOne({ email: service.vendorEmail });

    const booking = {
      serviceId: service._id,
      serviceName: service.serviceName,
      serviceImage: service.images?.[0] ?? null,
      vendorId: vendor ? String(vendor._id) : null,
      vendorEmail: service.vendorEmail,
      vendorName: vendor?.name ?? null,
      customerId: String(customer._id),
      customerEmail: customer.email,
      customerName: customer.name,
      eventDate: String(eventDate),
      eventLocation: String(eventLocation).trim(),
      message: String(message || '').trim(),
      status: 'pending',
      createdAt: new Date(),
    };

    const result = await bookings.insertOne(booking);
    res.status(201).send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not send booking request' });
  }
});

// বুকিং তালিকা: কাস্টমার শুধু নিজেরটা, ভেন্ডর শুধু নিজের সার্ভিসেরটা
// ইমেইল টোকেন থেকে আসে, ?serviceId=... দিয়ে একটা সার্ভিসের বুকিং আলাদা করা যায়
app.get('/bookings', verifyToken, async (req, res) => {
  try {
    const role = req.user.role || 'customer';
    const query = {};

    if (role === 'customer') query.customerEmail = req.user.email;
    if (role === 'vendor') query.vendorEmail = req.user.email;

    if (req.query.serviceId) {
      if (!ObjectId.isValid(req.query.serviceId)) {
        return res.status(400).send({ message: 'Invalid service' });
      }
      query.serviceId = new ObjectId(req.query.serviceId);
    }

    const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not load bookings' });
  }
});

// ভেন্ডর বুকিং রিকোয়েস্ট accept বা reject করবে (শুধু নিজের সার্ভিসের, শুধু pending)
app.patch('/bookings/:id', verifyToken, verifyVendor, async (req, res) => {
  try {
    const { status } = req.body;

    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid booking' });
    }
    if (!['accepted', 'rejected'].includes(status)) {
      return res.status(400).send({ message: 'Status must be accepted or rejected' });
    }

    const query = { _id: new ObjectId(req.params.id) };
    const booking = await bookings.findOne(query);

    if (!booking) {
      return res.status(404).send({ message: 'Booking not found' });
    }
    // অন্য ভেন্ডরের রিকোয়েস্ট বদলানো যাবে না
    if (booking.vendorEmail !== req.user.email) {
      return res.status(403).send({
        message: 'You can only manage booking requests for your own services',
      });
    }
    // একবার accepted বা rejected হলে আর প্রসেস করা যাবে না
    if (booking.status !== 'pending') {
      return res.status(409).send({ message: 'This request has already been processed' });
    }

    // আপডেটের ভিতরেও pending দেখা হয়, যাতে একসাথে দুইবার চাপলেও একবারই কাজ হয়
    const result = await bookings.updateOne(
      { _id: booking._id, status: 'pending' },
      { $set: { status } },
    );
    if (result.matchedCount === 0) {
      return res.status(409).send({ message: 'This request has already been processed' });
    }

    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not update booking' });
  }
});

// কাস্টমার নিজের pending বুকিং cancel করতে পারবে
app.patch('/bookings/:id/cancel', verifyToken, verifyCustomer, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid booking' });
    }

    const booking = await bookings.findOne({ _id: new ObjectId(req.params.id) });

    if (!booking) {
      return res.status(404).send({ message: 'Booking not found' });
    }
    // অন্য কাস্টমারের বুকিং cancel করা যাবে না
    if (booking.customerEmail !== req.user.email) {
      return res.status(403).send({ message: 'You can only cancel your own booking requests' });
    }
    // শুধু pending রিকোয়েস্ট cancel করা যাবে
    if (booking.status !== 'pending') {
      return res.status(409).send({ message: 'Only pending requests can be cancelled' });
    }

    const result = await bookings.updateOne(
      { _id: booking._id, status: 'pending' },
      { $set: { status: 'cancelled' } },
    );
    if (result.matchedCount === 0) {
      return res.status(409).send({ message: 'Only pending requests can be cancelled' });
    }

    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not cancel booking' });
  }
});


// payments related apis

// ভেন্ডরের বর্তমান প্ল্যান: নিজেরটা বা অ্যাডমিন দেখতে পারবে, মেয়াদ শেষ হলে free
app.get('/vendors/:id/plan', verifyToken, async (req, res) => {
  try {
    if (req.params.id !== String(req.user._id) && req.user.role !== 'admin') {
      return res.status(403).send({ message: 'Forbidden' });
    }
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid vendor' });
    }

    const vendor = await users.findOne({ _id: new ObjectId(req.params.id) });
    if (!vendor) {
      return res.status(404).send({ message: 'Vendor not found' });
    }

    res.send({
      plan: isPremiumActive(vendor) ? 'premium' : 'free',
      expiresAt: vendor.subscriptionExpiresAt ?? null,
    });
  } catch (error) {
    res.status(500).send({ message: 'Could not load plan' });
  }
});


// অ্যাডমিনের জন্য সব transaction (নতুনগুলো আগে)
app.get('/transactions', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const result = await transactionsCollection.find().sort({ createdAt: -1 }).toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not load transactions' });
  }
});


// একজন ভেন্ডরের নিজের transaction: নিজেরটা বা অ্যাডমিন
app.get('/transactions/vendor/:id', verifyToken, async (req, res) => {
  try {
    if (req.params.id !== String(req.user._id) && req.user.role !== 'admin') {
      return res.status(403).send({ message: 'Forbidden' });
    }

    const result = await transactionsCollection
      .find({ vendorId: req.params.id })
      .sort({ createdAt: -1 })
      .toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not load transactions' });
  }
});

app.listen(port, () => {
  console.log(`Server listening on port ${port}`);
});

export default app;





















// import express from 'express'
// import cors from 'cors';
// import { MongoClient, ObjectId } from 'mongodb';
// import 'dotenv/config'
// import Stripe from 'stripe'
// import { createRemoteJWKSet, jwtVerify } from 'jose'

// const app = express()
// const port = process.env.PORT || 5000;
// const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)

// app.use(cors());

// // Stripe webhook: এই রুট অবশ্যই express.json()-এর আগে থাকতে হবে, কারণ সাইন যাচাইয়ের জন্য raw body লাগে
// app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
//   const signature = req.headers['stripe-signature'];

//   let event;
//   try {
//     event = stripe.webhooks.constructEvent(
//       req.body,
//       signature,
//       process.env.STRIPE_WEBHOOK_SECRET,
//     );
//   } catch (error) {
//     console.error('Webhook signature verification failed:', error.message);
//     return res.status(400).send(`Webhook Error: ${error.message}`);
//   }

//   try {
//     if (event.type === 'checkout.session.completed') {
//       const session = event.data.object;

//       if (session.payment_status === 'paid' && session.metadata?.vendorId) {
//         // একই ইভেন্ট দুইবার এলে দ্বিতীয়বার কিছু হবে না
//         const exists = await transactionsCollection.findOne({ stripeSessionId: session.id });

//         if (!exists) {
//           await transactionsCollection.insertOne({
//             vendorId: session.metadata.vendorId,
//             plan: 'premium',
//             amount: session.amount_total / 100,
//             currency: session.currency,
//             stripeSessionId: session.id,
//             stripeSubscriptionId: session.subscription || null,
//             status: 'paid',
//             createdAt: new Date(),
//           });

//           // Premium ৩০ দিনের জন্য
//           const expiresAt = new Date();
//           expiresAt.setDate(expiresAt.getDate() + 30);

//           await users.updateOne(
//             { _id: new ObjectId(session.metadata.vendorId) },
//             { $set: { subscriptionPlan: 'premium', subscriptionExpiresAt: expiresAt } },
//           );
//         }
//       }
//     }

//     res.send({ received: true });
//   } catch (error) {
//     console.error('Webhook handling failed:', error.message);
//     res.status(500).send({ message: 'Webhook handling failed' });
//   }
// })

// app.use(express.json());


// const client = new MongoClient(`mongodb://${process.env.DB_USER}:${process.env.DB_PASSWORD}@ac-5kw2r72-shard-00-00.jcqlfsz.mongodb.net:27017,ac-5kw2r72-shard-00-01.jcqlfsz.mongodb.net:27017,ac-5kw2r72-shard-00-02.jcqlfsz.mongodb.net:27017/?ssl=true&replicaSet=atlas-rkhmko-shard-0&authSource=admin`);

// export async function connectToMongoDB() {
//   try {
//     await client.connect();
//     console.log("You successfully connected to MongoDB!");
//     return client;
//   } catch (err) {
//     console.dir(err)
//   }
// };
// const connectedclient = await connectToMongoDB();
// const database = connectedclient.db('wedplan');
// const users = database.collection('user');
// const services = database.collection('services');
// const bookings = database.collection('bookings');
// const transactionsCollection = database.collection('transactions');
// // সার্চে ঢোকানো বিশেষ চিহ্নকে সাধারণ অক্ষর বানায়
// const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// // সার্ভিসের সাথে ভেন্ডরের নাম ও ছবি জুড়ে দেওয়ার ধাপ (Browse ও Details দুই জায়গায় লাগে)
// const vendorStages = [
//   {
//     $lookup: {
//       from: 'user',
//       localField: 'vendorEmail',
//       foreignField: 'email',
//       as: 'vendor',
//     },
//   },
//   {
//     $addFields: {
//       vendorName: { $arrayElemAt: ['$vendor.name', 0] },
//       vendorImage: { $arrayElemAt: ['$vendor.image', 0] },
//     },
//   },
//   { $project: { vendor: 0 } },
// ];

// // ভেন্ডরের Premium এখনো চালু আছে কি না: প্ল্যান premium আর মেয়াদ শেষ হয়নি
// const isPremiumActive = (user) =>
//   user.subscriptionPlan === 'premium' &&
//   Boolean(user.subscriptionExpiresAt) &&
//   new Date(user.subscriptionExpiresAt) > new Date();


// // ---------- middleware ----------

// // Better Auth-এর পাবলিক চাবি, যা দিয়ে টোকেনের সাইন যাচাই হয়
// const JWKS = createRemoteJWKSet(
//   new URL(`${process.env.CLIENT_URL}/api/auth/jwks`),
// );

// // JWT যাচাই: সাইন ঠিক থাকলে টোকেন থেকে শুধু id নিয়ে ডাটাবেজ থেকে ইউজার আনা হয়
// const verifyToken = async (req, res, next) => {
//   try {
//     const authHeader = req.headers.authorization;
//     const token = authHeader?.split(' ')[1];

//     if (!token || token === 'undefined') {
//       return res.status(401).send({ message: 'Unauthorized' });
//     }

//     const { payload } = await jwtVerify(token, JWKS);

//     const userId = payload.sub ?? payload.id;
//     if (!userId || !ObjectId.isValid(userId)) {
//       return res.status(401).send({ message: 'Unauthorized' });
//     }

//     // role আর banned টোকেন থেকে নয়, ডাটাবেজ থেকে নেওয়া হয়
//     const user = await users.findOne({ _id: new ObjectId(userId) });
//     if (!user) {
//       return res.status(401).send({ message: 'Unauthorized' });
//     }

//     // ব্লক করা ইউজার কোনো প্রাইভেট API ব্যবহার করতে পারবে না
//     if (user.banned) {
//       return res.status(403).send({ message: 'Your account is blocked' });
//     }

//     req.user = user;
//     next();
//   } catch (error) {
//     console.error('JWT verify failed:', error.message);
//     res.status(401).send({ message: 'Unauthorized' });
//   }
// }

// // নিচের তিনটা সবসময় verifyToken-এর পরে বসাতে হবে
// const verifyAdmin = (req, res, next) => {
//   if (req.user.role !== 'admin') {
//     return res.status(403).send({ message: 'Forbidden' });
//   }
//   next();
// }

// const verifyVendor = (req, res, next) => {
//   if (req.user.role !== 'vendor') {
//     return res.status(403).send({ message: 'Forbidden' });
//   }
//   next();
// }

// const verifyCustomer = (req, res, next) => {
//   // role না থাকলে customer ধরা হয়
//   const role = req.user.role || 'customer';
//   if (role !== 'customer') {
//     return res.status(403).send({ message: 'Forbidden' });
//   }
//   next();
// }

// // সার্ভিসের ডাটা সার্ভারে যাচাই: ঠিক থাকলে null, ভুল থাকলে মেসেজ
// const getServiceError = (data, needImages) => {
//   const { serviceName, category, description, price, location, images } = data;

//   if (!serviceName || !String(serviceName).trim()) return 'Service name is required';
//   if (!category || !String(category).trim()) return 'Category is required';
//   if (!description || !String(description).trim()) return 'Description is required';
//   if (!location || !String(location).trim()) return 'Location is required';
//   if (!Number.isFinite(Number(price)) || Number(price) <= 0) {
//     return 'Price must be a number greater than 0';
//   }
//   if (needImages && (!Array.isArray(images) || images.length === 0)) {
//     return 'At least one image is required';
//   }
//   return null;
// }


// app.get('/', (req, res) => {
//   res.send('Hello World!')
// })


// // users related apis: শুধু অ্যাডমিন
// app.get('/users', verifyToken, verifyAdmin, async (req, res) => {
//   const cursor = users.find({});
//   const result = await cursor.toArray();
//   res.send(result)
// })


// // services related apis

// // ভেন্ডরের নিজের সার্ভিস: ইমেইল টোকেন থেকে নেওয়া হয়, কোয়েরি থেকে নয়
// app.get('/services', verifyToken, verifyVendor, async (req, res) => {
//   try {
//     const query = { vendorEmail: req.user.email };
//     const result = await services.find(query).sort({ createdAt: -1 }).toArray();
//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load services' });
//   }
// })

// // অ্যাডমিনের জন্য সব ভেন্ডরের সব সার্ভিস
// app.get('/admin/services', verifyToken, verifyAdmin, async (req, res) => {
//   try {
//     const result = await services.find({}).sort({ createdAt: -1 }).toArray();
//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load services' });
//   }
// })

// // অ্যাডমিন সার্ভিস approve বা reject করবে (published সার্ভিসও বদলানো যাবে)
// app.patch('/admin/services/:id/status', verifyToken, verifyAdmin, async (req, res) => {
//   try {
//     const { status } = req.body;

//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(400).send({ message: 'Invalid service' });
//     }
//     if (!['approved', 'rejected'].includes(status)) {
//       return res.status(400).send({ message: 'Status must be approved or rejected' });
//     }

//     const result = await services.updateOne(
//       { _id: new ObjectId(req.params.id) },
//       { $set: { status } },
//     );

//     if (result.matchedCount === 0) {
//       return res.status(404).send({ message: 'Service not found' });
//     }
//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not update service status' });
//   }
// })

// // অ্যাডমিন যেকোনো সার্ভিস ডিলিট করতে পারবে
// app.delete('/admin/services/:id', verifyToken, verifyAdmin, async (req, res) => {
//   try {
//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(400).send({ message: 'Invalid service' });
//     }

//     const result = await services.deleteOne({ _id: new ObjectId(req.params.id) });

//     if (result.deletedCount === 0) {
//       return res.status(404).send({ message: 'Service not found' });
//     }
//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not delete service' });
//   }
// })

// // পাবলিক Browse Services: শুধু approved সার্ভিস, সার্চ ও ফিল্টার সহ
// // ?search=...&category=...&location=...&sort=price-asc|price-desc
// app.get('/browse-services', async (req, res) => {
//   try {
//     const query = { status: 'approved' };

//     if (req.query.category) {
//       query.category = String(req.query.category);
//     }
//     if (req.query.location) {
//       query.location = { $regex: escapeRegex(req.query.location), $options: 'i' };
//     }
//     if (req.query.search) {
//       const text = escapeRegex(req.query.search);
//       query.$or = [
//         { serviceName: { $regex: text, $options: 'i' } },
//         { category: { $regex: text, $options: 'i' } },
//       ];
//     }

//     let sortBy = { createdAt: -1 };
//     if (req.query.sort === 'price-asc') sortBy = { price: 1 };
//     if (req.query.sort === 'price-desc') sortBy = { price: -1 };

//     const result = await services
//       .aggregate([{ $match: query }, { $sort: sortBy }, ...vendorStages])
//       .toArray();

//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load services' });
//   }
// })

// // Service Details প্রাইভেট: লগইন করা যে কেউ দেখতে পারবে
// app.get('/browse-services/:id', verifyToken, async (req, res) => {
//   try {
//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(404).send({ message: 'Service not found' });
//     }

//     const result = await services
//       .aggregate([
//         { $match: { _id: new ObjectId(req.params.id), status: 'approved' } },
//         ...vendorStages,
//       ])
//       .toArray();

//     if (result.length === 0) {
//       return res.status(404).send({ message: 'Service not found' });
//     }
//     res.send(result[0]);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load service' });
//   }
// })

// // সার্ভিস যোগ: শুধু ভেন্ডর
// app.post('/services', verifyToken, verifyVendor, async (req, res) => {
//   try {
//     const { serviceName, category, description, price, location, images } = req.body;

//     const errorMessage = getServiceError(req.body, true);
//     if (errorMessage) {
//       return res.status(400).send({ message: errorMessage });
//     }

//     // ফ্রি ভেন্ডর সর্বোচ্চ ৩টা সক্রিয় সার্ভিস রাখতে পারবে, premium চালু থাকলে সীমা নেই
//     if (!isPremiumActive(req.user)) {
//       const count = await services.countDocuments({
//         vendorEmail: req.user.email,
//         status: { $in: ['pending', 'approved'] },
//       });
//       if (count >= 3) {
//         // 402 (Payment Required), যাতে /unauthorized-এর সাথে না মেশে
//         return res.status(402).send({
//           message: 'Free plan allows maximum 3 services. Upgrade to Premium to add more.',
//         });
//       }
//     }

//     const service = {
//       serviceName: String(serviceName).trim(),
//       category: String(category).trim(),
//       description: String(description).trim(),
//       price: Number(price),
//       location: String(location).trim(),
//       images: images.map(String),
//       vendorEmail: req.user.email,
//       status: 'pending',
//       createdAt: new Date(),
//     };
//     const result = await services.insertOne(service);
//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not add service' });
//   }
// })

// // সার্ভিস এডিট: শুধু ওই সার্ভিসের মালিক ভেন্ডর
// app.patch('/services/:id', verifyToken, verifyVendor, async (req, res) => {
//   try {
//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(400).send({ message: 'Invalid service' });
//     }

//     const errorMessage = getServiceError(req.body, false);
//     if (errorMessage) {
//       return res.status(400).send({ message: errorMessage });
//     }

//     const query = { _id: new ObjectId(req.params.id) };
//     const service = await services.findOne(query);
//     if (!service) {
//       return res.status(404).send({ message: 'Service not found' });
//     }
//     // মালিকানা যাচাই
//     if (service.vendorEmail !== req.user.email) {
//       return res.status(403).send({ message: 'You can only edit your own services' });
//     }

//     const { serviceName, category, description, price, location } = req.body;
//     const result = await services.updateOne(query, {
//       $set: {
//         serviceName: String(serviceName).trim(),
//         category: String(category).trim(),
//         description: String(description).trim(),
//         price: Number(price),
//         location: String(location).trim(),
//       },
//     });
//     res.send(result);
//   } catch (error) {
//     res.status(400).send({ message: 'Could not update service' });
//   }
// })

// // সার্ভিস ডিলিট: শুধু ওই সার্ভিসের মালিক ভেন্ডর
// app.delete('/services/:id', verifyToken, verifyVendor, async (req, res) => {
//   try {
//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(400).send({ message: 'Invalid service' });
//     }

//     const query = { _id: new ObjectId(req.params.id) };
//     const service = await services.findOne(query);
//     if (!service) {
//       return res.status(404).send({ message: 'Service not found' });
//     }
//     // মালিকানা যাচাই
//     if (service.vendorEmail !== req.user.email) {
//       return res.status(403).send({ message: 'You can only delete your own services' });
//     }

//     const result = await services.deleteOne(query);
//     res.send(result);
//   } catch (error) {
//     res.status(400).send({ message: 'Could not delete service' });
//   }
// })



// // bookings related apis

// // বুকিং রিকোয়েস্ট জমা: শুধু কাস্টমার, কাস্টমার চেনা হয় টোকেন থেকে
// app.post('/bookings', verifyToken, verifyCustomer, async (req, res) => {
//   try {
//     const { serviceId, eventDate, eventLocation, message } = req.body;
//     const customer = req.user;

//     if (!ObjectId.isValid(serviceId)) {
//       return res.status(400).send({ message: 'Invalid service' });
//     }
//     if (!/^\d{4}-\d{2}-\d{2}$/.test(String(eventDate))) {
//       return res.status(400).send({ message: 'Please choose a valid event date' });
//     }
//     if (String(eventDate) < new Date().toISOString().split('T')[0]) {
//       return res.status(400).send({ message: 'Event date cannot be in the past' });
//     }
//     if (!eventLocation || !String(eventLocation).trim()) {
//       return res.status(400).send({ message: 'Event location is required' });
//     }

//     // সার্ভিস: শুধু approved সার্ভিস বুক করা যায়
//     const service = await services.findOne({
//       _id: new ObjectId(serviceId),
//       status: 'approved',
//     });
//     if (!service) {
//       return res.status(404).send({ message: 'Service not found or not available' });
//     }

//     // একই সার্ভিসে একই তারিখে সক্রিয় রিকোয়েস্ট থাকলে আর নেওয়া হবে না
//     const duplicate = await bookings.findOne({
//       serviceId: service._id,
//       customerEmail: customer.email,
//       eventDate: String(eventDate),
//       status: { $in: ['pending', 'accepted'] },
//     });
//     if (duplicate) {
//       return res.status(409).send({
//         message: 'You already have an active request for this service on that date',
//       });
//     }

//     const vendor = await users.findOne({ email: service.vendorEmail });

//     const booking = {
//       serviceId: service._id,
//       serviceName: service.serviceName,
//       serviceImage: service.images?.[0] ?? null,
//       vendorId: vendor ? String(vendor._id) : null,
//       vendorEmail: service.vendorEmail,
//       vendorName: vendor?.name ?? null,
//       customerId: String(customer._id),
//       customerEmail: customer.email,
//       customerName: customer.name,
//       eventDate: String(eventDate),
//       eventLocation: String(eventLocation).trim(),
//       message: String(message || '').trim(),
//       status: 'pending',
//       createdAt: new Date(),
//     };

//     const result = await bookings.insertOne(booking);
//     res.status(201).send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not send booking request' });
//   }
// })

// // বুকিং তালিকা: কাস্টমার শুধু নিজেরটা, ভেন্ডর শুধু নিজের সার্ভিসেরটা
// // ইমেইল টোকেন থেকে আসে, ?serviceId=... দিয়ে একটা সার্ভিসের বুকিং আলাদা করা যায়
// app.get('/bookings', verifyToken, async (req, res) => {
//   try {
//     const role = req.user.role || 'customer';
//     const query = {};

//     if (role === 'customer') query.customerEmail = req.user.email;
//     if (role === 'vendor') query.vendorEmail = req.user.email;

//     if (req.query.serviceId) {
//       if (!ObjectId.isValid(req.query.serviceId)) {
//         return res.status(400).send({ message: 'Invalid service' });
//       }
//       query.serviceId = new ObjectId(req.query.serviceId);
//     }

//     const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load bookings' });
//   }
// })

// // ভেন্ডর বুকিং রিকোয়েস্ট accept বা reject করবে (শুধু নিজের সার্ভিসের, শুধু pending)
// app.patch('/bookings/:id', verifyToken, verifyVendor, async (req, res) => {
//   try {
//     const { status } = req.body;

//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(400).send({ message: 'Invalid booking' });
//     }
//     if (!['accepted', 'rejected'].includes(status)) {
//       return res.status(400).send({ message: 'Status must be accepted or rejected' });
//     }

//     const query = { _id: new ObjectId(req.params.id) };
//     const booking = await bookings.findOne(query);

//     if (!booking) {
//       return res.status(404).send({ message: 'Booking not found' });
//     }
//     // অন্য ভেন্ডরের রিকোয়েস্ট বদলানো যাবে না
//     if (booking.vendorEmail !== req.user.email) {
//       return res.status(403).send({
//         message: 'You can only manage booking requests for your own services',
//       });
//     }
//     // একবার accepted বা rejected হলে আর প্রসেস করা যাবে না
//     if (booking.status !== 'pending') {
//       return res.status(409).send({ message: 'This request has already been processed' });
//     }

//     // আপডেটের ভিতরেও pending দেখা হয়, যাতে একসাথে দুইবার চাপলেও একবারই কাজ হয়
//     const result = await bookings.updateOne(
//       { _id: booking._id, status: 'pending' },
//       { $set: { status } },
//     );
//     if (result.matchedCount === 0) {
//       return res.status(409).send({ message: 'This request has already been processed' });
//     }

//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not update booking' });
//   }
// })

// // কাস্টমার নিজের pending বুকিং cancel করতে পারবে
// app.patch('/bookings/:id/cancel', verifyToken, verifyCustomer, async (req, res) => {
//   try {
//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(400).send({ message: 'Invalid booking' });
//     }

//     const booking = await bookings.findOne({ _id: new ObjectId(req.params.id) });

//     if (!booking) {
//       return res.status(404).send({ message: 'Booking not found' });
//     }
//     // অন্য কাস্টমারের বুকিং cancel করা যাবে না
//     if (booking.customerEmail !== req.user.email) {
//       return res.status(403).send({ message: 'You can only cancel your own booking requests' });
//     }
//     // শুধু pending রিকোয়েস্ট cancel করা যাবে
//     if (booking.status !== 'pending') {
//       return res.status(409).send({ message: 'Only pending requests can be cancelled' });
//     }

//     const result = await bookings.updateOne(
//       { _id: booking._id, status: 'pending' },
//       { $set: { status: 'cancelled' } },
//     );
//     if (result.matchedCount === 0) {
//       return res.status(409).send({ message: 'Only pending requests can be cancelled' });
//     }

//     res.send(result);
//   } catch (error) {
//     res.status(500).send({ message: 'Could not cancel booking' });
//   }
// })



// // payments related apis

// // ভেন্ডরের বর্তমান প্ল্যান: নিজেরটা বা অ্যাডমিন দেখতে পারবে, মেয়াদ শেষ হলে free
// app.get('/vendors/:id/plan', verifyToken, async (req, res) => {
//   try {
//     if (req.params.id !== String(req.user._id) && req.user.role !== 'admin') {
//       return res.status(403).send({ message: 'Forbidden' })
//     }
//     if (!ObjectId.isValid(req.params.id)) {
//       return res.status(400).send({ message: 'Invalid vendor' })
//     }

//     const vendor = await users.findOne({ _id: new ObjectId(req.params.id) })
//     if (!vendor) {
//       return res.status(404).send({ message: 'Vendor not found' })
//     }

//     res.send({
//       plan: isPremiumActive(vendor) ? 'premium' : 'free',
//       expiresAt: vendor.subscriptionExpiresAt ?? null,
//     })
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load plan' })
//   }
// })


// // অ্যাডমিনের জন্য সব transaction (নতুনগুলো আগে)
// app.get('/transactions', verifyToken, verifyAdmin, async (req, res) => {
//   try {
//     const result = await transactionsCollection.find().sort({ createdAt: -1 }).toArray()
//     res.send(result)
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load transactions' })
//   }
// })


// // একজন ভেন্ডরের নিজের transaction: নিজেরটা বা অ্যাডমিন
// app.get('/transactions/vendor/:id', verifyToken, async (req, res) => {
//   try {
//     if (req.params.id !== String(req.user._id) && req.user.role !== 'admin') {
//       return res.status(403).send({ message: 'Forbidden' })
//     }

//     const result = await transactionsCollection
//       .find({ vendorId: req.params.id })
//       .sort({ createdAt: -1 })
//       .toArray()
//     res.send(result)
//   } catch (error) {
//     res.status(500).send({ message: 'Could not load transactions' })
//   }
// })


// export default app;