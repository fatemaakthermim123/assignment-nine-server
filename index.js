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


app.get('/', (req, res) => {
  res.send('Hello World!')
})


app.get('/users', async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result)
})


// services related apis

// সব সার্ভিস (?vendorEmail=... দিলে শুধু ওই ভেন্ডরের)
app.get('/services', async (req, res) => {
  const query = {};
  if (req.query.vendorEmail) {
    query.vendorEmail = req.query.vendorEmail;
  }
  const result = await services.find(query).sort({ createdAt: -1 }).toArray();
  res.send(result);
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