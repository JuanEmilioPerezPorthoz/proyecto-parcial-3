import { createServer } from "node:http";
import amqp from "amqplib";
import { MongoClient } from "mongodb";
import mysql from "mysql2/promise";
import { createClient } from "redis";

const required = (name) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
};

const QUEUES = {
  REVIEWS_CREATED: "reviews.created",
  REVIEWS_DLQ: "reviews.dlq",
  CATALOG_CHANGED: "catalog.changed",
  CATALOG_REFRESH: "catalog.refresh",
};

const MAX_RETRIES = 3;
const MOVIES_CACHE_KEY = "imdb:movies:top";

// Pool de MariaDB Galera (para Caso de Uso 3: Cache Warm-up)
const pool = mysql.createPool({
  host: required("DB_HOST"),
  port: Number(process.env.DB_PORT || 3306),
  database: required("DB_NAME"),
  user: required("DB_USER"),
  password: required("DB_PASSWORD"),
  waitForConnections: true,
  connectionLimit: 5,
  maxIdle: 5,
  idleTimeout: 60000,
});

// Cliente MongoDB Replica Set (para Caso de Uso 1: Persistencia Asíncrona de Reseñas)
const mongoHosts = required("MONGO_HOST");
const mongoAuthSource = process.env.MONGO_AUTH_SOURCE || "admin";
const mongoReplicaSet = process.env.MONGO_REPLICA_SET || "rs0";
const mongoUri = mongoHosts.includes(",")
  ? `mongodb://${mongoHosts}/${encodeURIComponent(required("MONGO_DB"))}?replicaSet=${mongoReplicaSet}&authSource=${mongoAuthSource}&readPreference=primaryPreferred`
  : `mongodb://${mongoHosts}:${Number(process.env.MONGO_PORT || 27017)}/${encodeURIComponent(required("MONGO_DB"))}?authSource=${mongoAuthSource}`;

const mongo = new MongoClient(mongoUri, {
  auth: {
    username: required("MONGO_USER"),
    password: required("MONGO_PASSWORD"),
  },
  authSource: mongoAuthSource,
  serverSelectionTimeoutMS: 5000,
  connectTimeoutMS: 5000,
});

// Cliente Redis (para Casos de Uso 2 y 3: Invalidación y Refresco de Caché)
const redis = createClient({
  socket: {
    host: required("REDIS_HOST"),
    port: Number(process.env.REDIS_PORT || 6379),
  },
});
redis.on("error", (error) => console.error("Worker Redis error:", error.message));

let amqpConnection = null;
let amqpChannel = null;
let processedCount = 0;
let dlqCount = 0;

