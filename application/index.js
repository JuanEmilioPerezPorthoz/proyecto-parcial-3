import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import amqp from "amqplib";
import { MongoClient } from "mongodb";
import mysql from "mysql2/promise";
import { createClient } from "redis";
import { parseOrCreateTraceContext } from "./telemetry.js";

const required = (name) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
};

// 3.4: Connection-pool tuning: 10 conexiones máx por réplica de API
const pool = mysql.createPool({
  host: required("DB_HOST"),
  port: Number(process.env.DB_PORT || 3306),
  database: required("DB_NAME"),
  user: required("DB_USER"),
  password: required("DB_PASSWORD"),
  waitForConnections: true,
  connectionLimit: 10,
  maxIdle: 10,
  idleTimeout: 60000,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
});

// 2.1: Soporte para MongoDB Replica Set (rs0) con tolerancia a fallos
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

// 2.2: Conexión a Redis HA vía database-lb o servicio K8s
const redis = createClient({
  socket: {
    host: required("REDIS_HOST"),
    port: Number(process.env.REDIS_PORT || 6379),
  },
});
redis.on("error", (error) => console.error("Redis client error:", error));

// Fase 3: RabbitMQ Integration (Colas durables, DLQ e invalidación/stampede protection)
const RABBITMQ_URL = process.env.RABBITMQ_URL || "";
const QUEUES = {
  REVIEWS_CREATED: "reviews.created",
  REVIEWS_DLQ: "reviews.dlq",
  CATALOG_CHANGED: "catalog.changed",
  CATALOG_REFRESH: "catalog.refresh",
};

let amqpConnection = null;
let amqpChannel = null;

const connectRabbitMQ = async () => {
  if (!RABBITMQ_URL) {
    console.log("RABBITMQ_URL not set; running in direct database fallback mode");
    return;
  }
  try {
    amqpConnection = await amqp.connect(RABBITMQ_URL);
    amqpConnection.on("error", (err) => console.error("RabbitMQ connection error:", err.message));
    amqpConnection.on("close", () => {
      console.warn("RabbitMQ connection closed; retrying in 5s...");
      amqpChannel = null;
      setTimeout(connectRabbitMQ, 5000);
    });

    amqpChannel = await amqpConnection.createChannel();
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
    console.log("Connected to RabbitMQ and asserted queues:", Object.values(QUEUES).join(", "));
  } catch (error) {
    console.warn("RabbitMQ not reachable yet, retrying in 5s:", error.message);
    setTimeout(connectRabbitMQ, 5000);
  }
};

const publishMessage = (queue, payload, traceContext) => {
  if (!amqpChannel) {
    return false;
  }
  return amqpChannel.sendToQueue(queue, Buffer.from(JSON.stringify(payload)), {
    persistent: true,
    contentType: "application/json",
    messageId: payload.idempotencyKey || randomUUID(),
    timestamp: Date.now(),
    headers: {
      traceparent: traceContext?.traceparent || "",
    },
  });
};

class HttpError extends Error {
  constructor(statusCode, message, trace) {
    super(message);
    this.statusCode = statusCode;
    this.trace = trace;
  }
}

const readJsonBody = async (request) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) {
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
};

const sendJson = (response, statusCode, payload, trace = [], traceContext = null) => {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "x-request-trace": trace.join(" -> "),
  };
  if (traceContext?.traceparent) {
    headers["traceparent"] = traceContext.traceparent;
  }
  response.writeHead(statusCode, headers);
  response.end(JSON.stringify(payload));
};

