import express from 'express'
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import 'dotenv/config'


const app = express()
const port = process.env.PORT || 5000;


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


app.listen(port, () => {
  console.log(`Example app listening on port ${port}`)
})