const connectAndConsume = async (reviewsCollection) => {
  const rabbitUrl = required("RABBITMQ_URL");
  try {
    amqpConnection = await amqp.connect(rabbitUrl);
    amqpConnection.on("error", (err) => console.error("Worker RabbitMQ connection error:", err.message));
    amqpConnection.on("close", () => {
      console.warn("Worker RabbitMQ connection closed; reconnecting in 5s...");
      amqpChannel = null;
      setTimeout(() => connectAndConsume(reviewsCollection), 5000);
    });

    amqpChannel = await amqpConnection.createChannel();
    await amqpChannel.prefetch(5);

    // Declarar DLQ y colas durables
    await amqpChannel.assertQueue(QUEUES.REVIEWS_DLQ, { durable: true });
    await amqpChannel.assertQueue(QUEUES.REVIEWS_CREATED, {
      durable: true,
      arguments: {
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": QUEUES.REVIEWS_DLQ,
      },
    });
    await amqpChannel.assertQueue(QUEUES.CATALOG_CHANGED, { durable: true });
    await amqpChannel.assertQueue(QUEUES.CATALOG_REFRESH, { durable: true });

    // 1. Consumidor de `reviews.created`: Persistencia idempotente con reintentos y Dead-Letter Queue
    await amqpChannel.consume(QUEUES.REVIEWS_CREATED, async (msg) => {
      if (!msg) return;
      const retries = Number(msg.properties.headers?.["x-retry-count"] || 0);
      const traceparent = msg.properties.headers?.["traceparent"] || "";

      try {
        const payload = JSON.parse(msg.content.toString("utf8"));
        const idempotencyKey = payload.idempotencyKey || msg.properties.messageId;

        await reviewsCollection.updateOne(
          { idempotencyKey },
          {
            $setOnInsert: {
              idempotencyKey,
              movieCode: payload.movieCode,
              sku: payload.sku || payload.movieCode,
              reviewer: payload.reviewer,
              rating: payload.rating,
              comment: payload.comment,
              createdAt: payload.createdAt ? new Date(payload.createdAt) : new Date(),
              traceparent,
            },
          },
          { upsert: true },
        );

        processedCount += 1;
        amqpChannel.ack(msg);
        console.log(`[Worker] Persisted review ${idempotencyKey} for ${payload.movieCode} (trace=${traceparent})`);
      } catch (error) {
        console.error(`[Worker] Error processing review (attempt ${retries + 1}/${MAX_RETRIES}):`, error.message);
        if (retries + 1 < MAX_RETRIES) {
          // Backoff exponencial y republicación con contador de reintentos
          const backoffMs = Math.pow(2, retries) * 500;
          await new Promise((r) => setTimeout(r, backoffMs));
          amqpChannel.sendToQueue(QUEUES.REVIEWS_CREATED, msg.content, {
            persistent: true,
            headers: {
              ...msg.properties.headers,
              "x-retry-count": retries + 1,
            },
          });
          amqpChannel.ack(msg);
        } else {
          // Enviar a Dead-Letter Queue (`reviews.dlq`)
          dlqCount += 1;
          console.error(`[Worker] Max retries reached; routing message to ${QUEUES.REVIEWS_DLQ}`);
          amqpChannel.nack(msg, false, false);
        }
      }
    });

    // 2. Consumidor de `catalog.changed`: Invalidación de llaves de caché en Redis
    await amqpChannel.consume(QUEUES.CATALOG_CHANGED, async (msg) => {
      if (!msg) return;
      try {
        const payload = JSON.parse(msg.content.toString("utf8"));
        const keyToClear = payload.cacheKey || MOVIES_CACHE_KEY;
        await redis.del(keyToClear);
        processedCount += 1;
        amqpChannel.ack(msg);
        console.log(`[Worker] Invalidated Redis cache key '${keyToClear}'`);
      } catch (error) {
        console.error("[Worker] Failed to invalidate cache:", error.message);
        amqpChannel.nack(msg, false, false);
      }
    });

    // 3. Consumidor de `catalog.refresh`: Precalentamiento de caché (Cache Warm-up / Stampede Protection)
    await amqpChannel.consume(QUEUES.CATALOG_REFRESH, async (msg) => {
      if (!msg) return;
      try {
        const [movies] = await pool.execute(
          "SELECT id, code, code AS sku, title, title AS name, director, genre, release_year, rating, rating AS price FROM movies ORDER BY rating DESC, release_year DESC LIMIT 10",
        );
        await redis.set(MOVIES_CACHE_KEY, JSON.stringify(movies), { EX: 60 });
        processedCount += 1;
        amqpChannel.ack(msg);
        console.log(`[Worker] Warmed up Redis cache '${MOVIES_CACHE_KEY}' (${movies.length} movies)`);
      } catch (error) {
        console.error("[Worker] Failed to warm up cache:", error.message);
        amqpChannel.nack(msg, false, false);
      }
    });

    console.log("[Worker] Listening on queues:", Object.values(QUEUES).join(", "));
  } catch (error) {
    console.warn("[Worker] RabbitMQ not ready yet, retrying in 5s:", error.message);
    setTimeout(() => connectAndConsume(reviewsCollection), 5000);
  }
};

const start = async () => {
  await Promise.all([mongo.connect(), redis.connect()]);
  const reviewsCollection = mongo.db(required("MONGO_DB")).collection("movie_reviews");
  await reviewsCollection.createIndex({ idempotencyKey: 1 }, { unique: true, sparse: true });

  await connectAndConsume(reviewsCollection);

  // Servidor HTTP interno para sondas /healthz y /readyz de Kubernetes
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (req.method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "alive", service: "mini-imdb-worker" }));
      return;
    }
    if (req.method === "GET" && (pathname === "/readyz" || pathname === "/health")) {
      try {
        await Promise.all([pool.query("SELECT 1"), mongo.db().command({ ping: 1 }), redis.ping()]);
        const ready = Boolean(amqpChannel);
        res.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: ready ? "ready" : "connecting_rabbitmq",
            service: "mini-imdb-worker",
            processed_messages: processedCount,
            dlq_messages: dlqCount,
          }),
        );
      } catch (err) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "unhealthy", error: err.message }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  const port = Number(process.env.PORT || 8081);
  server.listen(port, "0.0.0.0", () => {
    console.log(`[Worker] Health probe server listening on port ${port}`);
  });
};

start().catch((error) => {
  console.error("[Worker] Fatal startup error:", error);
  process.exitCode = 1;
});
