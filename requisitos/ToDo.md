# Distributed System Improvement To-do & Platform Migration Checklist

The stack has been migrated from a single-host Compose demonstration to a multi-node **K3s Kubernetes cluster** distributed across 2 physical computers (`pc1-master` and `pc2-worker`), incorporating **RabbitMQ asynchronous queues**, **Terraform IaC**, **GitHub Actions CI/CD**, and **W3C Trace Context propagation**.

## 1. Move beyond single-host Compose

- [x] Deploy across multiple nodes using Kubernetes or a managed container platform. (Deployed on a 2-node K3s cluster across `pc1-master` `100.97.24.84` and `pc2-worker` `100.69.129.58` via VirtualBox + Tailscale mesh).
- [x] Route external traffic through a managed load balancer or ingress. (Configured K3s Traefik Ingress controller in `deploy/base/ingress-networkpolicy.yaml`).
- [x] Use platform service discovery, health-based routing, automatic restarts, and replica scaling. (Configured Kubernetes Services, `/healthz` & `/readyz` probes, `HorizontalPodAutoscaler` `web-hpa`/`api-hpa`/`worker-hpa`, and `PodDisruptionBudget`).
- [x] Keep Docker Compose as the local development environment. (`docker-compose.yml` preserved with `rabbitmq` and `worker` added).
- [x] Revisit the Keepalived VIPs and published presentation port. (Replaced in Kubernetes by native Traefik Ingress and Service ClusterIPs).

## 2. Remove single-instance data dependencies

- [x] Move MongoDB to a managed service or configure a properly operated replica set. (Configured 3-node MongoDB Replica Set `rs0` in Compose and StatefulSet in K3s).
- [x] Move Redis to a managed service or configure an appropriate high-availability mode. (Configured Redis Primary-Replica with HAProxy TCP health-checking failover and K3s StatefulSet).
- [x] Decide whether Redis is a disposable cache or whether its data must survive failures. (Configured as persistent cache with AOF `appendonly yes` and RDB snapshots to prevent cache stampedes).

## 3. Make database routing cluster-aware

- [x] Stop connecting application nodes directly to `galera1`. (App and Worker nodes connect to `database-lb`).
- [x] Add a database-aware proxy or managed endpoint for failover and connection routing.
- [x] Define read/write routing behavior for the Galera cluster. (Port 3306 configured as Single-Writer Primary with hot backups; Port 3307 configured for round-robin read distribution).
- [x] Review database connection-pool limits as application replicas scale. (Connection pool tuned to 10 max connections per API node and 5 per Worker node).

## 4. Improve cache behavior & Asynchronous Queues (RabbitMQ)

- [x] Define cache keys and TTLs for each cached query. (`imdb:movies:top` with 60s TTL).
- [x] Invalidate affected cache entries when catalog data changes. (Implemented via RabbitMQ queue `catalog.changed` consumed by `worker/`).
- [x] Add cache-stampede protection so concurrent cache misses do not all query MariaDB. (Implemented Redis distributed lock `imdb:movies:top:lock` + RabbitMQ background warm-up queue `catalog.refresh`).
- [x] Keep the cache-clear API scoped to the intended application cache keys. (`POST /cache/clear` scoped exclusively to `imdb:movies:top`).
- [x] Asynchronous review writes with Dead-Letter Queue. (`POST /movies/:code/reviews` publishes to `reviews.created` with idempotency keys, exponential backoff retries, and `reviews.dlq`).

## 5. Add production observability

- [x] Propagate W3C `traceparent` headers across HTTP and RabbitMQ messages (`application/telemetry.js`).
- [x] Keep Nagios (`nagios/architecture.cfg`) for external black-box health checks.
