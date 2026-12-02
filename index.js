import express from 'express'
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import 'dotenv/config'
import Stripe from 'stripe'

const app = express()
const port = process.env.PORT || 5000;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)

app.use(express.json());
app.use(cors());


const client = new MongoClient(`mongodb://${process.env.DB_USER}:${process.env.DB_PASSWORD}@ac-5kw2r72-shard-00-00.jcqlfsz.mongodb.net:27017,ac-5kw2r72-shard-00-01.jcqlfsz.mongodb.net:27017,ac-5kw2r72-shard-00-02.jcqlfsz.mongodb.net:27017/?ssl=true&replicaSet=atlas-rkhmko-shard-0&authSource=admin`);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err)
  }
};
const connectedclient = await connectToMongoDB();
const database = connectedclient.db('wedplan');
const users = database.collection('user');
const services = database.collection('services');
const bookings = database.collection('bookings');
const transactionsCollection = database.collection('transactions');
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


app.get('/', (req, res) => {
  res.send('Hello World!')
})


app.get('/users', async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result)
})


// services related apis

// ভেন্ডরের নিজের সার্ভিস (?vendorEmail=... দিলে শুধু ওই ভেন্ডরের)
app.get('/services', async (req, res) => {
  const query = {};
  if (req.query.vendorEmail) {
    query.vendorEmail = String(req.query.vendorEmail);
  }
  const result = await services.find(query).sort({ createdAt: -1 }).toArray();
  res.send(result);
})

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
})

// পাবলিক Service Details: একটা approved সার্ভিস, ভেন্ডরের তথ্য সহ
app.get('/browse-services/:id', async (req, res) => {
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
})

// সার্ভিস যোগ
app.post('/services', async (req, res) => {
  try {
    const { serviceName, category, description, price, location, images, vendorEmail } = req.body;

    // ভেন্ডর: ডাটাবেজ থেকে চেনা হয়
    const vendor = await users.findOne({ email: String(vendorEmail) });
    if (!vendor) {
      return res.status(401).send({ message: 'Please sign in first' });
    }

    // ফ্রি ভেন্ডর সর্বোচ্চ ৩টা সক্রিয় সার্ভিস রাখতে পারবে, premium হলে সীমা নেই
    const paid = await transactionsCollection.findOne({
      vendorId: String(vendor._id),
      status: 'paid',
    });

    if (!paid) {
      const count = await services.countDocuments({
        vendorEmail: String(vendorEmail),
        status: { $in: ['pending', 'approved'] },
      });
      if (count >= 3) {
        return res.status(403).send({
          message: 'Free plan allows maximum 3 services. Upgrade to Premium to add more.',
        });
      }
    }

    const service = {
      serviceName,
      category,
      description,
      price: Number(price),
      location,
      images,
      vendorEmail,
      status: 'pending',
      createdAt: new Date(),
    };
    const result = await services.insertOne(service);
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not add service' });
  }
})

// সার্ভিস এডিট
app.patch('/services/:id', async (req, res) => {
  try {
    const { serviceName, category, description, price, location } = req.body;
    const query = { _id: new ObjectId(req.params.id) };
    const result = await services.updateOne(query, {
      $set: { serviceName, category, description, price: Number(price), location },
    });
    res.send(result);
  } catch (error) {
    res.status(400).send({ message: 'Could not update service' });
  }
})

// সার্ভিস ডিলিট
app.delete('/services/:id', async (req, res) => {
  try {
    const query = { _id: new ObjectId(req.params.id) };
    const result = await services.deleteOne(query);
    res.send(result);
  } catch (error) {
    res.status(400).send({ message: 'Could not delete service' });
  }
})



// bookings related apis