const start = async () => {
  await Promise.all([mongo.connect(), redis.connect(), connectRabbitMQ()]);
  const reviews = mongo.db(required("MONGO_DB")).collection("movie_reviews");
  const moviesCacheKey = "imdb:movies:top";
  const moviesLockKey = "imdb:movies:top:lock";

  const queryTopMoviesFromGalera = async () => {
    const [movies] = await pool.execute(
      "SELECT id, code, code AS sku, title, title AS name, director, genre, release_year, rating, rating AS price FROM movies ORDER BY rating DESC, release_year DESC LIMIT 10",
    );
    await redis.set(moviesCacheKey, JSON.stringify(movies), { EX: 60 });
    return movies;
  };

  const server = createServer((request, response) => {
    const traceContext = parseOrCreateTraceContext(request.headers);
    const trace = [
      request.headers["x-presentation-lb"] || "k3s-ingress-traefik",
      request.headers["x-web-node"] || "web-node-unknown",
      request.headers["x-application-lb"] || "k8s-api-service",
      process.env.APPLICATION_NODE || process.env.HOSTNAME || "app-node-unknown",
    ];

    void (async () => {
      const pathname = new URL(request.url, "http://localhost").pathname;

      // Fase 0: Kubernetes Liveness Probe (/healthz)
      if (request.method === "GET" && pathname === "/healthz") {
        sendJson(
          response,
          200,
          {
            status: "alive",
            node: process.env.APPLICATION_NODE || process.env.HOSTNAME || "api",
            timestamp: new Date().toISOString(),
          },
          trace,
          traceContext,
        );
        return;
      }

      // Fase 0: Kubernetes Readiness Probe (/readyz) y endpoint legacy (/health)
      if (request.method === "GET" && (pathname === "/readyz" || pathname === "/health")) {
        await Promise.all([pool.query("SELECT 1"), mongo.db().command({ ping: 1 }), redis.ping()]);
        const mqStatus = amqpChannel ? "connected" : RABBITMQ_URL ? "reconnecting" : "disabled";
        sendJson(
          response,
          200,
          {
            status: "ok",
            service: "mini-imdb-api",
            database_proxy: "database-lb (Galera Cluster 3-nodes)",
            mongodb_topology: "Replica Set (rs0)",
            redis_mode: "High-Availability Persistent Cache",
            rabbitmq_status: mqStatus,
            trace_id: traceContext.traceId,
          },
          [
            ...trace,
            "database-lb (galera)",
            "mongo-rs0",
            "database-lb (redis)",
            ...(amqpChannel ? ["rabbitmq"] : []),
          ],
          traceContext,
        );
        return;
      }

      if (request.method === "GET" && pathname === "/") {
        sendJson(
          response,
          200,
          {
            service: "mini-imdb-api",
            version: "2.2.0",
            top_movies: "/movies/top",
            movie_reviews: "/movies/{code}/reviews",
            health: "/health",
            liveness: "/healthz",
            readiness: "/readyz",
          },
          trace,
          traceContext,
        );
        return;
      }

      // Consulta de Top Películas con Redis Cache, Stampede Protection y RabbitMQ background warm-up
      if (request.method === "GET" && (pathname === "/movies/top" || pathname === "/products/cheapest")) {
        trace.push("database-lb (redis)");
        const cached = await redis.get(moviesCacheKey);
        if (cached) {
          trace.push("cache hit");
          sendJson(response, 200, JSON.parse(cached), trace, traceContext);
          return;
        }

        trace[trace.length - 1] = "database-lb (redis miss)";

        // Caso de uso 3 (ToDo 4.3): Protección contra Cache Stampede con lock distribuido en Redis
        const lockAcquired = await redis.set(moviesLockKey, "1", { NX: true, EX: 5 });
        if (!lockAcquired) {
          // Otra petición o el worker ya está consultando MariaDB; esperamos brevemente la caché
          trace.push("stampede-lock-wait");
          for (let i = 0; i < 6; i += 1) {
            await new Promise((r) => setTimeout(r, 80));
            const warmCache = await redis.get(moviesCacheKey);
            if (warmCache) {
              trace.push("cache hit (after lock)");
              sendJson(response, 200, JSON.parse(warmCache), trace, traceContext);
              return;
            }
          }
        }

        try {
          trace.push("database-lb (galera-cluster)");
          const movies = await queryTopMoviesFromGalera();
          trace.push("redis (cache write)");
          sendJson(response, 200, movies, trace, traceContext);
        } finally {
          if (lockAcquired) {
            await redis.del(moviesLockKey).catch(() => {});
          }
        }
        return;
      }

      // Caso de uso 2 y 3: Purga de Caché e invalidación/refresco vía RabbitMQ
      if (request.method === "POST" && pathname === "/cache/clear") {
        const removed = await redis.del(moviesCacheKey);
        const eventId = randomUUID();
        const publishedInvalidation = publishMessage(
          QUEUES.CATALOG_CHANGED,
          {
            idempotencyKey: eventId,
            action: "invalidate",
            cacheKey: moviesCacheKey,
            requestedAt: new Date().toISOString(),
          },
          traceContext,
        );
        const publishedRefresh = publishMessage(
          QUEUES.CATALOG_REFRESH,
          {
            idempotencyKey: randomUUID(),
            cacheKey: moviesCacheKey,
            requestedAt: new Date().toISOString(),
          },
          traceContext,
        );

        const extraTrace = ["database-lb (redis del)"];
        if (publishedInvalidation) extraTrace.push("rabbitmq (catalog.changed)");
        if (publishedRefresh) extraTrace.push("rabbitmq (catalog.refresh)");

        sendJson(
          response,
          200,
          {
            cacheKey: moviesCacheKey,
            cacheEntryRemoved: removed === 1,
            queuedInvalidation: Boolean(publishedInvalidation),
            queuedWarmup: Boolean(publishedRefresh),
          },
          [...trace, ...extraTrace],
          traceContext,
        );
        return;
      }

      // Lectura de Reseñas de Película desde MongoDB Replica Set
      const reviewMatch = pathname.match(/^\/(?:movies|products)\/([A-Za-z0-9-]+)\/reviews$/);
      if (reviewMatch && request.method === "GET") {
        const movieCode = reviewMatch[1];
        const movieReviews = await reviews
          .find({ $or: [{ movieCode }, { sku: movieCode }] })
          .sort({ createdAt: -1 })
          .limit(50)
          .project({ _id: 0, movieCode: 1, reviewer: 1, rating: 1, comment: 1, createdAt: 1, idempotencyKey: 1 })
          .toArray();
        sendJson(response, 200, { movieCode, reviews: movieReviews }, [...trace, "mongo-rs0"], traceContext);
        return;
      }

      // Caso de uso 1: Escritura asíncrona de reseñas vía RabbitMQ (`reviews.created`) con fallback a MongoDB
      if (reviewMatch && request.method === "POST") {
        if (!request.headers["content-type"]?.includes("application/json")) {
          throw new HttpError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(request);
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          throw new HttpError(400, "Request body must be a JSON object");
        }
        const reviewer = typeof body.reviewer === "string" ? body.reviewer.trim() : "";
        const comment = typeof body.comment === "string" ? body.comment.trim() : "";
        if (
          reviewer.length < 1 ||
          reviewer.length > 80 ||
          !Number.isInteger(body.rating) ||
          body.rating < 1 ||
          body.rating > 5 ||
          comment.length < 1 ||
          comment.length > 1000
        ) {
          throw new HttpError(400, "Provide reviewer, rating (1-5), and comment within the allowed lengths");
        }

        trace.push("database-lb (galera lookup)");
        const [matches] = await pool.execute("SELECT 1 FROM movies WHERE code = ? LIMIT 1", [
          reviewMatch[1],
        ]);
        if (matches.length === 0) {
          throw new HttpError(404, "Movie not found in catalog", trace);
        }

        const idempotencyKey =
          request.headers["x-idempotency-key"] ||
          body.idempotencyKey ||
          randomUUID();

        const review = {
          idempotencyKey,
          movieCode: reviewMatch[1],
          sku: reviewMatch[1],
          reviewer,
          rating: body.rating,
          comment,
          createdAt: new Date().toISOString(),
        };

        // Si RabbitMQ está activo, encolamos en `reviews.created` para escritura asíncrona por el Worker
        if (amqpChannel) {
          publishMessage(QUEUES.REVIEWS_CREATED, review, traceContext);
          sendJson(
            response,
            202,
            {
              status: "queued",
              queue: QUEUES.REVIEWS_CREATED,
              id: idempotencyKey,
              ...review,
            },
            [...trace, "rabbitmq (reviews.created)"],
            traceContext,
          );
          return;
        }

        // Fallback síncrono si RabbitMQ no está habilitado
        const docToInsert = { ...review, createdAt: new Date(review.createdAt) };
        const result = await reviews.insertOne(docToInsert);
        sendJson(
          response,
          201,
          { id: result.insertedId.toString(), ...review },
          [...trace, "mongo-rs0 (insert review)"],
          traceContext,
        );
        return;
      }

      sendJson(response, 404, { error: "Not found" }, trace, traceContext);
    })().catch((error) => {
      if (!(error instanceof HttpError)) {
        console.error("Request failed:", error);
      }
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendJson(
        response,
        error instanceof HttpError ? error.statusCode : 503,
        { error: error instanceof HttpError ? error.message : "Service temporarily unavailable" },
        error instanceof HttpError && error.trace ? error.trace : trace,
        traceContext,
      );
    });
  });

  server.listen(8080, "0.0.0.0", () => {
    console.log("Mini-IMDb API v2.2.0 listening on port 8080");
  });

  const shutdown = () => {
    server.close(() => {
      void Promise.all([
        pool.end(),
        mongo.close(),
        redis.quit(),
        amqpChannel ? amqpChannel.close().catch(() => {}) : Promise.resolve(),
        amqpConnection ? amqpConnection.close().catch(() => {}) : Promise.resolve(),
      ]).then(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
};

start().catch((error) => {
  console.error("Application startup failed:", error);
  process.exitCode = 1;
});