// বুকিং রিকোয়েস্ট জমা (POST)
app.post('/bookings', async (req, res) => {
  try {
    const { serviceId, customerEmail, eventDate, eventLocation, message } = req.body;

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

    // কাস্টমার: ডাটাবেজ থেকে চেনা হয়
    const customer = await users.findOne({ email: String(customerEmail) });
    if (!customer) {
      return res.status(401).send({ message: 'Please sign in first' });
    }
    if (customer.banned)  {
      return res.status(403).send({ message: 'Your account is blocked' });
    }
    if (customer.role === 'admin') {
      return res.status(403).send({ message: 'Admins cannot submit booking requests' });
    }

    // সার্ভিস: শুধু approved সার্ভিস বুক করা যায়
    const service = await services.findOne({
      _id: new ObjectId(serviceId),
      status: 'approved',
    });
    if (!service) {
      return res.status(404).send({ message: 'Service not found or not available' });
    }
    if (service.vendorEmail === customer.email) {
      return res.status(403).send({ message: 'You cannot book your own service' });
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
})





app.get('/bookings', async (req, res) => {
  try {
    const query = {};

    if (req.query.customerEmail) {
      query.customerEmail = String(req.query.customerEmail);
    }
    if (req.query.vendorEmail) {
      query.vendorEmail = String(req.query.vendorEmail);
    }
    if (req.query.serviceId) {
      if (!ObjectId.isValid(req.query.serviceId)) {
        return res.status(400).send({ message: 'Invalid service' });
      }
      query.serviceId = new ObjectId(req.query.serviceId);
    }

    if (Object.keys(query).length === 0) {
      return res.status(400).send({ message: 'customerEmail, vendorEmail or serviceId is required' });
    }

    const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not load bookings' });
  }
})

// ভেন্ডর বুকিং রিকোয়েস্ট accept বা reject করবে
app.patch('/bookings/:id', async (req, res) => {
  try {
    const { status, vendorEmail } = req.body;

    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ message: 'Invalid booking' });
    }
    if (!['accepted', 'rejected'].includes(status)) {
      return res.status(400).send({ message: 'Status must be accepted or rejected' });
    }

    // শুধু ওই ভেন্ডরের নিজের, আর এখনো pending থাকা রিকোয়েস্টই বদলানো যাবে
    const query = {
      _id: new ObjectId(req.params.id),
      vendorEmail: String(vendorEmail),
      status: 'pending',
    };
    const result = await bookings.updateOne(query, { $set: { status } });

    if (result.matchedCount === 0) {
      return res.status(404).send({ message: 'Pending booking not found for this vendor' });
    }
    res.send(result);
  } catch (error) {
    res.status(500).send({ message: 'Could not update booking' });
  }
})

// payments related apis

// Stripe পেমেন্ট যাচাই করে transaction সেভ করা
app.post('/payments/checkout-verify', async (req, res) => {
  try {
    const { sessionId } = req.body

    if (!sessionId) {
      return res.status(400).send({ message: 'sessionId is required' })
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId)

    if (session.payment_status !== 'paid') {
      return res.status(400).send({ message: 'Payment not completed' })
    }

    if (!session.metadata?.vendorId) {
      return res.status(400).send({ message: 'vendorId missing in session' })
    }

    // একই সেশন দুইবার সেভ হবে না (সাকসেস পেজ রিফ্রেশ করলেও)
    const exists = await transactionsCollection.findOne({ stripeSessionId: sessionId })
    if (exists) {
      return res.send({ success: true, message: 'Already saved' })
    }

    const transaction = {
      vendorId: session.metadata.vendorId,
      plan: 'premium',
      amount: session.amount_total / 100,
      currency: session.currency,
      stripeSessionId: session.id,
      stripeSubscriptionId: session.subscription || null,
      status: 'paid',
      createdAt: new Date(),
    }

    await transactionsCollection.insertOne(transaction)

    res.send({ success: true })
  } catch (error) {
    res.status(500).send({ message: error.message })
  }
})


// ভেন্ডরের বর্তমান প্ল্যান: paid transaction থাকলে premium, নইলে free
app.get('/vendors/:id/plan', async (req, res) => {
  try {
    const paid = await transactionsCollection.findOne({
      vendorId: req.params.id,
      status: 'paid',
    })
    res.send({ plan: paid ? 'premium' : 'free' })
  } catch (error) {
    res.status(500).send({ message: 'Could not load plan' })
  }
})


// অ্যাডমিনের জন্য সব transaction (নতুনগুলো আগে)
app.get('/transactions', async (req, res) => {
  try {
    const result = await transactionsCollection.find().sort({ createdAt: -1 }).toArray()
    res.send(result)
  } catch (error) {
    res.status(500).send({ message: 'Could not load transactions' })
  }
})


// একজন ভেন্ডরের নিজের transaction
app.get('/transactions/vendor/:id', async (req, res) => {
  try {
    const result = await transactionsCollection
      .find({ vendorId: req.params.id })
      .sort({ createdAt: -1 })
      .toArray()
    res.send(result)
  } catch (error) {
    res.status(500).send({ message: 'Could not load transactions' })
  }
})


app.listen(port, () => {
  console.log(`Example app listening on port ${port}`)
})